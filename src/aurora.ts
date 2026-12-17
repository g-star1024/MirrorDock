import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { readOptions } from "./sessionOptions";

/**
 * Aurora v3.2 runtime bridge.
 *
 * The visual DOM/CSS comes from public/aurora/prototype.html verbatim. This
 * module never supplies demo devices, files, notifications or success states.
 * In live mode unsupported prototype actions open the preserved React view.
 */

type Device = {
  serial: string;
  label?: string;
  state: string;
  connections?: { kind?: string; state?: string }[];
};

type AdbCheck = {
  adb_available?: boolean;
  scrcpy_available?: boolean;
  devices?: Device[] | null;
};

type DeviceApp = {
  name?: string | null;
  package: string;
};

type MirrorSession = {
  serial?: string;
  active?: boolean;
  state?: string;
};

type Recording = {
  active?: boolean;
  file_name?: string;
  path?: string;
};

type DeviceSnapshot = {
  power?: { battery_level?: number | null; charging?: boolean | null; temperature?: number | null; storage_total?: string | null; storage_free?: string | null };
  display?: { brightness?: number | null; volume?: number | null };
  performance?: { cpu_percent?: number | null; mem_total_mb?: number | null; mem_avail_mb?: number | null; temperature?: number | null };
  storage?: { total?: string | null; free?: string | null; used?: string | null; top_dirs?: { name: string; bytes: number; human: string }[] };
};

type PhoneNotification = {
  pkg: string;
  app: string;
  title: string;
  text: string;
  posted: number;
  key?: string;
  replyable?: boolean;
};

type PairingStatus = {
  phase?: "idle" | "listening" | "connected";
  resident?: boolean;
};

type AuroraRuntime = {
  state: Record<string, unknown>;
  apps: unknown[];
  activities: unknown[];
  nav: (view: string) => void;
  render: () => void;
  renderSession?: () => void;
  toast: (text: string, kind?: string) => void;
  openConfirm: (title: string, message: string, ok: string, action: () => void, danger?: boolean) => void;
  handleAction: (el: { dataset: Record<string, string | undefined> }) => void;
  deviceStatus: () => { label: string; tone: string; desc: string };
};

type AuroraInternal = AuroraRuntime & {
  getApps: () => unknown[];
  setApps: (apps: unknown[]) => void;
  getActivities: () => unknown[];
  setActivities: (activities: unknown[]) => void;
};

declare global {
  interface Window {
    __AURORA__?: AuroraRuntime;
    __AURORA_INTERNAL__?: AuroraInternal;
    __AURORA_LIVE_DATA__?: Record<string, unknown>;
    __MIRRORDOCK_LIVE__?: boolean;
  }
}

const params = new URLSearchParams(window.location.search);
const designMode = params.get("design") === "1" || import.meta.env.VITE_AURORA_DESIGN === "1";
const live = !designMode;
window.__MIRRORDOCK_LIVE__ = live;

let runtime: AuroraRuntime | null = null;
let serial = "";
let devices: Device[] = [];
let lastCheck: AdbCheck | null = null;
let liveData: Record<string, unknown> = { deviceName: "", deviceModel: "", devices: [] };
let recording: Recording | null = null;
let notifications: PhoneNotification[] = [];
let notifyFilter = "all";
let notifyNotice: { key?: string; text: string } | null = null;
let pairing: PairingStatus | null = null;
let starting = false;
let appsLoading = false;
let appsLoadedSerial = "";
let busyAction = "";
const recent: string[] = [];

function message(error: unknown, fallback: string) {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const value = (error as { message?: unknown }).message;
    if (typeof value === "string") return value;
  }
  return fallback;
}

function readyDevices(check: AdbCheck | null) {
  return (check?.devices ?? []).filter((device) => device.state === "ready");
}

function currentDevice() {
  return devices.find((device) => device.serial === serial) ?? readyDevices({ devices })[0] ?? null;
}

function rememberSerial(next: string) {
  serial = next;
  try { localStorage.setItem("mirrordock.lastDeviceSerial", next); } catch { /* optional */ }
}

function legacyUrl(view?: string) {
  const base = new URL("legacy.html", window.location.href);
  if (view) base.hash = view;
  return base.toString();
}

function openLegacy(view: string, notice?: string) {
  if (notice) runtime?.toast(notice, "warn");
  window.setTimeout(() => { window.location.href = legacyUrl(view); }, notice ? 550 : 0);
}

function setScenarioFromCheck(check: AdbCheck | null) {
  if (!runtime) return;
  const all = check?.devices ?? [];
  const ready = readyDevices(check);
  runtime.state.scenario = ready.length > 0 ? "ready" : all.some((d) => d.state === "unauthorized") ? "unauthorized" : all.length ? "offline" : "no-device";
  const select = document.getElementById("scenario") as HTMLSelectElement | null;
  if (select) {
    let option = select.querySelector<HTMLOptionElement>('option[value="no-device"]');
    if (!option) {
      option = document.createElement("option");
      option.value = "no-device";
      option.textContent = "未连接设备";
      select.appendChild(option);
    }
    option.hidden = false;
    select.value = String(runtime.state.scenario);
  }
}

function updateDeviceChrome(check: AdbCheck | null) {
  if (!runtime) return;
  setScenarioFromCheck(check);
  const device = currentDevice();
  const name = device?.label || device?.serial || "未连接手机";
  const kind = device?.connections?.some((c) => c.kind === "wifi") ? "wifi" : "usb";
  if (liveData.serial !== (device?.serial ?? "")) {
    liveData = { ...liveData, battery: null, charging: null, storageTotal: null, storageFree: null, snapshot: null };
    appsLoadedSerial = "";
    window.__AURORA_INTERNAL__?.setApps([]);
  }
  liveData = {
    ...liveData,
    deviceName: name,
    deviceModel: device ? `${kind === "wifi" ? "Wi-Fi" : "USB"} · ${device.serial}` : "等待 ADB 设备与系统信息",
    scrcpyAvailable: Boolean(check?.scrcpy_available),
    devices: devices.map((d) => ({
      serial: d.serial,
      label: d.label || d.serial,
      state: d.state,
      kind: d.connections?.some((c) => c.kind === "wifi") ? "wifi" : "usb",
    })),
  };
  window.__AURORA_LIVE_DATA__ = liveData;
  const status = runtime.deviceStatus();
  document.title = `MirrorDock · ${name}`;
  const statusPill = document.querySelector(".top-actions .device-pill");
  if (statusPill instanceof HTMLElement) statusPill.title = status.desc;
  runtime.render();
  if (device?.state === "ready") void refreshDeviceSnapshot(device.serial);
}

async function refreshDeviceSnapshot(deviceSerial: string) {
  try {
    const snap = await invoke<DeviceSnapshot | null>("device_info_snapshot", { serial: deviceSerial });
    if (serial !== deviceSerial || !snap) return;
    const power = snap.power;
    liveData = {
      ...liveData,
      battery: power?.battery_level ?? null,
      charging: power?.charging ?? null,
      storageTotal: power?.storage_total ?? null,
      storageFree: power?.storage_free ?? null,
      snapshot: snap,
      serial: deviceSerial,
    };
    window.__AURORA_LIVE_DATA__ = liveData;
    runtime?.render();
  } catch { /* unknown values stay em dash */ }
}

async function refreshDevices(announce = false) {
  try {
    const check = await invoke<AdbCheck>("check_adb_devices");
    devices = check?.devices ?? [];
    lastCheck = check;
    const ready = readyDevices(check);
    if (!ready.some((d) => d.serial === serial)) {
      let saved = "";
      try { saved = localStorage.getItem("mirrordock.lastDeviceSerial") ?? ""; } catch { /* optional */ }
      rememberSerial(ready.some((d) => d.serial === saved) ? saved : ready[0]?.serial ?? "");
    }
    updateDeviceChrome(check);
    if (announce) runtime?.toast(ready.length ? `已检测到 ${ready.length} 台就绪设备。` : "未检测到已授权设备，请在连接中心检查。", ready.length ? "ok" : "warn");
    return check;
  } catch (error) {
    runtime?.toast(message(error, "无法读取 ADB 设备状态。"), "danger");
    return null;
  }
}

function requireDevice() {
  const device = currentDevice();
  if (device?.state === "ready" && device.serial) return device;
  runtime?.toast("请先连接并授权手机。", "warn");
  return null;
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

async function wakeDevice() {
  const device = requireDevice();
  if (!device || busyAction) return;
  busyAction = "wake";
  try {
    await invoke("wake_device", { serial: device.serial });
    runtime?.toast("唤醒指令已执行；不会自动解除安全锁屏。", "ok");
  } catch (error) {
    runtime?.toast(message(error, "无法点亮手机屏幕；请确认设备已连接并授权。"), "danger");
  } finally {
    busyAction = "";
  }
}

async function screenshot() {
  const device = requireDevice();
  if (!device || busyAction) return;
  busyAction = "screenshot";
  try {
    const saved = await invoke<{ file_name?: string; path?: string } | null>("capture_screenshot", {
      serial: device.serial,
      fileName: `mirrordock-screenshot-${stamp()}.png`,
    });
    runtime?.toast(saved?.file_name ? `截图已保存：${saved.file_name}` : "截图命令已完成，但未返回文件信息。", saved ? "ok" : "warn");
    if (saved?.file_name) {
      recent.unshift(`${saved.file_name} · 截图`);
      window.__AURORA_INTERNAL__?.setActivities(recent.slice(0, 8).map((text) => [text, "本次运行 · 截图"]));
      runtime?.render();
    }
  } catch (error) {
    runtime?.toast(message(error, "截图失败；受保护页面可能由 Android 黑屏。"), "danger");
  } finally { busyAction = ""; }
}

async function toggleRecord() {
  if (starting || busyAction) return;
  const device = requireDevice();
  if (!device) return;
  starting = true;
  try {
    if (recording?.active) {
      const stopped = await invoke<Recording | null>("stop_recording", { serial: device.serial });
      recording = stopped ? { ...stopped, active: false } : null;
      if (runtime) runtime.state.recording = false;
      runtime?.toast(stopped?.file_name ? `录像已保存：${stopped.file_name}` : "录制已结束。");
    } else {
      const started = await invoke<Recording>("start_recording", { serial: device.serial, fileName: `mirrordock-record-${stamp()}.mp4` });
      recording = started;
      if (runtime) runtime.state.recording = true;
      runtime?.toast("录制已开始；停止时会校验 MP4 文件。");
    }
    runtime?.render();
    runtime?.renderSession?.();
  } catch (error) {
    runtime?.toast(message(error, "录制操作失败；录制为专业版功能，并需要可用显示会话。"), "danger");
  } finally { starting = false; }
}

async function refreshApps(force = true) {
  const device = requireDevice();
  if (!device || appsLoading) return;
  if (!force && appsLoadedSerial === device.serial) return;
  appsLoading = true;
  try {
    const list = await invoke<DeviceApp[] | null>("list_device_apps", { serial: device.serial });
    if (serial !== device.serial) return;
    appsLoadedSerial = device.serial;
    window.__AURORA_INTERNAL__?.setApps((list ?? []).map((app) => ({
      name: app.name || app.package,
      pkg: app.package,
      version: "—",
      size: "—",
      system: false,
    })));
    runtime?.render();
    runtime?.toast(`已读取 ${list?.length ?? 0} 个应用。`);
  } catch (error) {
    runtime?.toast(message(error, "无法读取应用清单。"), "danger");
  } finally {
    appsLoading = false;
  }
}

function notificationIdentity(n: PhoneNotification) {
  return n.key ? `key:${n.key}` : `noid:${n.pkg}:${n.posted}:${n.title}`;
}

function syncNotificationData() {
  liveData = { ...liveData, notifications, notificationCount: notifications.length, notifyFilter, notifyNotice, pairing };
  window.__AURORA_LIVE_DATA__ = liveData;
  try {
    if (localStorage.getItem("mirrordock.notifyKeep") === "1") localStorage.setItem("mirrordock.notifyLog", JSON.stringify(notifications));
  } catch { /* storage unavailable: memory only */ }
}

function restoreNotifications() {
  try {
    if (localStorage.getItem("mirrordock.notifyKeep") !== "1") return;
    const raw: unknown = JSON.parse(localStorage.getItem("mirrordock.notifyLog") ?? "[]");
    if (!Array.isArray(raw)) return;
    const seen = new Set<string>();
    notifications = raw.filter((n): n is PhoneNotification => Boolean(n && typeof n === "object" && typeof (n as PhoneNotification).pkg === "string")).filter((n) => {
      const id = notificationIdentity(n);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0, 50);
  } catch { /* ignore malformed local history */ }
}

async function copyNotificationCode(code: string) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(code);
    else await invoke("copy_text_to_clipboard", { text: code });
    notifyNotice = { text: "验证码已复制到本机剪贴板。" };
  } catch {
    notifyNotice = { text: "复制失败：浏览器与系统剪贴板均不可用，请在完整通知页手动复制。" };
  }
  syncNotificationData();
  runtime?.render();
}

async function replyNotification(key: string, input: HTMLInputElement | null) {
  const text = input?.value.trim() ?? "";
  if (!key || !text) return;
  try {
    const sent = await invoke<boolean>("companion_notification_reply", { key, text });
    notifyNotice = { key, text: sent ? "回复已发送到手机。" : "手机伴侣常驻连接不在线，稍后再试。" };
    if (sent && input) input.value = "";
  } catch (error) {
    notifyNotice = { key, text: message(error, "回复发送失败。") };
  }
  syncNotificationData();
  runtime?.render();
}

async function clearNotification(key?: string) {
  try {
    const sent = await invoke<boolean>("companion_notification_clear", key ? { key } : {});
    if (!sent) {
      notifyNotice = { text: "手机伴侣常驻连接不在线，未清除通知；本地记录已保留。" };
    } else {
      notifications = key ? notifications.filter((n) => n.key !== key) : [];
      notifyNotice = { text: key ? "已清除该通知，手机同步移除。" : "已清空通知，手机同步移除。" };
    }
  } catch (error) {
    notifyNotice = { text: message(error, "清除失败，请稍后重试。") };
  }
  syncNotificationData();
  runtime?.render();
}

async function launchNotificationApp(pkg: string) {
  const device = requireDevice();
  if (!device || !pkg) return;
  try {
    await invoke("launch_device_app", { serial: device.serial, package: pkg });
    runtime?.toast("已向手机发送启动应用指令。");
  } catch (error) {
    runtime?.toast(message(error, "应用没有在手机上启动。"), "danger");
  }
}

async function refreshPairing() {
  try {
    pairing = await invoke<PairingStatus>("companion_pairing_status");
  } catch {
    pairing = null;
  }
  syncNotificationData();
}

async function refreshSessions() {
  try {
    const sessions = await invoke<MirrorSession[] | null>("mirror_sessions");
    const active = (sessions ?? []).some((s) => s.active || s.state === "streaming" || s.state === "running");
    if (runtime) runtime.state.session = active ? "streaming" : "idle";
    runtime?.render();
  } catch { /* status remains unknown rather than claiming streaming */ }
}

async function toggleMirror() {
  const device = requireDevice();
  if (!device || busyAction) return;
  busyAction = "mirror";
  try {
    if (runtime?.state.session === "streaming") {
      await invoke("stop_mirroring", { serial: device.serial });
      if (runtime) runtime.state.session = "idle";
      runtime?.toast("镜像会话已结束。");
    } else {
      const options = readOptions();
      await invoke("start_mirroring", { serial: device.serial, options, recordFileName: null });
      if (runtime) runtime.state.session = "streaming";
      runtime?.toast("镜像窗口已启动。");
    }
    runtime?.render();
    runtime?.renderSession?.();
  } catch (error) {
    runtime?.toast(message(error, "无法启动或结束镜像；请检查授权、scrcpy 与会话状态。"), "danger");
  } finally { busyAction = ""; }
}

const legacyActions = new Map<string, string>([
  ["choose-files", "files"], ["upload-file", "fileman"], ["install-apk", "install"],
  ["add-slide", "present"], ["save-desktop-pref", "settings"], ["reset-settings", "settings"],
  ["retry-file", "files"], ["fetch-file", "files"], ["delete-file", "fileman"],
  ["uninstall-app", "apps"], ["launch-app", "apps"], ["export-app", "apps"],
  ["pick-apks", "install"], ["send-clipboard", "files"], ["read-clipboard", "files"],
  ["refresh-info", "info"], ["analyze-storage", "info"], ["phone-search", "info"],
  ["rename-device", "info"], ["favorite-device", "info"], ["usb-alt", "connect"],
  ["wireless-pair", "connect"], ["reconnect", "connect"], ["begin-companion-pair", "connect"],
  ["stop-companion-pair", "connect"], ["start-resident", "connect"], ["stop-resident", "connect"],
  ["refresh-paired", "connect"], ["unpair-companion", "connect"], ["copy-pair-code", "connect"],
  ["choose-recording-dir", "settings"], ["reset-recording-dir", "settings"],
  ["apply-session-options", "settings"], ["fetch-desktop-apps", "settings"],
  ["start-desktop", "settings"], ["restore-desktop", "settings"], ["check-desktop-app", "settings"],
  ["start-desktop-record", "record"], ["toggle-mic", "record"], ["reveal-recording", "record"],
  ["remove-recording", "record"], ["undo-capture", "shot"], ["convert-gif", "record"],
  ["open-log-dir", "help"], ["open-log-file", "help"], ["refresh-log-dir", "help"],
  ["check-update", "about"], ["open-notices", "about"], ["open-url", "about"],
  ["keyboard-settings", "settings"], ["copy-diagnostic", "help"], ["read-all-notifications", "notify"],
  ["load-more-apps", "apps"], ["fetch-selected-gallery", "album"], ["fetch-all-gallery", "album"],
  ["gallery-load-more", "album"], ["toggle-gallery-select", "album"], ["refresh-gallery", "album"],
  ["upload-file", "fileman"], ["install-all-apks", "install"], ["retry-failed-apks", "install"],
  ["clear-apk-queue", "install"], ["remove-apk", "install"], ["stop-apk-queue", "install"],
  ["open-folder", "shot"], ["reveal-capture", "shot"], ["refresh-files", "files"],
  ["refresh-apps", "apps"], ["fetch-selected", "album"], ["download-entry", "fileman"],
  ["rename-entry", "fileman"], ["delete-entry", "fileman"], ["new-folder", "fileman"],
  ["path-root", "fileman"], ["preview-media", "album"], ["media-filter", "album"],
  ["arrange", "multi"], ["present-slide", "present"], ["overlay", "present"],
  ["gif", "record"], ["keymap-demo", "keymap"], ["schedule-demo", "schedule"],
  ["replay-demo", "replay"], ["pair", "connect"], ["open-developer", "connect"],
  ["grant-notifications", "notify"], ["notification-settings", "settings"],
  ["open-phone", "notify"], ["reply-notification", "notify"],
  ["preview-diagnostic", "help"], ["export-diagnostic", "help"], ["diagnostic-runtime", "help"],
  ["activate", "pro"], ["choose-dir", "settings"], ["clipboard", "files"],
]);

function installActionBridge() {
  document.addEventListener("click", (event) => {
    if (!live) return;
    const target = event.target as Element | null;
    const act = target?.closest<HTMLElement>("[data-action]");
    if (!act) return;
    const action = act.dataset.action;
    if (!action) return;
    // Navigation, theme, dialogs, filters and review export stay in the prototype.
    const native = new Set(["theme", "command", "collapse-sidebar", "open-session", "close-session", "keymap", "multi", "presentation", "view-review", "tray-preview", "export-coverage", "coverage-gaps", "clear-file-filter", "export-review", "plan-implementation", "clear-desktop-app", "shortcut-validate", "select-device"]);
    if (native.has(action)) {
      if (action === "select-device") {
      const next = act.dataset.serial;
      if (next && devices.some((d) => d.serial === next)) {
        event.preventDefault(); event.stopImmediatePropagation();
        rememberSerial(next);
        updateDeviceChrome(lastCheck);
      }
      return;
    }
    if (["refresh-devices", "discover"].includes(action)) { event.preventDefault(); event.stopImmediatePropagation(); void refreshDevices(true); }
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (action === "screenshot") { void screenshot(); return; }
    if (action === "wake") { void wakeDevice(); return; }
    if (action === "toggle-record") { void toggleRecord(); return; }
    if (action === "toggle-mirror") { void toggleMirror(); return; }
    if (action === "refresh-devices" || action === "discover") { void refreshDevices(true); return; }
    if (action === "refresh-apps") { void refreshApps(); return; }
    if (action === "refresh-info" || action === "analyze-storage") {
      if (serial) void refreshDeviceSnapshot(serial);
      else runtime?.toast("请先连接已授权设备。", "warn");
      return;
    }
    if (action === "keymap" || action === "keymap-demo") {
      runtime?.toast("按键映射当前不可用；已有方案与数据仍保留在本机。");
      return;
    }
    if (action === "open-legacy") { openLegacy(act.dataset.view || "home"); return; }
    if (action === "copy-code") { void copyNotificationCode(act.dataset.code || ""); return; }
    if (action === "send-reply") { void replyNotification(act.dataset.key || "", act.closest(".notification")?.querySelector<HTMLInputElement>("[data-reply-input]") ?? null); return; }
    if (action === "clear-one-notification") { void clearNotification(act.dataset.key); return; }
    if (action === "launch-notification-app") { void launchNotificationApp(act.dataset.pkg || ""); return; }
    if (action === "clear-notifications") {
      runtime?.openConfirm("清空通知并同步到手机？", "后端确认手机同步清除成功后，才会移除本机记录；手机离线时保留列表。", "确认清空", () => { void clearNotification(); }, true);
      return;
    }
    if (action === "notify-keep-live") {
      const next = localStorage.getItem("mirrordock.notifyKeep") !== "1";
      try {
        localStorage.setItem("mirrordock.notifyKeep", next ? "1" : "0");
        if (!next) localStorage.removeItem("mirrordock.notifyLog");
        else localStorage.setItem("mirrordock.notifyLog", JSON.stringify(notifications));
      } catch { /* storage unavailable */ }
      syncNotificationData();
      runtime?.render();
      return;
    }
    if (action === "refresh-files") { openLegacy("files", "文件中心已打开。"); return; }
    const view = legacyActions.get(action);
    if (view) { openLegacy(view, "正在打开对应功能页面。"); return; }
    runtime?.toast("当前页面暂不支持该操作。", "warn");
  }, true);

  document.addEventListener("click", (event) => {
    if (!live) return;
    const target = event.target as Element | null;
    const filter = target?.closest<HTMLElement>("[data-notify-filter]");
    if (!filter) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    notifyFilter = filter.dataset.notifyFilter || "all";
    syncNotificationData();
    runtime?.render();
  }, true);

  document.addEventListener("click", (event) => {
    if (!live) return;
    const target = event.target as Element | null;
    const nav = target?.closest<HTMLElement>("[data-nav]");
    if (nav?.dataset.nav === "apps" && requireDevice()) {
      window.setTimeout(() => { void refreshApps(false); }, 0);
    }
  }, true);

  document.addEventListener("change", (event) => {
    if (!live) return;
    const select = event.target as HTMLSelectElement;
    if (select.id === "scenario") {
      event.stopImmediatePropagation();
      select.value = String(runtime?.state.scenario ?? "no-device");
      void refreshDevices(true);
    }
  }, true);

  document.addEventListener("drop", (event) => {
    if (!live) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const files = event.dataTransfer?.files.length ?? 0;
    if (!files) return;
    openLegacy("files", "请在文件中心选择要发送的文件。");
  }, true);
}

function exposeTestApi() {
  Object.defineProperty(window, "__AURORA_RUNTIME__", {
    value: { refreshDevices, screenshot, toggleRecord, refreshApps, get serial() { return serial; }, get devices() { return devices; } },
    configurable: true,
  });
}

async function boot() {
  if (designMode) {
    document.querySelector(".prototype-bar")?.setAttribute("data-mode", "design");
    return;
  }
  // Wait until the inline prototype script has rendered and exported its state.
  for (let i = 0; i < 60; i += 1) {
    if (window.__AURORA_INTERNAL__) break;
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  const w = window.__AURORA_INTERNAL__;
  if (!w) throw new Error("界面运行时未初始化，请重新打开 MirrorDock。");
  runtime = {
    state: w.state, apps: w.getApps(), activities: w.getActivities(),
    nav: w.nav, render: w.render, renderSession: w.renderSession,
    toast: w.toast, openConfirm: w.openConfirm,
    handleAction: w.handleAction, deviceStatus: w.deviceStatus,
  };
  // Demo rows and activities must never be presented as real user data.
  w.setApps([]);
  w.setActivities([]);
  w.state.scenario = "no-device";
  w.state.session = "idle";
  w.state.recording = false;
  installActionBridge();
  restoreNotifications();
  syncNotificationData();
  void refreshPairing();
  void listen<PhoneNotification>("companion-notification", (event) => {
    const item = event.payload;
    if (!item || typeof item.pkg !== "string") return;
    const id = notificationIdentity(item);
    notifications = [item, ...notifications.filter((n) => notificationIdentity(n) !== id)].slice(0, 50);
    syncNotificationData();
    runtime?.render();
  }).catch(() => { /* companion events unavailable outside Tauri or before registration */ });
  exposeTestApi();
  document.querySelector(".prototype-bar")?.setAttribute("data-mode", "live");
  await refreshDevices();
  if (runtime.state.view === "apps") void refreshApps(false);
  void getVersion().then((version) => {
    liveData = { ...liveData, appVersion: version };
    window.__AURORA_LIVE_DATA__ = liveData;
    if (runtime?.state.view === "settings" && runtime.state.settingsTab === "about") runtime.render();
  }).catch(() => { /* version remains unknown */ });
  void refreshSessions();
  try {
    const current = await invoke<Recording | null>("current_recording");
    recording = current;
    if (runtime) runtime.state.recording = Boolean(current?.active);
  } catch { /* unknown */ }
  runtime.render();
}

void boot();

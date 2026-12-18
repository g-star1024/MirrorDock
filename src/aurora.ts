import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { register as registerGlobalShortcut, unregisterAll as unregisterAllGlobalShortcuts } from "@tauri-apps/plugin-global-shortcut";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openFilePicker, save as saveFilePicker } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { check as checkForUpdate } from "@tauri-apps/plugin-updater";
import { composeOptionsWithDesktop, defaultOptions, readOptions, type DesktopPref, type SessionOptions } from "./sessionOptions";
import { installAdvancedFeatures } from "./auroraAdvanced";
import { applyLocale, readLocale, writeLocale, type Locale } from "./i18n";

/**
 * Aurora v3.2 runtime bridge.
 *
 * The visual DOM/CSS comes from public/aurora/prototype.html verbatim. This
 * module never supplies demo devices, files, notifications or success states.
 * Live actions invoke real Tauri commands or show an honest in-Aurora state.
 */

type Device = {
  serial: string;
  label?: string;
  physical_serial?: string | null;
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
  version?: string | null;
  apk_bytes?: number | null;
};

type DeviceAppDetails = {
  package: string;
  version?: string | null;
  apk_bytes?: number | null;
  notice?: string | null;
};

type AuroraApp = {
  name: string;
  pkg: string;
  version?: string | null;
  apk_bytes?: number | null;
  details_error?: string;
  system?: boolean;
};

type DeviceCapabilities = {
  serial?: string;
  label?: string;
  android_release?: string | null;
  sdk?: number | null;
  mirroring_supported?: boolean | null;
  audio_forwarding_supported?: boolean | null;
  notices?: string[];
};

type VideoEncoderReport = {
  serial?: string;
  h265?: boolean | null;
  av1?: boolean | null;
  notice?: string | null;
};

type VideoEncoderProbeState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; report: VideoEncoderReport }
  | { status: "error"; error: string };

type DeviceLockReport = {
  keyguard?: "locked" | "unlocked" | "unknown" | string;
  secure_lock?: boolean | null;
  screen?: "awake" | "asleep" | "unknown" | string;
  explanation?: string;
  recovery?: string;
};

type MirrorSession = {
  serial?: string | null;
  phase?: "idle" | "unauthorized" | "offline" | "paired" | "connecting" | "streaming" | "failed" | string;
  first_frame?: unknown;
  error?: unknown;
};

type Recording = {
  serial?: string;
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
  port?: number | null;
};

type QrPairingOffer = { service_name: string; pairing_code: string; payload: string };
type QrPairingProgress = { stage?: string };
type CompanionOffer = { hosts: string[]; port: number; token: string; fingerprint: string };
type TrustedWireless = { endpoint: string; label?: string | null };
type PairedCompanion = { pairing_id: string; model?: string; last_seen?: number };
type TransferReceipt = { file_name?: string; path?: string; bytes?: number };
type OutputRecord = TransferReceipt & { kind: "shot" | "record"; at: number };
type ApkInstallReceipt = { summary?: string };
type ApkExportReceipt = { dir?: string; files?: { path: string }[]; total_bytes?: number };
type PhoneSearchResult = { name: string; path: string; bytes: number };
type AppSettings = { hide_dock_icon: boolean; auto_reconnect: boolean; recording_dir?: string | null };
type GlobalShortcutSettings = { screenshot: string; record: string; rotate: string };
type DiagnosticsPreview = { generated_at_ms: number; app_version: string; system: string; scrcpy_available: boolean; events: unknown[] };
type EntitlementView = { edition: string; key_id?: string | null; expires_at?: number | null };
type ApkQueueItem = { path: string; name: string; status: "pending" | "installing" | "done" | "failed"; message?: string };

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
    __AURORA_LOCALE__?: Locale;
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
let sessionOptions: SessionOptions = readOptions();
let liveData: Record<string, unknown> = { deviceName: "", deviceModel: "", devices: [], serial: "", sessionOptions, shortcuts: null, logDir: "", notifyKeep: false, autostart: null, autostartBusy: false, capabilities: null, lockReport: null, supportLoading: false, deviceSessions: {} };
const recordingsBySerial = new Map<string, Recording>();
const mirrorSessionsBySerial = new Map<string, MirrorSession>();
let notifications: PhoneNotification[] = [];
let notifyFilter = "all";
let notifyNotice: { key?: string; text: string } | null = null;
let pairing: PairingStatus | null = null;
let trustedWireless: TrustedWireless[] = [];
let pairedCompanions: PairedCompanion[] = [];
let adbQr: { offer: QrPairingOffer; image: string | null; progress: QrPairingProgress | null } | null = null;
let companionQr: { offer: CompanionOffer; payload: string; image: string | null } | null = null;
let connectNotice: { text: string; kind: "info" | "ok" | "warn" | "danger" } | null = null;
let connectBusy = false;
let adbQrTimer: number | null = null;
let companionQrTimer: number | null = null;
let devicePollTimer: number | null = null;
let deviceFiles: string[] | null = null;
let filesBusy = false;
let fileNotice = "";
let apkQueue: ApkQueueItem[] = [];
let apkBusy = false;
let apkCancelRequested = false;
let appActionBusy = "";
const appDetailsBusy = new Set<string>();
const videoEncoderProbes = new Map<string, VideoEncoderProbeState>();
const videoEncoderProbeGenerations = new Map<string, number>();
let appNotice = "";
let diagnostics: DiagnosticsPreview | null = null;
let diagnosticsBusy = false;
let appSettings: AppSettings | null = null;
const defaultGlobalShortcuts: GlobalShortcutSettings = { screenshot: "CommandOrControl+Alt+S", record: "CommandOrControl+Alt+R", rotate: "CommandOrControl+Alt+D" };
let globalShortcuts = readGlobalShortcuts();
let shortcutSignature = "";
let logDir = "";
let logDirError = "";
let entitlement: EntitlementView | null = null;
let starting = false;
let appsLoading = false;
let appsLoadedSerial = "";
let busyAction = "";
const recent: string[] = [];
publishSettingsData();

function message(error: unknown, fallback: string) {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const value = (error as { message?: unknown }).message;
    if (typeof value === "string") return value;
  }
  return fallback;
}

const shortcutModifiers = new Set(["CommandOrControl", "Command", "Cmd", "Control", "Ctrl", "Alt", "Option", "Meta", "Super", "Shift"]);

function isValidShortcut(combo: string): boolean {
  const parts = combo.trim().split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const keys = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return keys.some((key) => shortcutModifiers.has(key)) && keys.some((key) => !shortcutModifiers.has(key));
}

function readGlobalShortcuts(): GlobalShortcutSettings {
  const next = { ...defaultGlobalShortcuts };
  try {
    const value = JSON.parse(localStorage.getItem("mirrordock.shortcuts") ?? "null");
    if (value && typeof value === "object") {
      for (const action of ["screenshot", "record", "rotate"] as const) {
        const combo = (value as Record<string, unknown>)[action];
        if (typeof combo === "string" && isValidShortcut(combo)) next[action] = combo.trim();
      }
    }
  } catch { /* 本地设置不可用时使用默认组合。 */ }
  return next;
}

function publishSettingsData(): void {
  let notifyKeep = false;
  try { notifyKeep = localStorage.getItem("mirrordock.notifyKeep") === "1"; } catch { /* optional */ }
  const targetSerial = activeSerial();
  const videoEncoder = targetSerial ? videoEncoderProbes.get(targetSerial) ?? { status: "idle" as const } : { status: "idle" as const };
  liveData = { ...liveData, sessionOptions, videoEncoder, shortcuts: globalShortcuts, logDir, logDirError, notifyKeep, sessionPhase: mirrorSessionsBySerial.get(targetSerial)?.phase ?? "idle", recordingActive: Boolean(targetSerial && recordingsBySerial.get(targetSerial)?.active) };
  window.__AURORA_LIVE_DATA__ = liveData;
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

function activeSerial(): string {
  return currentDevice()?.serial ?? serial;
}

function isMirrorActive(target: string): boolean {
  const phase = mirrorSessionsBySerial.get(target)?.phase;
  return phase === "connecting" || phase === "streaming";
}

function syncSessionChrome(): void {
  const target = activeSerial();
  const phase = target ? mirrorSessionsBySerial.get(target)?.phase ?? "idle" : "idle";
  const deviceSessions = Object.fromEntries(devices.map((device) => {
    const session = mirrorSessionsBySerial.get(device.serial);
    return [device.serial, {
      phase: session?.phase ?? "idle",
      firstFrame: "unknown",
      recording: Boolean(recordingsBySerial.get(device.serial)?.active),
    }];
  }));
  liveData = { ...liveData, sessionPhase: phase, deviceSessions };
  window.__AURORA_LIVE_DATA__ = liveData;
  if (!runtime) return;
  runtime.state.session = target && isMirrorActive(target) ? "streaming" : "idle";
  runtime.renderSession?.();
}

function syncRecordingChrome(): void {
  const target = activeSerial();
  const recording = Boolean(target && recordingsBySerial.get(target)?.active);
  liveData = { ...liveData, recordingActive: recording };
  window.__AURORA_LIVE_DATA__ = liveData;
  if (!runtime) return;
  runtime.state.recording = recording;
}

function rememberRecording(value: Recording | null | undefined, expectedSerial: string): void {
  const target = value?.serial || expectedSerial;
  if (!target) return;
  if (value) recordingsBySerial.set(target, { ...value, serial: target });
  else recordingsBySerial.delete(target);
  syncRecordingChrome();
}

async function refreshRecording(target = activeSerial()): Promise<Recording | null> {
  if (!target) return null;
  try {
    const current = await invoke<Recording | null>("current_recording", { serial: target });
    rememberRecording(current && typeof current === "object" && !Array.isArray(current) ? current : null, target);
    if (target === activeSerial()) {
      runtime?.render();
      runtime?.renderSession?.();
    }
    return recordingsBySerial.get(target) ?? null;
  } catch {
    return recordingsBySerial.get(target) ?? null;
  }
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
  const nicknames = readNicknames();
  const nickname = device ? nicknames[deviceNicknameKey(device)] : "";
  const name = nickname || device?.label || device?.serial || "未连接手机";
  const kind = device?.connections?.some((c) => c.kind === "wifi") ? "wifi" : "usb";
  if (liveData.serial !== (device?.serial ?? "")) {
    liveData = { ...liveData, battery: null, charging: null, storageTotal: null, storageFree: null, snapshot: null, capabilities: null, capabilitiesError: "", lockReport: null, lockError: "", supportLoading: false };
    appsLoadedSerial = "";
    window.__AURORA_INTERNAL__?.setApps([]);
    syncSessionChrome();
    if (device?.state === "ready") void refreshDeviceSupport(device.serial);
    syncRecordingChrome();
    if (device?.state === "ready") {
      void refreshSessions();
      void refreshRecording(device.serial);
    }
  }
  liveData = {
    ...liveData,
    serial: device?.serial ?? "",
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
  publishSettingsData();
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

async function refreshDeviceSupport(deviceSerial: string) {
  if (!deviceSerial) return;
  void probeVideoEncoders(deviceSerial);
  liveData = { ...liveData, supportLoading: true };
  window.__AURORA_LIVE_DATA__ = liveData;
  const [capabilities, lockReport] = await Promise.allSettled([
    invoke<DeviceCapabilities>("probe_device_capabilities", { serial: deviceSerial }),
    invoke<DeviceLockReport>("device_lock_report", { serial: deviceSerial }),
  ]);
  if (activeSerial() !== deviceSerial) return;
  liveData = {
    ...liveData,
    capabilities: capabilities.status === "fulfilled" ? capabilities.value : null,
    capabilitiesError: capabilities.status === "rejected" ? message(capabilities.reason, "无法读取设备能力。") : "",
    lockReport: lockReport.status === "fulfilled" ? lockReport.value : null,
    lockError: lockReport.status === "rejected" ? message(lockReport.reason, "无法读取锁屏状态。") : "",
    supportLoading: false,
  };
  window.__AURORA_LIVE_DATA__ = liveData;
  runtime?.render();
}

function confirmedVideoCodec(targetSerial: string, codec: SessionOptions["video_codec"]): boolean {
  if (codec === "h264") return true;
  const probe = videoEncoderProbes.get(targetSerial);
  return probe?.status === "ready" && probe.report[codec] === true;
}

async function probeVideoEncoders(deviceSerial: string, force = false) {
  if (!deviceSerial) return;
  const previous = videoEncoderProbes.get(deviceSerial);
  if (!force && (previous?.status === "loading" || previous?.status === "ready")) return;
  const generation = (videoEncoderProbeGenerations.get(deviceSerial) ?? 0) + 1;
  videoEncoderProbeGenerations.set(deviceSerial, generation);
  videoEncoderProbes.set(deviceSerial, { status: "loading" });
  if (activeSerial() === deviceSerial) {
    publishSettingsData();
    runtime?.render();
  }
  try {
    const result = await invoke<VideoEncoderReport>("probe_video_encoders", { serial: deviceSerial });
    if (videoEncoderProbeGenerations.get(deviceSerial) !== generation) return;
    videoEncoderProbes.set(deviceSerial, {
      status: "ready",
      report: {
        ...result,
        serial: deviceSerial,
        h265: result.h265 === true ? true : result.h265 === false ? false : null,
        av1: result.av1 === true ? true : result.av1 === false ? false : null,
      },
    });
  } catch (error) {
    if (videoEncoderProbeGenerations.get(deviceSerial) !== generation) return;
    videoEncoderProbes.set(deviceSerial, { status: "error", error: message(error, "无法读取视频编码器。") });
  }
  if (activeSerial() === deviceSerial) {
    publishSettingsData();
    runtime?.render();
  }
}

async function refreshAutostart() {
  try {
    const enabled = await invoke<unknown>("plugin:autostart|is_enabled");
    liveData = { ...liveData, autostart: enabled === true, autostartError: "" };
  } catch (error) {
    liveData = { ...liveData, autostart: null, autostartError: message(error, "无法读取开机自启状态。") };
  }
  window.__AURORA_LIVE_DATA__ = liveData;
  runtime?.render();
}

async function toggleAutostart() {
  if (liveData.autostart == null || liveData.autostartBusy) return;
  const next = liveData.autostart !== true;
  liveData = { ...liveData, autostartBusy: true };
  runtime?.render();
  try {
    await invoke(next ? "plugin:autostart|enable" : "plugin:autostart|disable");
    liveData = { ...liveData, autostart: next, autostartError: "" };
    runtime?.toast(next ? "已开启开机自动启动。" : "已关闭开机自动启动。", "ok");
  } catch (error) {
    runtime?.toast(message(error, "无法修改开机自动启动；请检查系统登录项权限。"), "danger");
  } finally {
    liveData = { ...liveData, autostartBusy: false };
    window.__AURORA_LIVE_DATA__ = liveData;
    runtime?.render();
  }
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
    rememberOutput("shot", saved);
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

async function toggleRecord(targetSerial?: string | null) {
  if (starting || busyAction) return;
  const target = targetSerial === undefined ? requireDevice()?.serial ?? "" : targetSerial;
  if (!target) {
    if (targetSerial) runtime?.toast("计划录制的目标设备无效，请重新选择设备。", "danger");
    return;
  }
  starting = true;
  try {
    // 以该 serial 的实时状态决定开始还是停止；绝不能用另一台设备的录制状态代替。
    const current = await invoke<Recording | null>("current_recording", { serial: target });
    rememberRecording(current, target);
    if (current?.active) {
      const stopped = await invoke<Recording | null>("stop_recording", { serial: target });
      rememberRecording(stopped ? { ...stopped, active: false } : null, target);
      rememberOutput("record", stopped);
      runtime?.toast(stopped?.file_name ? `录像已保存：${stopped.file_name}` : "录制已结束。");
    } else {
      const started = await invoke<Recording>("start_recording", { serial: target, fileName: `mirrordock-record-${stamp()}.mp4` });
      rememberRecording(started, target);
      runtime?.toast("录制已开始；停止时会校验 MP4 文件。");
    }
  } catch (error) {
    runtime?.toast(message(error, "录制操作失败；录制为专业版功能，并需要可用显示会话。"), "danger");
    await refreshRecording(target);
  } finally {
    starting = false;
    syncRecordingChrome();
    runtime?.render();
    runtime?.renderSession?.();
  }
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
      version: app.version ?? null,
      apk_bytes: app.apk_bytes ?? null,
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

async function readAppDetails(pkg: string): Promise<void> {
  const device = requireDevice();
  if (!device || !pkg || appDetailsBusy.has(pkg)) return;
  appDetailsBusy.add(pkg);
  publishWorkspace();
  try {
    const details = await invoke<DeviceAppDetails>("get_device_app_details", { serial: device.serial, package: pkg });
    if (activeSerial() !== device.serial) return;
    const apps = (window.__AURORA_INTERNAL__?.getApps() ?? []) as AuroraApp[];
    const app = apps.find((item) => item.pkg === pkg);
    if (app) {
      app.version = details.version || null;
      app.apk_bytes = typeof details.apk_bytes === "number" ? details.apk_bytes : null;
      app.details_error = details.notice || undefined;
    }
    runtime?.toast(details.notice || `已读取 ${pkg} 的版本与 APK 大小。`, details.notice ? "warn" : "ok");
  } catch (error) {
    const apps = (window.__AURORA_INTERNAL__?.getApps() ?? []) as AuroraApp[];
    const app = apps.find((item) => item.pkg === pkg);
    if (app) app.details_error = message(error, "读取应用详情失败。");
    runtime?.toast(message(error, "读取应用详情失败。"), "danger");
  } finally {
    appDetailsBusy.delete(pkg);
    publishWorkspace();
  }
}

async function sendDeviceKey(button: HTMLButtonElement): Promise<void> {
  const device = currentDevice();
  const keycode = button.dataset.keycode || "";
  if (!device || !keycode || mirrorSessionsBySerial.get(device.serial)?.phase !== "streaming") {
    runtime?.toast("请先启动并等待镜像进程运行，再发送手机按键。", "warn");
    return;
  }
  button.disabled = true;
  try {
    await invoke("inject_device_key", { serial: device.serial, keycode });
  } catch (error) {
    runtime?.toast(message(error, "手机按键发送失败。"), "danger");
  } finally {
    syncSessionChrome();
  }
}

async function focusMirrorWindow(): Promise<void> {
  const device = currentDevice();
  if (!device) return;
  try {
    await invoke("focus_mirror_window", { serial: device.serial });
    runtime?.toast("系统已接受镜像窗口聚焦请求；若未置前，请检查辅助功能或窗口权限。", "ok");
  } catch (error) {
    runtime?.toast(message(error, "无法聚焦镜像窗口。"), "danger");
  }
}

function notificationIdentity(n: PhoneNotification) {
  return n.key ? `key:${n.key}` : `noid:${n.pkg}:${n.posted}:${n.title}`;
}

function syncNotificationData() {
  let notifyKeep = false;
  try { notifyKeep = localStorage.getItem("mirrordock.notifyKeep") === "1"; } catch { /* optional */ }
  liveData = { ...liveData, notifications, notificationCount: notifications.length, notifyFilter, notifyNotice, pairing, notifyKeep };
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
  publishConnect();
}

function publishConnect() {
  liveData = {
    ...liveData,
    pairing,
    connect: {
      trusted: trustedWireless,
      paired: pairedCompanions.map((device) => ({ id: device.pairing_id, name: device.model || "已配对手机" })),
      resident: Boolean(pairing?.resident),
      residentPort: pairing?.port ?? null,
      adbQr,
      companionQr,
      notice: connectNotice?.text ?? "",
      noticeKind: connectNotice?.kind ?? "info",
      busy: connectBusy,
    },
  };
  window.__AURORA_LIVE_DATA__ = liveData;
  runtime?.render();
}

function setConnectNotice(text: string, kind: "info" | "ok" | "warn" | "danger" = "info") {
  connectNotice = text ? { text, kind } : null;
  publishConnect();
}

function inputValue(id: string) {
  return (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? "";
}

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
  else await invoke("copy_text_to_clipboard", { text });
}

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}

function toolDialog(title: string, body: string) {
  let dialog = document.getElementById("aurora-tool-dialog") as HTMLDialogElement | null;
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "aurora-tool-dialog";
    document.body.appendChild(dialog);
  }
  dialog.style.cssText = "width:min(820px,calc(100vw - 32px));max-width:none;max-height:86vh;padding:0;border:0;background:transparent;color:var(--text);overflow:visible";
  dialog.innerHTML = `<div class="card" style="max-height:86vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:var(--shadow-pop)">
<div class="card-head" style="flex:none"><h2>${escapeHtml(title)}</h2><span class="spacer"></span><button class="icon-btn" type="button" data-close-tool aria-label="关闭">×</button></div>
<div class="card-body" style="overflow:auto">${body}</div></div>`;
  dialog.querySelectorAll("[data-close-tool]").forEach((button) => button.addEventListener("click", () => dialog?.close()));
  if (!dialog.open) dialog.showModal();
  return dialog;
}

function closeToolDialog() {
  const dialog = document.getElementById("aurora-tool-dialog") as HTMLDialogElement | null;
  dialog?.close();
}

type TransferRecord = { name: string; direction: "送往手机" | "从手机取回"; status: "done" | "failed" | "pending"; detail: string; path?: string; localPath?: string; at: number };
const transfers: TransferRecord[] = [];
const outputs: OutputRecord[] = [];

function publishWorkspace() {
  liveData = {
    ...liveData,
    deviceFiles,
    filesBusy,
    fileNotice,
    transfers: transfers.slice(0, 100),
    apkQueue,
    apkBusy,
    appActionBusy,
    appDetailsBusy: [...appDetailsBusy],
    appNotice,
    diagnostics,
    diagnosticsBusy,
    appSettings,
    entitlement,
  };
  window.__AURORA_LIVE_DATA__ = liveData;
  runtime?.render();
}

function deviceNicknameKey(device: Device | null) {
  const physical = (device as (Device & { physical_serial?: string | null }) | null)?.physical_serial;
  return physical || device?.serial || serial;
}

function readNicknames(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("mirrordock.deviceNicknames") ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && Boolean(entry[1].trim())));
  } catch { return {}; }
}

function openDeviceManager(focusNickname = false) {
  const device = requireDevice();
  if (!device) return;
  const key = deviceNicknameKey(device);
  const nicknames = readNicknames();
  let favorites: string[] = [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem("mirrordock.favoriteDevices") ?? "[]");
    if (Array.isArray(parsed)) favorites = parsed.filter((item): item is string => typeof item === "string");
  } catch { /* empty favorites */ }
  const favorite = favorites.includes(device.serial);
  const dialog = toolDialog("设备备注与收藏", `<div class="stack">
<p class="small muted">备注以物理序列号优先保存，USB / 无线切换可保留；收藏只影响本机设备列表，不改变连接或授权。</p>
<label class="setting-copy" for="device-nickname"><strong>设备备注</strong></label>
<input class="input" id="device-nickname" maxlength="40" value="${escapeHtml(nicknames[key] ?? "")}" placeholder="例如：小狸的 Pixel">
<div class="setting-row"><div class="setting-copy"><strong>收藏这台设备</strong><small>当前连接：${escapeHtml(device.serial)}</small></div><button class="btn ${favorite ? "danger" : "secondary"}" id="device-favorite">${favorite ? "取消收藏" : "加入收藏"}</button></div>
<div class="alert info">${escapeHtml(device.label || device.serial)}</div>
<div style="display:flex;justify-content:flex-end;gap:8px"><button class="btn secondary" data-close-tool>取消</button><button class="btn primary" id="save-device-nickname">保存备注</button></div></div>`);
  const input = dialog.querySelector<HTMLInputElement>("#device-nickname");
  if (focusNickname) { input?.focus(); input?.select(); }
  dialog.querySelector("#save-device-nickname")?.addEventListener("click", () => {
    const next = input?.value.trim() ?? "";
    const all = readNicknames();
    if (next) all[key] = next; else delete all[key];
    try { localStorage.setItem("mirrordock.deviceNicknames", JSON.stringify(all)); } catch { runtime?.toast("浏览器存储不可用，备注未能持久保存。", "warn"); }
    closeToolDialog();
    updateDeviceChrome(lastCheck);
    runtime?.toast(next ? "设备备注已保存。" : "设备备注已清除。", "ok");
  });
  dialog.querySelector("#device-favorite")?.addEventListener("click", () => {
    const current = new Set(favorites);
    if (current.has(device.serial)) current.delete(device.serial); else current.add(device.serial);
    try { localStorage.setItem("mirrordock.favoriteDevices", JSON.stringify([...current])); } catch { /* session-only state */ }
    closeToolDialog();
    runtime?.toast(current.has(device.serial) ? "已收藏当前设备。" : "已取消收藏。", "ok");
  });
}

async function previewDiagnostics() {
  if (diagnosticsBusy) return;
  diagnosticsBusy = true;
  publishWorkspace();
  try {
    diagnostics = await invoke<DiagnosticsPreview>("diagnostics_preview");
    const summary = `MirrorDock ${diagnostics.app_version}\n系统：${diagnostics.system}\nscrcpy：${diagnostics.scrcpy_available ? "可用" : "不可用"}\n事件：${diagnostics.events.length}`;
    const dialog = toolDialog("诊断预览", `<div class="stack"><dl class="kv">
<div><dt>应用版本</dt><dd>${escapeHtml(diagnostics.app_version)}</dd></div>
<div><dt>系统</dt><dd>${escapeHtml(diagnostics.system)}</dd></div>
<div><dt>scrcpy</dt><dd>${diagnostics.scrcpy_available ? "可用" : "不可用"}</dd></div>
<div><dt>最近事件</dt><dd>${diagnostics.events.length} 条</dd></div></dl>
<p class="small muted">诊断不收集序列号、配对码、路径、屏幕帧、剪贴板正文或密码；导出文件由你选择保存位置。</p>
<textarea class="input" id="diagnostic-summary" rows="5" readonly>${escapeHtml(summary)}</textarea>
<div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn secondary" id="copy-diagnostic-summary">复制摘要</button><button class="btn primary" id="export-diagnostic-file">导出 JSON</button></div></div>`);
    dialog.querySelector("#copy-diagnostic-summary")?.addEventListener("click", async () => {
      try { await copyText(summary); runtime?.toast("诊断摘要已复制。", "ok"); }
      catch { runtime?.toast("无法写入系统剪贴板，请手动选择文本框内容。", "warn"); }
    });
    dialog.querySelector("#export-diagnostic-file")?.addEventListener("click", () => void exportDiagnostics());
  } catch (error) {
    runtime?.toast(message(error, "无法收集诊断信息。"), "danger");
  } finally {
    diagnosticsBusy = false;
    publishWorkspace();
  }
}

async function exportDiagnostics() {
  try {
    const path = await saveFilePicker({ defaultPath: `mirrordock-diagnostics-${stamp()}.json`, filters: [{ name: "JSON 诊断", extensions: ["json"] }] });
    if (!path) return;
    const receipt = await invoke<{ path?: string }>("export_diagnostics", { path });
    runtime?.toast("诊断包已导出。", "ok");
    if (receipt.path) await revealItemInDir(receipt.path).catch(() => undefined);
  } catch (error) {
    runtime?.toast(message(error, "诊断导出失败。"), "danger");
  }
}

async function refreshDeviceFiles(announce = false) {
  const device = requireDevice();
  if (!device || filesBusy) return;
  filesBusy = true;
  fileNotice = "正在读取手机发送区…";
  publishWorkspace();
  try {
    deviceFiles = await invoke<string[]>("list_device_files", { serial: device.serial });
    fileNotice = `已读取 ${deviceFiles.length} 个发送区文件。`;
    if (announce) runtime?.toast(fileNotice, "ok");
  } catch (error) {
    fileNotice = message(error, "无法读取手机发送区。");
    runtime?.toast(fileNotice, "danger");
  } finally {
    filesBusy = false;
    publishWorkspace();
  }
}

function rememberTransfer(record: TransferRecord) {
  transfers.unshift(record);
  if (transfers.length > 100) transfers.length = 100;
  publishWorkspace();
}

async function sendLocalFile(localPath: string) {
  if (!localPath) return;
  const device = requireDevice();
  if (!device) return;
  const name = localPath.split(/[\\/]/).pop() || localPath;
  const record: TransferRecord = { name, direction: "送往手机", status: "pending", detail: "正在复制到手机发送区", localPath, at: Date.now() };
  rememberTransfer(record);
  try {
    const receipt = await invoke<TransferReceipt>("send_file_to_device", { serial: device.serial, localPath });
    record.status = "done";
    record.detail = receipt.file_name ? `已放入发送区：${receipt.file_name}` : "已放入手机发送区";
    runtime?.toast(`${name} 已发送到手机发送区。`, "ok");
    await refreshDeviceFiles();
  } catch (error) {
    record.status = "failed";
    record.detail = message(error, "发送失败");
    runtime?.toast(record.detail, "danger");
  }
  publishWorkspace();
}

async function chooseLocalFiles(apkOnly = false, multiple = false) {
  const device = requireDevice();
  if (!device) return;
  try {
    const selected = await openFilePicker({ multiple, filters: apkOnly ? [{ name: "Android APK", extensions: ["apk"] }] : undefined });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    for (const path of paths) {
      if (/\.apk$/i.test(path)) enqueueApks([path]);
      else if (!apkOnly) await sendLocalFile(path);
    }
  } catch (error) {
    runtime?.toast(message(error, "无法选择或发送文件。"), "danger");
  }
}

async function fetchDeviceFile(fileName: string) {
  const device = requireDevice();
  if (!device || !fileName) return;
  const record: TransferRecord = { name: fileName, direction: "从手机取回", status: "pending", detail: "正在复制到本机下载目录", at: Date.now() };
  rememberTransfer(record);
  try {
    const receipt = await invoke<TransferReceipt>("fetch_file_from_device", { serial: device.serial, fileName });
    record.status = "done";
    record.path = receipt.path;
    record.detail = receipt.path ? `已保存：${receipt.path}` : "已复制到本机下载 / MirrorDock";
    runtime?.toast(`已取回 ${fileName}。`, "ok");
    await refreshDeviceFiles();
  } catch (error) {
    record.status = "failed";
    record.detail = message(error, "取回失败");
    runtime?.toast(record.detail, "danger");
  }
  publishWorkspace();
}

function requestDeleteDeviceFile(fileName: string) {
  const device = requireDevice();
  if (!device || !fileName) return;
  runtime?.openConfirm(
    "删除手机发送区文件",
    `确定删除手机 Download/MirrorDock 中的「${fileName}」吗？此操作不可撤销。`,
    "删除文件",
    () => { void deleteDeviceFile(device.serial, fileName); },
    true,
  );
}

async function deleteDeviceFile(serial: string, fileName: string) {
  try {
    await invoke("delete_device_file", { serial, fileName });
    runtime?.toast(`已删除 ${fileName}。`, "ok");
    await refreshDeviceFiles();
  } catch (error) {
    runtime?.toast(message(error, "删除手机文件失败。"), "danger");
  }
}

async function revealTransfer(path?: string) {
  if (!path) { runtime?.toast("该记录没有可定位的本机文件路径；请在下载 / MirrorDock 中查看。", "warn"); return; }
  try { await revealItemInDir(path); }
  catch (error) { runtime?.toast(message(error, "无法在文件管理器中定位文件。"), "warn"); }
}

function rememberOutput(kind: OutputRecord["kind"], receipt: TransferReceipt | null | undefined) {
  if (!receipt?.path && !receipt?.file_name) return;
  outputs.unshift({ ...receipt, kind, at: Date.now() });
  if (outputs.length > 50) outputs.length = 50;
}

async function revealOutput(kind: OutputRecord["kind"]) {
  const latest = outputs.find((item) => item.kind === kind && item.path);
  if (latest?.path) { await revealTransfer(latest.path); return; }
  toolDialog(kind === "shot" ? "截图与输出" : "录像与输出", `<div class="stack"><div class="alert info">本次运行尚未记录可定位的${kind === "shot" ? "截图" : "录像"}。</div><p class="small muted">关闭此对话框，在「输出与历史」中查看当前截图和录制目录的磁盘文件；历史列表支持定位、删除和录像转 GIF。</p></div>`);
}

function enqueueApks(paths: string[]) {
  const known = new Set(apkQueue.map((item) => item.path));
  for (const path of paths) {
    if (!/\.apk$/i.test(path) || known.has(path)) continue;
    known.add(path);
    apkQueue.push({ path, name: path.split(/[\\/]/).pop() || path, status: "pending" });
  }
  if (runtime) runtime.state.appTab = "queue";
  appNotice = `队列共 ${apkQueue.length} 个 APK；安装时仍需在手机上确认。`;
  publishWorkspace();
}

async function pickApks() {
  const device = requireDevice();
  if (!device) return;
  try {
    const selected = await openFilePicker({ multiple: true, filters: [{ name: "Android APK", extensions: ["apk"] }] });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    enqueueApks(paths);
  } catch (error) { runtime?.toast(message(error, "无法选择 APK。"), "danger"); }
}

async function installApkQueue(mode: "all" | "failed" = "all") {
  const device = requireDevice();
  if (!device || apkBusy) return;
  const targets = apkQueue.filter((item) => mode === "failed" ? item.status === "failed" : item.status !== "done");
  if (!targets.length) { runtime?.toast(mode === "failed" ? "没有失败的安装项。" : "没有待安装的 APK。", "warn"); return; }
  apkBusy = true;
  apkCancelRequested = false;
  publishWorkspace();
  for (const item of targets) {
    if (apkCancelRequested) break;
    item.status = "installing";
    item.message = "等待 ADB 安装与手机端确认";
    publishWorkspace();
    try {
      const receipt = await invoke<ApkInstallReceipt>("install_apk_to_device", { serial: device.serial, apkPath: item.path });
      item.status = "done";
      item.message = receipt.summary || "安装命令已完成";
    } catch (error) {
      item.status = "failed";
      item.message = message(error, "安装失败");
    }
    publishWorkspace();
  }
  apkBusy = false;
  appNotice = apkCancelRequested ? "已停止后续安装；当前安装不会被中止。" : "队列执行结束，请逐项查看真实回执。";
  publishWorkspace();
}

function apkIndex(dataset: DOMStringMap | Record<string, string | undefined>) {
  const raw = dataset.index ?? dataset.id;
  const index = Number(raw);
  return Number.isInteger(index) && index >= 0 ? index : -1;
}

async function launchDeviceApp(pkg: string) {
  const device = requireDevice();
  if (!device || !pkg || appActionBusy) return;
  appActionBusy = `launch:${pkg}`;
  publishWorkspace();
  try {
    await invoke("launch_device_app", { serial: device.serial, package: pkg });
    runtime?.toast(`已请求启动 ${pkg}。`, "ok");
  } catch (error) { runtime?.toast(message(error, "无法启动应用。"), "danger"); }
  finally { appActionBusy = ""; publishWorkspace(); }
}

async function exportDeviceApp(pkg: string) {
  const device = requireDevice();
  if (!device || !pkg || appActionBusy) return;
  appActionBusy = `export:${pkg}`;
  publishWorkspace();
  try {
    const receipt = await invoke<ApkExportReceipt>("export_apk", { serial: device.serial, package: pkg });
    const first = receipt.files?.[0]?.path;
    runtime?.toast(`已导出 ${pkg} 的安装包。`, "ok");
    if (first) await revealItemInDir(first).catch(() => undefined);
  } catch (error) { runtime?.toast(message(error, "导出应用失败。"), "danger"); }
  finally { appActionBusy = ""; publishWorkspace(); }
}

function uninstallDeviceApp(pkg: string) {
  const device = requireDevice();
  if (!device || !pkg) return;
  runtime?.openConfirm("卸载应用", `确定卸载 ${pkg} 吗？应用数据将被清除，卸载后无法恢复；预装应用可能无法卸载。`, "卸载", () => {
    void (async () => {
      appActionBusy = `uninstall:${pkg}`;
      publishWorkspace();
      try {
        await invoke("uninstall_device_app", { serial: device.serial, package: pkg, keepData: false });
        runtime?.toast(`已卸载 ${pkg}。`, "ok");
        await refreshApps(false);
      } catch (error) { runtime?.toast(message(error, "卸载失败。"), "danger"); }
      finally { appActionBusy = ""; publishWorkspace(); }
    })();
  }, true);
}

async function refreshWirelessDevices() {
  try {
    trustedWireless = (await invoke<TrustedWireless[] | null>("list_trusted_wireless_devices")) ?? [];
  } catch (error) {
    setConnectNotice(message(error, "无法读取本机保存的无线设备。"), "danger");
    return;
  }
  publishConnect();
}

async function refreshPairedCompanions() {
  try {
    pairedCompanions = (await invoke<PairedCompanion[] | null>("companion_paired_devices")) ?? [];
  } catch {
    pairedCompanions = [];
  }
  publishConnect();
}

function stopAdbQrPolling() {
  if (adbQrTimer !== null) window.clearTimeout(adbQrTimer);
  adbQrTimer = null;
}

async function pollAdbQr(serviceName: string, pairingCode: string, startedAt: number) {
  if (!adbQr || adbQr.offer.service_name !== serviceName) return;
  try {
    const progress = await invoke<QrPairingProgress>("qr_pairing_progress", { serviceName, pairingCode });
    if (!adbQr || adbQr.offer.service_name !== serviceName) return;
    adbQr = { ...adbQr, progress };
    if (progress.stage === "done") {
      adbQr = null;
      stopAdbQrPolling();
      setConnectNotice("扫码配对已完成，正在更新设备列表。", "ok");
      await Promise.all([refreshDevices(), refreshWirelessDevices()]);
      return;
    }
    if (progress.stage === "ended" || Date.now() - startedAt > 150_000) {
      adbQr = null;
      stopAdbQrPolling();
      void invoke("end_qr_pairing", { serviceName }).catch(() => undefined);
      setConnectNotice(progress.stage === "ended" ? "扫码等待已结束，可重新生成二维码或改用配对码。" : "等待扫码超时；请确认手机与电脑在同一网络，或改用配对码。", "warn");
      return;
    }
  } catch { /* a single polling failure does not cancel the offer */ }
  if (adbQr && adbQr.offer.service_name === serviceName) {
    adbQrTimer = window.setTimeout(() => void pollAdbQr(serviceName, pairingCode, startedAt), 1500);
  }
}

async function beginAdbQrPairing() {
  if (connectBusy) return;
  connectBusy = true;
  try {
    const offer = await invoke<QrPairingOffer>("begin_qr_pairing");
    let image: string | null = null;
    try {
      const { default: QRCode } = await import("qrcode");
      image = await QRCode.toDataURL(offer.payload, { width: 220, margin: 1 });
    } catch { /* pairing code remains available when QR rendering is unavailable */ }
    stopAdbQrPolling();
    adbQr = { offer, image, progress: null };
    setConnectNotice("二维码已生成；请在手机无线调试中选择扫码配对。", "info");
    adbQrTimer = window.setTimeout(() => void pollAdbQr(offer.service_name, offer.pairing_code, Date.now()), 1200);
  } catch (error) {
    setConnectNotice(message(error, "无法生成无线调试配对二维码。"), "danger");
  } finally {
    connectBusy = false;
    publishConnect();
  }
}

async function endAdbQrPairing() {
  if (!adbQr) return;
  const serviceName = adbQr.offer.service_name;
  stopAdbQrPolling();
  adbQr = null;
  try { await invoke("end_qr_pairing", { serviceName }); } catch { /* local offer is cleared regardless */ }
  setConnectNotice("已停止扫码等待。", "info");
}

async function pairWireless() {
  const endpoint = inputValue("wireless-pair-endpoint");
  const code = inputValue("wireless-pair-code");
  const connectEndpoint = inputValue("wireless-connect-endpoint");
  if (!endpoint || !/^\d{6}$/.test(code)) {
    setConnectNotice("请填写手机显示的配对地址和 6 位配对码。", "warn");
    return;
  }
  if (!connectEndpoint) {
    setConnectNotice("请同时填写无线调试主页的连接地址与端口；配对端口和连接端口不同。", "warn");
    return;
  }
  connectBusy = true;
  publishConnect();
  try {
    await invoke("pair_wireless_device", { endpoint, pairingCode: code });
    await invoke("connect_wireless_device", { endpoint: connectEndpoint });
    setConnectNotice("配对与连接请求已完成，正在更新设备列表。", "ok");
    await Promise.all([refreshDevices(), refreshWirelessDevices()]);
  } catch (error) {
    setConnectNotice(message(error, "无线连接未完成；请重新核对配对码、地址和同一 Wi-Fi 网络。"), "danger");
  } finally {
    connectBusy = false;
    publishConnect();
  }
}

async function connectWirelessEndpoint(endpoint: string) {
  if (!endpoint) {
    setConnectNotice("请填写连接地址与端口。", "warn");
    return;
  }
  connectBusy = true;
  publishConnect();
  try {
    await invoke("connect_wireless_device", { endpoint });
    setConnectNotice("连接请求已发送，正在更新设备列表。", "ok");
    await refreshDevices();
  } catch (error) {
    setConnectNotice(message(error, "无法连接该无线设备；端口可能已变化，请重新查看手机无线调试页。"), "danger");
  } finally {
    connectBusy = false;
    publishConnect();
  }
}

function forgetWireless(endpoint: string) {
  if (!endpoint) return;
  runtime?.openConfirm("移除本机无线记录", `确定移除 ${endpoint} 吗？这会删除 MirrorDock 保存的互信记录并断开当前连接，但不会撤销手机上的 USB 调试授权。`, "移除", () => {
    void (async () => {
      try {
        await invoke("forget_trusted_wireless_device", { endpoint });
        setConnectNotice("本机无线记录已移除。", "ok");
        await Promise.all([refreshDevices(), refreshWirelessDevices()]);
      } catch (error) {
        setConnectNotice(message(error, "无法移除无线记录。"), "danger");
      }
    })();
  }, true);
}

function stopCompanionPolling() {
  if (companionQrTimer !== null) window.clearInterval(companionQrTimer);
  companionQrTimer = null;
}

function startCompanionPolling() {
  stopCompanionPolling();
  let lastPhase = pairing?.phase;
  let lastResident = pairing?.resident;
  companionQrTimer = window.setInterval(() => {
    void (async () => {
      try {
        const next = await invoke<PairingStatus>("companion_pairing_status");
        const changed = next.phase !== lastPhase || next.resident !== lastResident;
        pairing = next;
        if (changed) {
          lastPhase = next.phase;
          lastResident = next.resident;
          syncNotificationData();
          publishConnect();
        }
        if (next.phase === "connected") {
          stopCompanionPolling();
          companionQr = null;
          await refreshPairedCompanions();
        }
      } catch { /* keep the current visible state for the next poll */ }
    })();
  }, 2000);
}

async function beginCompanionPairing() {
  if (connectBusy) return;
  connectBusy = true;
  try {
    const offer = await invoke<CompanionOffer>("companion_begin_pairing");
    const payload = `MDP2|${offer.hosts.join(",")}|${offer.port}|${offer.token}|${offer.fingerprint}`;
    let image: string | null = null;
    try {
      const { default: QRCode } = await import("qrcode");
      image = await QRCode.toDataURL(payload, { width: 220, margin: 1 });
    } catch { /* payload remains copyable if QR rendering is unavailable */ }
    companionQr = { offer, payload, image };
    pairing = { phase: "listening", resident: pairing?.resident ?? false, port: pairing?.port ?? null };
    setConnectNotice("伴侣配对二维码已生成，等待手机扫码。", "info");
    await refreshPairedCompanions();
    startCompanionPolling();
  } catch (error) {
    setConnectNotice(message(error, "无法开始伴侣配对。"), "danger");
  } finally {
    connectBusy = false;
    publishConnect();
  }
}

async function stopCompanionPairing() {
  stopCompanionPolling();
  try { await invoke("companion_end_pairing"); } catch (error) {
    setConnectNotice(message(error, "结束配对失败。"), "danger");
    return;
  }
  companionQr = null;
  pairing = null;
  setConnectNotice("已结束伴侣配对。", "info");
}

async function startResidentChannel() {
  try {
    const port = await invoke<number>("companion_begin_resident");
    pairing = { phase: pairing?.phase ?? "idle", resident: true, port };
    setConnectNotice(`常驻通道已开启（端口 ${port}）。若手机提示没有可直连电脑，请在通道开启后重新扫码。`, "ok");
  } catch (error) {
    setConnectNotice(message(error, "无法开启常驻通道。"), "danger");
  }
}

async function stopResidentChannel() {
  try {
    await invoke("companion_end_resident");
    pairing = { phase: pairing?.phase ?? "idle", resident: false, port: null };
    setConnectNotice("常驻通道已关闭。", "info");
  } catch (error) {
    setConnectNotice(message(error, "无法关闭常驻通道。"), "danger");
  }
}

function unpairCompanion(id: string) {
  if (!id) return;
  runtime?.openConfirm("解除伴侣互信", "解除后该手机需要重新扫码配对。此操作会销毁本机 PairingIdentity，其他已配对设备的记录会保留。", "解除互信", () => {
    void (async () => {
      try {
        await invoke("companion_unpair_device", { pairingId: id });
        await refreshPairedCompanions();
        setConnectNotice("该手机的互信记录已移除。", "ok");
      } catch (error) {
        setConnectNotice(message(error, "无法解除互信。"), "danger");
      }
    })();
  }, true);
}

function showConnectionGuide() {
  runtime?.openConfirm(
    "连接与授权指引",
    "1. 用数据线连接手机，并在「开发者选项」中启用 USB 调试。\n2. 保持手机解锁，在系统弹窗中允许这台电脑的调试授权。\n3. 若没有弹窗，可拔插数据线、撤销手机上的 USB 调试授权后重试，或改用同 Wi-Fi 下的无线调试。\n4. 无线配对端口与连接端口不同；端口在关闭无线调试后可能变化。\nMirrorDock 不会绕过锁屏、USB 授权或 Android 安全限制。",
    "知道了",
    () => undefined,
  );
}

function showWiredSwitchGuide() {
  runtime?.openConfirm(
    "改用 USB 有线连接",
    "1. 用支持数据传输的 USB 线连接手机与电脑，不要只使用充电线。\n2. 保持手机解锁；若弹出“允许 USB 调试”，核对电脑指纹后允许。\n3. 在手机 USB 用途中选择文件传输或 USB 调试相关模式；仅充电可能无法被 ADB 识别。\n4. 点击“重新检测”，确认设备状态为“就绪”。无线端口可能变化，切换后请重新选择 USB 设备。\nMirrorDock 不会绕过授权，也不会替手机自动切换 USB 模式。",
    "重新检测",
    () => { void refreshDevices(true); },
  );
}

async function refreshSessions() {
  try {
    const sessions = await invoke<MirrorSession[] | null>("mirror_sessions");
    mirrorSessionsBySerial.clear();
    for (const session of sessions ?? []) {
      if (session.serial) mirrorSessionsBySerial.set(session.serial, session);
    }
    syncSessionChrome();
    void syncGlobalShortcuts();
    runtime?.render();
    runtime?.renderSession?.();
  } catch { /* status remains unknown rather than claiming streaming */ }
}

async function toggleMirror() {
  const device = requireDevice();
  if (!device || busyAction) return;
  busyAction = "mirror";
  try {
    const stopping = isMirrorActive(device.serial);
    if (stopping) {
      await invoke("stop_mirroring", { serial: device.serial });
      mirrorSessionsBySerial.set(device.serial, { serial: device.serial, phase: "idle" });
      runtime?.toast("镜像会话已结束。");
    } else {
      const options = await sessionOptionsFor(device);
      if (!confirmedVideoCodec(device.serial, options.video_codec)) {
        runtime?.toast(`当前设备尚未明确列出 ${options.video_codec.toUpperCase()} 编码器，已阻止启动。请改用 H.264，或在“设置 → 镜像”重新探测。`, "warn");
        const probe = videoEncoderProbes.get(device.serial);
        if (!probe || probe.status === "idle" || probe.status === "error") void probeVideoEncoders(device.serial);
        return;
      }
      await invoke("start_mirroring", { serial: device.serial, options, recordFileName: null });
      mirrorSessionsBySerial.set(device.serial, { serial: device.serial, phase: "streaming" });
      runtime?.toast("镜像窗口已启动。");
    }
    syncSessionChrome();
    await refreshSessions();
    runtime?.render();
    runtime?.renderSession?.();
  } catch (error) {
    runtime?.toast(message(error, "无法启动或结束镜像；请检查授权、scrcpy 与会话状态。"), "danger");
  } finally { busyAction = ""; }
}

async function arrangeMirrorWindows() {
  try {
    const result = await invoke<{ moved?: number; total?: number; note?: string }>("arrange_mirror_windows");
    runtime?.toast(result.note || `已排列 ${result.moved ?? 0} / ${result.total ?? 0} 个镜像窗口。`, result.moved ? "ok" : "warn");
  } catch (error) {
    runtime?.toast(message(error, "窗口排列失败；请检查系统辅助功能或窗口工具权限。"), "danger");
  }
}

async function stopAllMirrorSessions() {
  try {
    const sessions = await invoke<MirrorSession[]>("mirror_sessions");
    const serials = [...new Set(sessions.map((session) => session.serial).filter((item): item is string => Boolean(item)))];
    if (!serials.length) { runtime?.toast("当前没有可结束的镜像会话。"); return; }
    for (const item of serials) await invoke("stop_mirroring", { serial: item });
    await refreshSessions();
    runtime?.toast(`已请求结束 ${serials.length} 个镜像会话。`, "ok");
  } catch (error) {
    runtime?.toast(message(error, "结束全部镜像会话失败。"), "danger");
  }
}

function searchPhoneFiles(device: Device, query: string, results: HTMLElement | null): void {
  if (!query) return;
  if (results) results.textContent = "正在搜索…";
  void invoke<PhoneSearchResult[]>("search_phone_files", { serial: device.serial, query }).then((items) => {
    if (!results) return;
    if (!items.length) { results.textContent = "没有找到匹配文件。"; return; }
    results.innerHTML = `<div class="table-wrap"><table><thead><tr><th>名称</th><th>路径</th><th>大小</th></tr></thead><tbody>${items.map((item) => `<tr><td>${escapeHtml(item.name)}</td><td><code>${escapeHtml(item.path)}</code></td><td>${item.bytes.toLocaleString()} B</td></tr>`).join("")}</tbody></table></div>`;
  }).catch((error) => { if (results) results.textContent = message(error, "搜索失败"); });
}

function openPhoneSearch() {
  const device = requireDevice();
  if (!device) return;
  const dialog = toolDialog("搜索手机公共存储", `<form id="phone-search-form" class="stack">
<p class="small muted">搜索文件名，1–64 个字符；不能包含空白或 <code>* ?</code> 等 shell 元字符。</p>
<div style="display:flex;gap:8px"><input class="input" id="phone-search-query" maxlength="64" required placeholder="输入文件名关键词" style="flex:1"><button class="btn primary" type="submit">搜索</button></div>
<div id="phone-search-results" class="small muted">输入关键词后开始搜索。</div></form>`);
  const form = dialog.querySelector("#phone-search-form");
  const input = dialog.querySelector<HTMLInputElement>("#phone-search-query");
  const results = dialog.querySelector<HTMLElement>("#phone-search-results");
  input?.focus();
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    searchPhoneFiles(device, input?.value.trim() ?? "", results);
  });
}

async function sendCompanionClipboard() {
  try {
    const sent = await invoke<boolean | null>("companion_clipboard_send");
    if (sent === null) runtime?.toast("本机剪贴板没有可发送的文本。", "warn");
    else if (sent === false) runtime?.toast("手机伴侣离线或常驻通道未连接，未发送。", "warn");
    else runtime?.toast("剪贴板文本已发送到已连接伴侣。", "ok");
  } catch (error) { runtime?.toast(message(error, "无法发送剪贴板文本。"), "danger"); }
}

function showClipboardReadNotice() {
  toolDialog("读取手机剪贴板", `<div class="stack"><div class="alert warning">当前桌面端没有读取手机剪贴板的接口，不能自动回填或展示手机剪贴板内容。</div><p class="small muted">“发送剪贴板到手机”会读取本机文本并通过已配对的常驻伴侣通道发送；反向读取需要 Android 伴侣提供新的受权限保护接口。</p></div>`);
}

function showNotificationGuide() {
  toolDialog("手机通知权限", `<div class="stack">
<div class="alert info">通知同步由 Android 伴侣通过通知使用权读取；桌面端不能替手机授予该权限，也没有“全部标为已读”的命令。</div>
<ol class="small" style="line-height:1.9;padding-left:20px"><li>在手机上打开系统设置 → 应用 → MirrorDock 伴侣。</li><li>找到“通知使用权 / 通知访问权限”，允许伴侣读取通知。</li><li>保持伴侣常驻连接；清除单条通知或全部清空会同步到手机，手机离线时不会伪造成功。</li></ol>
<p class="small muted">不同品牌路径可能不同，可在手机设置顶部搜索“通知使用权”。</p></div>`);
}

async function checkForAuroraUpdate() {
  const dialog = toolDialog("检查更新", `<div class="stack"><p id="update-status" class="small muted">正在连接更新服务…</p><div style="display:flex;justify-content:flex-end"><button class="btn secondary" data-close-tool>关闭</button></div></div>`);
  const status = dialog.querySelector<HTMLElement>("#update-status");
  try {
    const update = await checkForUpdate();
    if (!update) { if (status) status.textContent = "当前已是更新通道中的最新版本。"; return; }
    if (status) status.innerHTML = `<strong>发现新版本 ${escapeHtml(update.version)}</strong>${update.body ? `<p style="white-space:pre-wrap">${escapeHtml(update.body)}</p>` : ""}`;
    const button = document.createElement("button");
    button.className = "btn primary";
    button.textContent = "下载并安装";
    button.addEventListener("click", () => {
      button.disabled = true;
      if (status) status.textContent = "正在下载并校验更新；完成前请勿关闭应用…";
      void update.downloadAndInstall().then(async () => {
        if (status) status.textContent = "更新已安装，应用即将重启。";
        await invoke("restart_app");
      }).catch((error) => {
        button.disabled = false;
        if (status) status.textContent = message(error, "更新失败");
      });
    });
    dialog.querySelector(".card-body")?.prepend(button);
  } catch (error) {
    if (status) status.textContent = message(error, "检查更新失败；请检查网络或稍后重试。");
  }
}

function openNotices() {
  toolDialog("关于、许可与组件", `<div class="stack"><p>MirrorDock 在本机运行，手机画面与文件不会经过 MirrorDock 云服务。</p>
<p class="small muted">Android 调试使用 ADB，画面与控制依赖 scrcpy（Apache-2.0）；全部第三方组件的版权声明见安装目录内的 THIRD_PARTY_NOTICES 文件。MirrorDock 使用 Apache-2.0 许可证。</p>
<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn secondary" data-open-url="https://g-star1024.github.io/MirrorDock/">打开官网</button><button class="btn secondary" data-open-url="https://github.com/g-star1024/MirrorDock">GitHub 仓库</button></div></div>`);
  dialogBindExternalLinks();
}

function dialogBindExternalLinks() {
  document.querySelectorAll<HTMLElement>("[data-open-url]").forEach((button) => {
    if (button.dataset.bound === "1") return;
    button.dataset.bound = "1";
    button.addEventListener("click", () => {
      const url = button.dataset.openUrl || "";
      if (!/^https:\/\//i.test(url)) return;
      void openUrl(url).catch((error) => runtime?.toast(message(error, "无法打开外部链接。"), "warn"));
    });
  });
}

function showActivation() {
  const dialog = toolDialog("激活专业版", `<form id="activation-form" class="stack"><p class="small muted">许可证由本机后端校验；激活状态以服务端返回的真实权益为准。</p><input class="input" id="license-key" autocomplete="off" placeholder="输入许可证密钥" required><div id="activation-status" class="small muted">${entitlement ? `当前版本：${escapeHtml(entitlement.edition)}` : ""}</div><div style="display:flex;justify-content:flex-end;gap:8px"><button class="btn secondary" type="button" data-close-tool>取消</button><button class="btn primary" type="submit">激活</button></div></form>`);
  dialog.querySelector("#activation-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = dialog.querySelector<HTMLInputElement>("#license-key")?.value.trim() ?? "";
    if (!key) return;
    const status = dialog.querySelector<HTMLElement>("#activation-status");
    if (status) status.textContent = "正在校验…";
    void invoke<EntitlementView>("entitlement_activate", { licenseKey: key }).then((view) => {
      entitlement = view;
      publishWorkspace();
      closeToolDialog();
      runtime?.toast(`激活校验完成：${view.edition}`, "ok");
    }).catch((error) => { if (status) status.textContent = message(error, "激活失败"); });
  });
}

async function refreshAppSettingsAndEntitlement() {
  const [nextSettings, nextEntitlement] = await Promise.allSettled([
    invoke<AppSettings>("get_app_settings"),
    invoke<EntitlementView>("entitlement_status"),
  ]);
  if (nextSettings.status === "fulfilled") appSettings = nextSettings.value;
  if (nextEntitlement.status === "fulfilled") entitlement = nextEntitlement.value;
  publishWorkspace();
}

async function updateAppSettings(patch: Partial<AppSettings>) {
  if (!appSettings) return;
  const previous = appSettings;
  const candidate = { ...appSettings, ...patch };
  appSettings = candidate;
  publishWorkspace();
  try {
    appSettings = await invoke<AppSettings>("set_app_settings", { settings: candidate });
    publishWorkspace();
    runtime?.toast("通用设置已保存。", "ok");
  } catch (error) {
    appSettings = previous;
    publishWorkspace();
    runtime?.toast(message(error, "保存通用设置失败。"), "danger");
  }
}

async function chooseRecordingDirectory() {
  try {
    const selected = await openFilePicker({ directory: true, multiple: false, title: "选择录像保存目录" });
    if (typeof selected === "string" && selected) await updateAppSettings({ recording_dir: selected });
  } catch (error) {
    runtime?.toast(message(error, "选择录像目录失败。"), "danger");
  }
}

async function deactivateLicense() {
  try {
    entitlement = await invoke<EntitlementView>("entitlement_deactivate");
    publishWorkspace();
    closeToolDialog();
    runtime?.toast(`本机授权已撤销，当前版本：${entitlement.edition}。`, "ok");
  } catch (error) {
    runtime?.toast(message(error, "撤销本机授权失败。"), "danger");
  }
}

async function sessionOptionsFor(device: Device | null | undefined): Promise<SessionOptions> {
  const options = readOptions();
  if (!device) return options;
  const prefs = await invoke<Record<string, DesktopPref | null> | null>("get_desktop_prefs");
  const key = device.physical_serial || device.serial;
  return composeOptionsWithDesktop(options, prefs?.[key] ?? null);
}

async function applyCurrentSessionOptions(serial?: string | null, codecChange?: { from: SessionOptions["video_codec"]; to: SessionOptions["video_codec"] }): Promise<boolean> {
  const device = serial ? devices.find((item) => item.serial === serial) ?? currentDevice() : currentDevice();
  try {
    const options = await sessionOptionsFor(device);
    const result = await invoke("update_session_options", { options, recordFileName: null, serial: device?.serial ?? null });
    runtime?.toast(result ? "会话选项已更新；活动镜像可能按新配置重建。" : "会话选项已保存，将在下次启动镜像时生效。", "ok");
    return true;
  } catch (error) {
    if (codecChange && sessionOptions.video_codec === codecChange.to) {
      writeSessionOptions({ ...sessionOptions, video_codec: codecChange.from });
    }
    runtime?.toast(message(error, "无法应用会话选项。"), "danger");
    return false;
  }
}

function writeSessionOptions(next: SessionOptions): boolean {
  try {
    localStorage.setItem("mirrordock.sessionOptions", JSON.stringify(next));
  } catch (error) {
    runtime?.toast(message(error, "无法保存镜像设置。"), "danger");
    return false;
  }
  sessionOptions = next;
  publishSettingsData();
  runtime?.render();
  return true;
}

function persistSessionOptions(next: SessionOptions, rollbackCodecFrom?: SessionOptions["video_codec"]): void {
  if (!writeSessionOptions(next)) return;
  const codecChange = rollbackCodecFrom && rollbackCodecFrom !== next.video_codec
    ? { from: rollbackCodecFrom, to: next.video_codec }
    : undefined;
  void applyCurrentSessionOptions(undefined, codecChange);
}

function changeSessionOption(key: keyof SessionOptions, raw: string | boolean | null): void {
  if (key === "record" && raw === true && entitlement?.edition !== "pro") {
    runtime?.toast("视频录制是专业版功能，请先在「版本与授权」中激活。", "warn");
    return;
  }
  if (key === "video_codec") {
    if (raw !== "h264" && raw !== "h265" && raw !== "av1") return;
    const device = currentDevice();
    if (!device || !confirmedVideoCodec(device.serial, raw)) {
      runtime?.toast("只有当前设备的 scrcpy 编码器列表明确支持该项时才能选择；未知和未列出均不会开放。", "warn");
      return;
    }
  }
  const previousCodec = sessionOptions.video_codec;
  let value: SessionOptions[keyof SessionOptions] = raw as SessionOptions[keyof SessionOptions];
  if (key === "rotation" || key === "max_fps") value = raw === "" || raw === null ? null : Number(raw);
  if (key === "shortcut_mod") value = raw || null;
  const next = { ...sessionOptions, [key]: value } as SessionOptions;
  if (key === "camera_source" && value === true) next.desktop_mode = false;
  persistSessionOptions(next, key === "video_codec" ? previousCodec : undefined);
}

async function loadLogDir(): Promise<void> {
  try {
    logDir = await invoke<string>("get_log_dir");
    logDirError = "";
  } catch (error) {
    logDirError = message(error, "暂时无法读取日志目录。");
  }
  publishSettingsData();
  if (runtime?.state.view === "settings" && runtime.state.settingsTab === "logs") runtime.render();
}

async function syncGlobalShortcuts(): Promise<void> {
  const active = [...mirrorSessionsBySerial.values()].some((session) => session.phase === "connecting" || session.phase === "streaming");
  const signature = active ? ["screenshot", "record", "rotate"].map((key) => globalShortcuts[key as keyof GlobalShortcutSettings]).join("|") : "";
  if (signature === shortcutSignature) return;
  shortcutSignature = signature;
  try {
    await unregisterAllGlobalShortcuts();
    if (!active) return;
    await registerGlobalShortcut(globalShortcuts.screenshot, (event) => {
      if (event.state === "Pressed") void screenshot();
    });
    await registerGlobalShortcut(globalShortcuts.record, (event) => {
      if (event.state === "Pressed") void toggleRecord();
    });
    await registerGlobalShortcut(globalShortcuts.rotate, (event) => {
      if (event.state !== "Pressed") return;
      const current = readOptions();
      const next = { ...current, rotation: (current.rotation + 90) % 360 };
      persistSessionOptions(next);
    });
  } catch (error) {
    shortcutSignature = "";
    runtime?.toast(message(error, "全局快捷键注册失败，请检查组合键是否被占用。"), "warn");
  }
}

function persistGlobalShortcuts(next: GlobalShortcutSettings): boolean {
  try {
    localStorage.setItem("mirrordock.shortcuts", JSON.stringify(next));
  } catch (error) {
    runtime?.toast(message(error, "无法保存快捷键。"), "danger");
    return false;
  }
  globalShortcuts = next;
  shortcutSignature = "";
  publishSettingsData();
  void syncGlobalShortcuts();
  return true;
}

function showPrivacyPermissionGuide(): void {
  toolDialog("手机权限设置指南", `<div class="stack">
<div class="alert info">以下开关位于 Android 系统设置，MirrorDock 无法自行授予，也不会把未确认的权限显示为已开启。</div>
<section><h3>通知使用权</h3><p class="small muted">打开手机「设置 → 应用 → 特殊应用权限 → 通知使用权」，找到并启用 MirrorDock 伴侣。不同品牌的菜单名称可能略有差异。</p></section>
<section><h3>无障碍服务</h3><p class="small muted">需要远程界面操作时，打开「设置 → 无障碍 → 已下载的应用 / 服务」，启用 MirrorDock 伴侣相关服务，并阅读系统提示。</p></section>
<section><h3>撤销 USB 调试授权</h3><p class="small muted">「撤销本机授权」只清理当前电脑的 ADB 授权记录，不能远程关闭手机上的通知、无障碍或无线调试开关。</p></section>
</div>`);
}

async function revokeLocalDebugAccess(): Promise<void> {
  const device = requireDevice();
  if (!device) return;
  try {
    const result = await invoke<{ adb_restarted?: boolean; remaining_devices?: number }>("revoke_device_access", { serial: device.serial });
    runtime?.toast(`已撤销 ${device.label || device.serial} 在本机的 ADB 授权记录。${result.adb_restarted ? "ADB 服务已重启，请在手机上重新确认授权。" : "请重新连接并在手机上确认授权。"}`, "ok");
    await refreshDevices(false);
  } catch (error) {
    runtime?.toast(message(error, "撤销 USB 调试授权失败。"), "danger");
  }
}

async function setDeviceControl(kind: string, input: HTMLInputElement): Promise<void> {
  const device = requireDevice();
  if (!device || (kind !== "brightness" && kind !== "volume")) return;
  const value = Number(input.value);
  try {
    await invoke(`set_device_${kind}`, { serial: device.serial, value });
    const output = input.parentElement?.querySelector("b");
    if (output) output.textContent = kind === "brightness" ? `${Math.round(value / 255 * 100)}%` : `${value} / 15`;
    await refreshDeviceSnapshot(device.serial);
  } catch (error) {
    runtime?.toast(message(error, kind === "brightness" ? "亮度设置失败。" : "音量设置失败。"), "danger");
    await refreshDeviceSnapshot(device.serial);
  }
}

function filterHelp(query: string): void {
  const normalized = query.trim().toLowerCase();
  document.querySelectorAll<HTMLElement>(".page details").forEach((item) => {
    item.hidden = Boolean(normalized) && !item.textContent?.toLowerCase().includes(normalized);
  });
  const clear = document.querySelector<HTMLElement>('[data-action="clear-help-search"]');
  if (clear) clear.hidden = !normalized;
}

async function revealLogDirectory(includeFile: boolean) {
  try {
    const directory = await invoke<string>("get_log_dir");
    const path = includeFile ? `${directory.replace(/[\\/]$/, "")}/mirrordock.log` : directory;
    await revealItemInDir(path);
  } catch (error) {
    runtime?.toast(message(error, "日志目录尚未生成或无法打开。"), "warn");
  }
}

function showFeatureStatus(feature: string) {
  const names: Record<string, string> = {
    present: "演示与幻灯片", schedule: "定时任务", replay: "操作回放", desktop: "桌面模式", gallery: "手机相册", fileman: "完整文件管理", record: "录像与 GIF", shot: "截图历史", multi: "多设备会话",
  };
  toolDialog(names[feature] || "功能状态", `<div class="stack"><div class="alert warning">该高级工作流尚未完整迁移到 Aurora，当前没有用演示数据模拟执行，也不会跳转旧版。</div><p class="small muted">你仍可使用 Aurora 已接入的设备、连接、截图、镜像、通知、应用和发送区文件操作。若此功能依赖特定手机页面或后台命令，需要逐项迁移并完成真机验证后才能开放为可用状态。</p></div>`);
}

function installActionBridge() {
  document.addEventListener("click", (event) => {
    if (!live) return;
    const target = event.target as Element | null;
    const optionToggle = target?.closest<HTMLButtonElement>("[data-option-toggle]");
    if (optionToggle?.dataset.optionToggle) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const key = optionToggle.dataset.optionToggle as keyof SessionOptions;
      changeSessionOption(key, !sessionOptions[key]);
      return;
    }
    const act = target?.closest<HTMLElement>("[data-action]");
    if (!act) return;
    const action = act.dataset.action;
    if (!action) return;
    // Navigation, theme, dialogs, filters and review export stay in the prototype.
    const native = new Set(["theme", "toggle-appearance", "command", "settings-search", "collapse-sidebar", "open-session", "close-session", "keymap", "multi", "presentation", "view-review", "tray-preview", "export-coverage", "coverage-gaps", "clear-file-filter", "export-review", "plan-implementation", "clear-desktop-app", "shortcut-validate"]);
    if (action === "open-session" && !isMirrorActive(activeSerial())) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const dialog = document.getElementById("session-dialog") as HTMLDialogElement | null;
      if (dialog?.open) dialog.close();
      runtime?.nav("home");
      runtime?.toast("当前没有活动镜像；请先在设备详情中启动镜像。", "info");
      return;
    }
    if (native.has(action)) return;
    if (action === "select-device") {
      event.preventDefault(); event.stopImmediatePropagation();
      const next = act.dataset.serial || "";
      if (devices.some((d) => d.serial === next)) {
        rememberSerial(next);
        updateDeviceChrome(lastCheck);
        runtime?.render();
      } else runtime?.toast("该设备已不在当前 ADB 列表中，请重新检查连接。", "warn");
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (action === "screenshot") { void screenshot(); return; }
    if (action === "wake") { void wakeDevice(); return; }
    if (action === "toggle-record") { void toggleRecord(); return; }
    if (action === "toggle-mirror") { void toggleMirror(); return; }
    if (action === "mirror-device") {
      const next = act.dataset.serial || "";
      if (next && devices.some((device) => device.serial === next)) rememberSerial(next);
      void toggleMirror();
      return;
    }
    if (action === "refresh-devices" || action === "discover") { void refreshDevices(true); return; }
    if (action === "refresh-apps") { void refreshApps(); return; }
    if (action === "app-details") { void readAppDetails(act.dataset.pkg || ""); return; }
    if (action === "probe-video-encoders") {
      const target = activeSerial();
      if (target) void probeVideoEncoders(target, true);
      return;
    }
    if (action === "device-key") { void sendDeviceKey(act as unknown as HTMLButtonElement); return; }
    if (action === "focus-window") { void focusMirrorWindow(); return; }
    if (action === "refresh-info" || action === "analyze-storage") {
      if (activeSerial()) {
        void refreshDeviceSnapshot(activeSerial());
        void refreshDeviceSupport(activeSerial());
      } else runtime?.toast("请先连接已授权设备。", "warn");
      return;
    }
    if (action === "keymap" || action === "keymap-demo") {
      runtime?.toast("按键映射当前不可用；已有方案与数据仍保留在本机。");
      return;
    }
    if (action === "begin-adb-qr") { void beginAdbQrPairing(); return; }
    if (action === "stop-adb-qr") { void endAdbQrPairing(); return; }
    if (action === "wireless-pair") { void pairWireless(); return; }
    if (action === "wireless-connect") { void connectWirelessEndpoint(inputValue("wireless-connect-endpoint")); return; }
    if (action === "reconnect") { void connectWirelessEndpoint(act.dataset.endpoint || inputValue("wireless-connect-endpoint")); return; }
    if (action === "forget-wireless") { forgetWireless(act.dataset.endpoint || ""); return; }
    if (action === "refresh-wireless") { void refreshWirelessDevices(); return; }
    if (action === "begin-companion-pair") { void beginCompanionPairing(); return; }
    if (action === "stop-companion-pair") { void stopCompanionPairing(); return; }
    if (action === "refresh-paired") { void refreshPairedCompanions(); return; }
    if (action === "unpair-companion") { unpairCompanion(act.dataset.id || ""); return; }
    if (action === "start-resident") { void startResidentChannel(); return; }
    if (action === "stop-resident") { void stopResidentChannel(); return; }
    if (action === "copy-pair-code") {
      const payload = companionQr?.payload ?? adbQr?.offer.payload ?? "";
      if (payload) void copyText(payload).then(() => runtime?.toast("配对信息已复制。")).catch((error) => runtime?.toast(message(error, "复制失败。"), "danger"));
      return;
    }
    if (action === "usb-alt") { showWiredSwitchGuide(); return; }
    if (action === "connection-guide" || action === "guide" || action === "open-developer") { showConnectionGuide(); return; }
    if (action === "connection-diagnostic") { void previewDiagnostics(); return; }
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
    if (action === "choose-files" || action === "upload-file" || action === "clipboard") { void chooseLocalFiles(false, false); return; }
    if (action === "install-apk" || action === "pick-apks") { void pickApks(); return; }
    if (action === "fetch-file" || action === "retry-file") { void fetchDeviceFile(act.dataset.file || act.dataset.fileName || ""); return; }
    if (action === "retry-send") { void sendLocalFile(act.dataset.localPath || ""); return; }
    if (action === "open-folder" || action === "reveal-capture") {
      const path = act.dataset.path || transfers.find((item) => item.status === "done" && item.path)?.path;
      void revealTransfer(path);
      return;
    }
    if (action === "send-clipboard") { void sendCompanionClipboard(); return; }
    if (action === "read-clipboard") { showClipboardReadNotice(); return; }
    if (action === "phone-search") { openPhoneSearch(); return; }
    if (action === "rename-device" || action === "favorite-device") { openDeviceManager(action === "rename-device"); return; }
    if (action === "launch-app") { void launchDeviceApp(act.dataset.pkg || act.dataset.package || ""); return; }
    if (action === "export-app") { void exportDeviceApp(act.dataset.pkg || act.dataset.package || ""); return; }
    if (action === "uninstall-app") { uninstallDeviceApp(act.dataset.pkg || act.dataset.package || ""); return; }
    if (action === "install-all-apks") { void installApkQueue("all"); return; }
    if (action === "retry-failed-apks") { void installApkQueue("failed"); return; }
    if (action === "stop-apk-queue") { apkCancelRequested = true; runtime?.toast("将在当前安装结束后停止后续项目。", "warn"); return; }
    if (action === "clear-apk-queue") {
      if (apkBusy) { runtime?.toast("安装队列执行中，不能清空。", "warn"); return; }
      apkQueue = []; appNotice = "队列已清空；本机 APK 文件未删除。"; publishWorkspace(); return;
    }
    if (action === "remove-apk") {
      if (apkBusy) return;
      const index = apkIndex(act.dataset);
      if (index >= 0) apkQueue.splice(index, 1);
      publishWorkspace(); return;
    }
    if (action === "preview-diagnostic" || action === "copy-diagnostic" || action === "diagnostic-runtime") { void previewDiagnostics(); return; }
    if (action === "export-diagnostic") { void exportDiagnostics(); return; }
    if (action === "check-update") { void checkForAuroraUpdate(); return; }
    if (action === "open-notices") { openNotices(); return; }
    if (action === "open-url") {
      const aliases: Record<string, string> = {
        website: "https://g-star1024.github.io/MirrorDock/",
        github: "https://github.com/g-star1024/MirrorDock",
      };
      const raw = act.dataset.url || "";
      const url = aliases[raw] || raw;
      if (/^https:\/\//i.test(url)) void openUrl(url).catch((error) => runtime?.toast(message(error, "无法打开链接。"), "warn"));
      else openNotices();
      return;
    }
    if (action === "activate" || action === "activate-license") { showActivation(); return; }
    if (action === "deactivate" || action === "deactivate-license") {
      runtime?.openConfirm("撤销本机授权？", "只会清除这台电脑上的授权状态，不会卸载应用或删除手机数据；之后可以重新激活同一许可证。", "撤销授权", () => { void deactivateLicense(); }, true);
      return;
    }
    if (action === "toggle-hide-dock") { void updateAppSettings({ hide_dock_icon: !appSettings?.hide_dock_icon }); return; }
    if (action === "toggle-auto-reconnect") { void updateAppSettings({ auto_reconnect: !appSettings?.auto_reconnect }); return; }
    if (action === "toggle-autostart") { void toggleAutostart(); return; }
    if (action === "choose-recording-dir") { void chooseRecordingDirectory(); return; }
    if (action === "reset-recording-dir") { void updateAppSettings({ recording_dir: null }); return; }
    if (action === "apply-session-options" || action === "save-desktop-pref") { void applyCurrentSessionOptions(); return; }
    if (action === "reset-session-options") {
      persistSessionOptions({ ...defaultOptions });
      runtime?.toast("镜像选项已恢复默认；设备级桌面模式配置保持不变。", "ok");
      return;
    }
    if (action === "reset-shortcuts") {
      if (persistGlobalShortcuts({ ...defaultGlobalShortcuts })) runtime?.render();
      return;
    }
    if (action === "revoke-debug") {
      const target = requireDevice();
      if (target) runtime?.openConfirm(`撤销 ${target.label || target.serial} 的本机 USB 调试授权？`, "这会清除该设备在当前电脑上的 ADB 授权记录，不会撤销手机端其他权限。下次连接需要在手机上重新允许调试。", "撤销本机授权", () => { void revokeLocalDebugAccess(); }, true);
      return;
    }
    if (action === "accessibility-guide") { showPrivacyPermissionGuide(); return; }
    if (action === "clear-help-search") {
      event.preventDefault();
      event.stopImmediatePropagation();
      const input = document.querySelector<HTMLInputElement>("#help-search");
      if (input) input.value = "";
      filterHelp("");
      input?.focus();
      return;
    }
    if (action === "notification-settings" || action === "grant-notifications" || action === "read-all-notifications" || action === "keyboard-settings") { showNotificationGuide(); return; }
    if (action === "open-phone") { void launchNotificationApp(act.dataset.pkg || ""); return; }
    if (action === "refresh-files") { void refreshDeviceFiles(true); return; }
    if (action === "delete-file") { requestDeleteDeviceFile(act.dataset.file || ""); return; }
    if (action === "pair") { showConnectionGuide(); return; }
    if (["fetch-selected-gallery", "fetch-all-gallery", "gallery-load-more", "toggle-gallery-select", "refresh-gallery", "fetch-selected", "preview-media", "media-filter"].includes(action)) { showFeatureStatus("gallery"); return; }
    if (["download-entry", "rename-entry", "delete-entry", "new-folder", "path-root"].includes(action)) { showFeatureStatus("fileman"); return; }
    if (["add-slide", "present-slide", "overlay"].includes(action)) { showFeatureStatus("present"); return; }
    if (action === "schedule-demo") { showFeatureStatus("schedule"); return; }
    if (action === "replay-demo") { showFeatureStatus("replay"); return; }
    if (["start-desktop", "restore-desktop", "check-desktop-app", "fetch-desktop-apps", "start-desktop-record"].includes(action)) { showFeatureStatus("desktop"); return; }
    if (["reveal-recording", "remove-recording", "convert-gif", "gif", "toggle-mic", "undo-capture"].includes(action)) { showFeatureStatus(action === "undo-capture" ? "shot" : "record"); return; }
    if (action === "arrange") { void arrangeMirrorWindows(); return; }
    if (action === "stop-all") {
      runtime?.openConfirm("结束全部镜像会话？", "将逐个停止当前后端报告的镜像会话；文件传输和录制已生成的文件不会删除。", "结束全部", () => { void stopAllMirrorSessions(); }, true);
      return;
    }
    if (action === "feature-status") { showFeatureStatus(act.dataset.feature || ""); return; }
    if (action === "reveal-output") { void revealOutput(act.dataset.output === "shot" ? "shot" : "record"); return; }
    if (action === "open-log-dir" || action === "open-log-file") { void revealLogDirectory(action === "open-log-file"); return; }
    if (action === "refresh-log-dir") { void loadLogDir(); return; }
    if (action === "load-more-apps") {
      const current = Number(runtime?.state.appLimit ?? 30);
      if (runtime) runtime.state.appLimit = current + 50;
      runtime?.render();
      return;
    }
    runtime?.toast("该操作已留在 Aurora，但尚未接入可执行的真实流程。", "warn");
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
    if (nav?.dataset.nav === "apps" && currentDevice()?.state === "ready") {
      window.setTimeout(() => { void refreshApps(false); }, 0);
    }
  }, true);

  document.addEventListener("change", (event) => {
    if (!live) return;
    const control = event.target as HTMLInputElement;
    if (control.id === "scenario") {
      event.stopImmediatePropagation();
      control.value = String(runtime?.state.scenario ?? "no-device");
      void refreshDevices(true);
      return;
    }
    if (control.matches("[data-device-target]")) {
      event.stopImmediatePropagation();
      const next = control.value;
      if (devices.some((device) => device.serial === next)) {
        rememberSerial(next);
        updateDeviceChrome(lastCheck);
        runtime?.render();
        void refreshDeviceSnapshot(next);
      } else {
        runtime?.toast("该设备已不在当前 ADB 列表中，请重新检查连接。", "warn");
        runtime?.render();
      }
      return;
    }
    if (control.matches("[data-app-sort]")) {
      event.stopImmediatePropagation();
      runtime?.state && (runtime.state.appSort = control.value);
      runtime?.render();
      return;
    }
    const optionSelect = control.closest<HTMLSelectElement>("[data-option-select]");
    if (optionSelect?.dataset.optionSelect) {
      event.stopImmediatePropagation();
      const key = optionSelect.dataset.optionSelect as keyof SessionOptions;
      changeSessionOption(key, key === "camera_source" ? optionSelect.value === "true" : optionSelect.value);
      return;
    }
    if (control.matches("[data-slider]")) {
      event.stopImmediatePropagation();
      void setDeviceControl(control.dataset.slider || "", control);
      return;
    }
    if (control.matches("[data-shortcut]")) {
      event.stopImmediatePropagation();
      const action = control.dataset.shortcut as keyof GlobalShortcutSettings;
      const combo = control.value.trim();
      const validation = document.querySelector<HTMLElement>("#shortcut-validation");
      if (!isValidShortcut(combo)) {
        if (validation) { validation.className = "alert danger"; validation.textContent = "组合无效：至少需要一个修饰键和一个普通键，例如 CommandOrControl+Alt+S。"; }
        runtime?.toast("快捷键格式无效，未保存。", "warn");
        return;
      }
      const next = { ...globalShortcuts, [action]: combo };
      if (persistGlobalShortcuts(next)) {
        if (validation) { validation.className = "alert info"; validation.textContent = "快捷键已保存；活动会话会重新注册，新组合立即生效。"; }
        runtime?.toast("全局快捷键已保存。", "ok");
      }
    }
  }, true);

  document.addEventListener("input", (event) => {
    if (!live) return;
    const input = event.target as HTMLInputElement;
    if (input.id === "help-search") filterHelp(input.value);
    if (input.matches("[data-shortcut]")) {
      const validation = document.querySelector<HTMLElement>("#shortcut-validation");
      if (validation) {
        validation.className = `alert ${isValidShortcut(input.value) ? "info" : "warning"}`;
        validation.textContent = isValidShortcut(input.value) ? "格式有效；失焦或按 Enter 保存。" : "组合需至少包含一个修饰键和一个普通键。";
      }
    }
  }, true);

  document.addEventListener("keydown", (event) => {
    if (!live) return;
    const input = event.target as HTMLInputElement;
    if (event.key === "Enter" && input.matches("[data-shortcut]")) {
      event.preventDefault();
      input.blur();
    }
  }, true);

  document.addEventListener("submit", (event) => {
    if (!live) return;
    const form = event.target as HTMLFormElement;
    if (form.id !== "phone-search-inline-form") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const input = form.querySelector<HTMLInputElement>("#phone-search-inline-query");
    const results = form.querySelector<HTMLElement>("#phone-search-inline-results");
    const device = requireDevice();
    if (device) searchPhoneFiles(device, input?.value.trim() ?? "", results);
  }, true);

  document.addEventListener("drop", (event) => {
    if (!live) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const files = event.dataTransfer?.files.length ?? 0;
    if (files) runtime?.toast("请将文件直接拖入 MirrorDock 窗口；若未识别，请使用“选择文件发送”。", "warn");
  }, true);
}

async function registerNativeFileDrop() {
  try {
    await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type !== "drop") return;
      const paths = event.payload.paths ?? [];
      const apks = paths.filter((path) => /\.apk$/i.test(path));
      if (apks.length) enqueueApks(apks);
      void (async () => {
        for (const path of paths.filter((item) => !/\.apk$/i.test(item))) await sendLocalFile(path);
      })();
    });
  } catch {
    // The file picker remains available when the platform webview has no drag event.
  }
}

function installLocaleBridge() {
  let locale = readLocale();
  window.__AURORA_LOCALE__ = locale;
  writeLocale(locale);
  applyLocale(document.body, locale);

  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      applyLocale(document.body, locale);
    });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-label", "title", "placeholder", "alt"],
  });

  document.addEventListener("change", (event) => {
    const select = (event.target as HTMLElement | null)?.closest<HTMLSelectElement>("[data-locale-select]");
    if (!select) return;
    const next: Locale = select.value === "en" ? "en" : "zh";
    if (next === locale) return;
    locale = next;
    window.__AURORA_LOCALE__ = next;
    writeLocale(next);
    applyLocale(document.body, next);
    schedule();
  });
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
  installAdvancedFeatures({
    requireSerial: () => requireDevice()?.serial ?? null,
    devices: () => devices,
    toast: (text, tone = "info") => runtime?.toast(text, tone === "success" ? "ok" : tone),
    confirm: (title, text, ok, onConfirm, danger) => runtime?.openConfirm(title, text, ok, onConfirm, danger),
    dialog: (title, body) => { toolDialog(title, body); },
    closeDialog: closeToolDialog,
    refresh: () => runtime?.render(),
    toggleMirror,
    toggleRecording: toggleRecord,
    screenshot,
    isRecording: (targetSerial?: string | null) => {
      if (targetSerial === null) {
        return [...recordingsBySerial.values()].some((item) => item.active === true);
      }
      const target = targetSerial || activeSerial();
      return Boolean(target && recordingsBySerial.get(target)?.active);
    },
    applySessionOptions: async (targetSerial?: string | null) => { await applyCurrentSessionOptions(targetSerial); },
  });
  installActionBridge();
  installLocaleBridge();
  void registerNativeFileDrop();
  restoreNotifications();
  syncNotificationData();
  void refreshPairing();
  void refreshDevices(false);
  void refreshWirelessDevices();
  void refreshPairedCompanions();
  void refreshAppSettingsAndEntitlement();
  void refreshAutostart();
  void loadLogDir();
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
  await refreshRecording();
  runtime.render();
  startDevicePolling();
}

void boot();

function startDevicePolling(): void {
  stopDevicePolling();
  if (designMode) return;
  devicePollTimer = window.setInterval(() => {
    if (document.visibilityState === "hidden") return;
    void refreshDevices(false);
  }, 5000);
}

function stopDevicePolling(): void {
  if (devicePollTimer !== null) {
    window.clearInterval(devicePollTimer);
    devicePollTimer = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") startDevicePolling();
  else stopDevicePolling();
});

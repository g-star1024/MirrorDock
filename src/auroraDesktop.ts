import { invoke } from "@tauri-apps/api/core";
import {
  emptyState,
  errorText,
  escapeHtml,
  notice,
  type AdvancedFeature,
  type AdvancedHost,
} from "./auroraAdvancedShared";
import { readOptions, type DesktopPref } from "./sessionOptions";

type Rerender = (...views: string[]) => void;

type DeviceApp = {
  name: string;
  package: string;
};

type DeviceRow = {
  key: string;
  serial: string | null;
  label: string;
  state: string;
  usable: boolean;
  savedOnly: boolean;
};

type PrefsMap = Record<string, DesktopPref>;

const SESSION_OPTIONS_KEY = "mirrordock.sessionOptions";

const desktopAliases: Record<string, string> = {
  "desktop-target": "desktop-select",
  "fetch-desktop-apps": "desktop-load-apps",
  "save-desktop-pref": "desktop-save",
  "clear-desktop-app": "desktop-clear-app",
  "toggle-desktop-session": "desktop-toggle-session-legacy",
  "restore-desktop": "desktop-restore",
};

const ownedActions = [
  "desktop-select",
  "desktop-reload-prefs",
  "desktop-toggle-mode",
  "desktop-toggle-session-legacy",
  "desktop-save",
  "desktop-clear-app",
  "desktop-delete-pref",
  "desktop-load-apps",
  "desktop-pick-app",
  "desktop-restore",
  "desktop-mirror",
  "desktop-record",
  "global-desktop-toggle",
  "global-desktop-save",
  "global-desktop-clear-app",
  ...Object.keys(desktopAliases),
];

function packageError(value: string): string | null {
  const packageName = value.trim();
  if (!packageName) return null;
  if (packageName.length > 120) return "应用包名不能超过 120 个字符。";
  if (!/^[A-Za-z0-9._]+$/.test(packageName)) return "应用包名只能包含字母、数字、点和下划线。";
  return null;
}

function normalizedApp(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed || null;
}

export function createDesktopFeature(host: AdvancedHost, rerender: Rerender): AdvancedFeature {
  let selectedKey: string | null = null;
  let prefs: PrefsMap | null = null;
  let prefsLoading = false;
  let prefsAttempted = false;
  let prefsError: string | null = null;
  let actionBusy: string | null = null;
  let desktopNotice: string | null = null;
  let desktopError: string | null = null;
  const drafts: Record<string, DesktopPref> = {};

  let apps: DeviceApp[] = [];
  let appsForSerial: string | null = null;
  let appsLoading = false;
  let appsError: string | null = null;
  let appsRequest = 0;

  let globalDraft: DesktopPref | null = null;

  function deviceRows(): DeviceRow[] {
    const byKey = new Map<string, DeviceRow>();
    for (const device of host.devices()) {
      const serial = device.serial.trim();
      if (!serial) continue;
      const key = device.physical_serial?.trim() || serial;
      const state = device.state?.trim() || "device";
      const usable = state === "ready" || state === "device" || state === "online";
      const previous = byKey.get(key);
      if (!previous || (!previous.usable && usable)) {
        byKey.set(key, {
          key,
          serial,
          label: device.label?.trim() || serial,
          state,
          usable,
          savedOnly: false,
        });
      }
    }
    for (const key of Object.keys(prefs ?? {})) {
      if (!key || byKey.has(key)) continue;
      byKey.set(key, {
        key,
        serial: null,
        label: `已保存设备：${key}`,
        state: "当前未连接",
        usable: false,
        savedOnly: true,
      });
    }
    return Array.from(byKey.values());
  }

  function selectedRow(rows: DeviceRow[] = deviceRows()): DeviceRow | null {
    return rows.find((row) => row.key === selectedKey) ?? rows[0] ?? null;
  }

  function rowFromElement(element: HTMLElement): DeviceRow | null {
    const rows = deviceRows();
    const holder = element.closest<HTMLElement>("[data-device-key],[data-serial]");
    const requested = element.dataset.deviceKey ?? element.dataset.serial ?? holder?.dataset.deviceKey ?? holder?.dataset.serial
      ?? (element instanceof HTMLSelectElement ? element.value : "");
    if (requested) {
      const found = rows.find((row) => row.key === requested || row.serial === requested);
      if (found) return found;
    }
    return selectedRow(rows);
  }

  function draftFor(row: DeviceRow): DesktopPref {
    const existing = drafts[row.key];
    if (existing) return existing;
    const saved = prefs?.[row.key];
    if (saved) {
      drafts[row.key] = {
        desktop_mode: saved.desktop_mode === true,
        desktop_app: typeof saved.desktop_app === "string" ? saved.desktop_app : null,
      };
    } else {
      const options = readOptions();
      drafts[row.key] = {
        desktop_mode: options.desktop_mode,
        desktop_app: options.desktop_app,
      };
    }
    return drafts[row.key]!;
  }

  function captureDraft(row: DeviceRow): DesktopPref {
    const draft = draftFor(row);
    const input = document.getElementById("aa-desktop-app");
    if (input instanceof HTMLInputElement) draft.desktop_app = input.value;
    return draft;
  }

  function ensureGlobalDraft(): DesktopPref {
    if (!globalDraft) {
      const options = readOptions();
      globalDraft = { desktop_mode: options.desktop_mode, desktop_app: options.desktop_app };
    }
    return globalDraft;
  }

  function captureGlobalDraft(): DesktopPref {
    const draft = ensureGlobalDraft();
    const input = document.getElementById("aa-global-desktop-app");
    if (input instanceof HTMLInputElement) draft.desktop_app = input.value;
    return draft;
  }

  async function loadPrefs(resetDrafts = false): Promise<void> {
    if (prefsLoading) return;
    prefsLoading = true;
    prefsAttempted = true;
    prefsError = null;
    if (resetDrafts) {
      for (const key of Object.keys(drafts)) delete drafts[key];
    }
    rerender("desktop");
    try {
      const value = await invoke<PrefsMap>("get_desktop_prefs");
      prefs = value && typeof value === "object" ? value : {};
      if (resetDrafts) {
        for (const key of Object.keys(drafts)) delete drafts[key];
      }
    } catch (error) {
      prefs = null;
      prefsError = `读取设备桌面偏好失败：${errorText(error, "未知错误")}。为避免覆盖已有配置，本次不会允许整体保存。`;
    } finally {
      prefsLoading = false;
      rerender("desktop");
    }
  }

  async function saveDevice(row: DeviceRow, appOverride?: string | null): Promise<void> {
    if (!prefs || actionBusy) return;
    const draft = appOverride === undefined ? captureDraft(row) : draftFor(row);
    const candidate = appOverride === undefined ? draft.desktop_app : appOverride;
    const invalid = packageError(candidate ?? "");
    if (invalid) {
      desktopError = invalid;
      desktopNotice = null;
      rerender("desktop");
      return;
    }
    const nextPref: DesktopPref = {
      desktop_mode: draft.desktop_mode,
      desktop_app: normalizedApp(candidate ?? null),
    };
    const nextPrefs = { ...prefs, [row.key]: nextPref };
    actionBusy = "save";
    desktopError = null;
    desktopNotice = `正在整体保存 ${row.key} 的桌面偏好…`;
    rerender("desktop");
    try {
      await invoke("set_desktop_prefs", { prefs: nextPrefs });
      prefs = nextPrefs;
      drafts[row.key] = nextPref;
      desktopNotice = `已保存「${row.label}」的设备桌面偏好。`;
      if (!row.usable || !row.serial) {
        desktopNotice += "设备当前不可用于会话；重新连接并启动镜像后生效。";
        return;
      }
      desktopNotice += "正在请求应用到当前会话；若运行中的镜像没有重建，请手动重启镜像会话。";
      try {
        await host.applySessionOptions(row.serial);
        desktopNotice += " 宿主已处理会话选项应用请求。";
      } catch (error) {
        desktopError = `偏好已保存，但应用到当前会话失败：${errorText(error, "请重启镜像会话")}`;
      }
    } catch (error) {
      desktopError = `保存设备桌面偏好失败：${errorText(error, "未知错误")}；未应用新配置。`;
      desktopNotice = null;
    } finally {
      actionBusy = null;
      rerender("desktop");
    }
  }

  function deletePref(row: DeviceRow): void {
    if (!prefs) return;
    const hadPref = Object.prototype.hasOwnProperty.call(prefs, row.key);
    if (!hadPref) {
      desktopNotice = "该设备还没有已保存的覆盖偏好；当前显示的是全局默认。";
      rerender("desktop");
      return;
    }
    host.confirm("删除设备桌面偏好", `确定删除 ${row.key} 的独立桌面设置？之后该设备会回退到全局默认。`, "删除偏好", () => {
      void deletePrefConfirmed(row);
    }, true);
  }

  async function deletePrefConfirmed(row: DeviceRow): Promise<void> {
    if (!prefs || actionBusy) return;
    const nextPrefs = { ...prefs };
    delete nextPrefs[row.key];
    actionBusy = "delete";
    desktopError = null;
    desktopNotice = "正在删除设备偏好…";
    rerender("desktop");
    try {
      await invoke("set_desktop_prefs", { prefs: nextPrefs });
      prefs = nextPrefs;
      delete drafts[row.key];
      desktopNotice = "设备偏好已删除，后续会话将使用全局默认。";
      if (row.usable && row.serial) {
        try {
          await host.applySessionOptions(row.serial);
          desktopNotice += " 宿主已处理当前会话选项应用请求；必要时请重启镜像。";
        } catch (error) {
          desktopError = `偏好已删除，但应用当前会话失败：${errorText(error, "请重启镜像会话")}`;
        }
      }
    } catch (error) {
      desktopError = `删除设备偏好失败：${errorText(error, "未知错误")}`;
      desktopNotice = null;
    } finally {
      actionBusy = null;
      rerender("desktop");
    }
  }

  async function loadApps(row: DeviceRow): Promise<void> {
    if (!row.usable || !row.serial || appsLoading) {
      if (!row.usable) {
        appsError = "该设备当前不可用，无法读取真实应用列表。";
        rerender("desktop");
      }
      return;
    }
    const serial = row.serial;
    const request = ++appsRequest;
    appsLoading = true;
    appsError = null;
    appsForSerial = null;
    rerender("desktop");
    try {
      const result = await invoke<DeviceApp[]>("list_device_apps", { serial });
      if (request !== appsRequest) return;
      apps = Array.isArray(result) ? result : [];
      appsForSerial = serial;
    } catch (error) {
      if (request !== appsRequest) return;
      apps = [];
      appsForSerial = null;
      appsError = `读取应用列表失败：${errorText(error, "未知错误")}`;
    } finally {
      if (request === appsRequest) appsLoading = false;
      rerender("desktop");
    }
  }

  async function restoreDisplay(row: DeviceRow): Promise<void> {
    if (!row.usable || !row.serial || actionBusy) {
      desktopError = "请选择一台已连接且已授权的设备后再恢复桌面显示。";
      rerender("desktop");
      return;
    }
    const draft = captureDraft(row);
    const packageName = normalizedApp(draft.desktop_app);
    const invalid = packageError(packageName ?? "");
    if (invalid) {
      desktopError = invalid;
      rerender("desktop");
      return;
    }
    actionBusy = "restore";
    desktopError = null;
    desktopNotice = `正在向 ${row.serial} 发送真实桌面恢复命令…`;
    rerender("desktop");
    try {
      const result = await invoke<string>("restore_desktop_display", { serial: row.serial, package: packageName });
      desktopNotice = result || "恢复命令已成功返回，但后端没有提供说明。";
    } catch (error) {
      desktopError = `恢复桌面显示失败：${errorText(error, "未知错误")}`;
      desktopNotice = null;
    } finally {
      actionBusy = null;
      rerender("desktop");
    }
  }

  function saveGlobal(clearApp = false): void {
    const draft = captureGlobalDraft();
    const candidate = clearApp ? null : draft.desktop_app;
    const invalid = packageError(candidate ?? "");
    if (invalid) {
      desktopError = invalid;
      desktopNotice = null;
      rerender("desktop");
      return;
    }
    try {
      const options = readOptions();
      const desktopMode = draft.desktop_mode;
      const next = {
        ...options,
        desktop_mode: desktopMode,
        desktop_app: normalizedApp(candidate ?? null),
        camera_source: desktopMode ? false : options.camera_source,
      };
      window.localStorage.setItem(SESSION_OPTIONS_KEY, JSON.stringify(next));
      const verified = readOptions();
      if (verified.desktop_mode !== next.desktop_mode || verified.desktop_app !== next.desktop_app) {
        throw new Error("写入后读取到的桌面选项不一致，请检查浏览器存储设置。");
      }
      globalDraft = { desktop_mode: next.desktop_mode, desktop_app: next.desktop_app };
      desktopError = null;
      desktopNotice = "已保存为全局桌面默认，写入 mirrordock.sessionOptions；没有设备级覆盖的会话会使用它。";
    } catch (error) {
      desktopError = `保存全局默认失败：${errorText(error, "localStorage 不可用")}`;
      desktopNotice = null;
    }
    rerender("desktop");
  }

  async function toggleHostSession(kind: "mirror" | "record"): Promise<void> {
    if (actionBusy) return;
    actionBusy = kind;
    desktopError = null;
    rerender("desktop");
    try {
      if (kind === "mirror") await host.toggleMirror();
      else await host.toggleRecording();
    } catch (error) {
      desktopError = `${kind === "mirror" ? "切换镜像" : "切换录制"}失败：${errorText(error, "请查看主界面状态")}`;
    } finally {
      actionBusy = null;
      rerender("desktop");
    }
  }

  function renderDevice(row: DeviceRow): string {
    const draft = draftFor(row);
    const saved = prefs?.[row.key];
    const invalid = packageError(draft.desktop_app ?? "");
    const appRows = appsForSerial === row.serial ? apps.map((app) => `<tr>
      <td class="cell-title">${escapeHtml(app.name || app.package)}<span class="cell-sub" style="display:block;word-break:break-all">${escapeHtml(app.package)}</span></td>
      <td><button class="btn sm secondary" data-aa="desktop-pick-app" data-package="${escapeHtml(app.package)}" ${actionBusy ? "disabled" : ""}>使用此包名</button></td>
    </tr>`).join("") : "";
    return `<div class="stack">
      <div class="row-actions" style="flex-wrap:wrap">
        <span class="badge ${row.usable ? "ok" : "neutral"}">${escapeHtml(row.state)}</span>
        <span class="cell-sub">稳定键：${escapeHtml(row.key)}${row.serial && row.serial !== row.key ? ` · 当前 serial：${escapeHtml(row.serial)}` : ""}</span>
        ${saved ? `<span class="badge">设备级覆盖</span>` : `<span class="badge neutral">尚未保存覆盖，表单初始为全局默认</span>`}
      </div>
      <div class="form-grid">
        <label class="field"><span>桌面模式</span><button type="button" class="btn ${draft.desktop_mode ? "primary" : "secondary"}" data-aa="desktop-toggle-mode" ${actionBusy ? "disabled" : ""}>${draft.desktop_mode ? "已开启（点击关闭）" : "已关闭（点击开启）"}</button><small class="field-hint">保存设备偏好并应用后生效；开启桌面模式时会禁用相机源。</small></label>
        <label class="field"><span>desktop_app 包名</span><input class="input" id="aa-desktop-app" value="${escapeHtml(draft.desktop_app ?? "")}" placeholder="留空使用桌面模式默认应用" ${actionBusy ? "disabled" : ""} /><small class="field-hint">可手动填写真实包名，也可从下方设备应用清单选择。${invalid ? `<span class="field-error">${escapeHtml(invalid)}</span>` : ""}</small></label>
      </div>
      <div class="row-actions" style="flex-wrap:wrap">
        <button class="btn primary" data-aa="desktop-save" data-device-key="${escapeHtml(row.key)}" ${actionBusy || !prefs ? "disabled" : ""}>${actionBusy === "save" ? "保存中…" : "保存并应用"}</button>
        <button class="btn secondary" data-aa="desktop-clear-app" data-device-key="${escapeHtml(row.key)}" ${actionBusy || !prefs ? "disabled" : ""}>清空应用并保存</button>
        <button class="btn danger" data-aa="desktop-delete-pref" data-device-key="${escapeHtml(row.key)}" ${actionBusy || !prefs || !saved ? "disabled" : ""}>删除设备偏好</button>
        <span style="flex:1"></span>
        <button class="btn secondary" data-aa="desktop-restore" data-device-key="${escapeHtml(row.key)}" ${actionBusy || !row.usable ? "disabled" : ""}>${actionBusy === "restore" ? "恢复中…" : "恢复桌面显示"}</button>
      </div>
      <div class="card" style="box-shadow:none;background:var(--bg-subtle)">
        <div class="card-head"><div><h3>设备真实应用</h3><span class="cell-sub">list_device_apps · 第三方应用</span></div><button class="btn sm secondary" data-aa="desktop-load-apps" data-device-key="${escapeHtml(row.key)}" ${appsLoading || !row.usable ? "disabled" : ""}>${appsLoading ? "读取中…" : appsForSerial === row.serial ? "重新读取" : "读取应用清单"}</button></div>
        <div class="card-body">
          ${appsError ? `<p class="field-error">${escapeHtml(appsError)}</p>` : ""}
          ${appsLoading ? `<p class="small muted">正在通过 ADB 读取已安装应用…</p>` : ""}
          ${appsForSerial === row.serial && !appsLoading ? (apps.length ? `<div class="table-wrap" style="max-height:320px;overflow:auto"><table><thead><tr><th>应用 / 包名</th><th>操作</th></tr></thead><tbody>${appRows}</tbody></table></div>` : emptyState("没有返回第三方应用", "后端成功返回空清单；没有填充任何示例应用。")) : ""}
          ${appsForSerial !== row.serial && !appsLoading && !appsError ? `<p class="small muted">读取后可选择真实包名；选择只填入表单，仍需点击“保存并应用”。</p>` : ""}
        </div>
      </div>
    </div>`;
  }

  function renderGlobalDefaults(): string {
    const draft = ensureGlobalDraft();
    return `<section class="card">
      <div class="card-head"><div><h2>全局桌面默认</h2><span class="cell-sub">当前未发现在线设备；这里编辑的是 localStorage 全局选项，不是设备级偏好</span></div></div>
      <div class="card-body stack">
        <div class="alert info"><span>没有设备级覆盖的会话会使用这些值。设备重新连接后，可针对 physical_serial || serial 保存独立 desktop_mode / desktop_app。</span></div>
        <div class="form-grid">
          <label class="field"><span>全局桌面模式</span><button type="button" class="btn ${draft.desktop_mode ? "primary" : "secondary"}" data-aa="global-desktop-toggle">${draft.desktop_mode ? "已开启（点击关闭）" : "已关闭（点击开启）"}</button></label>
          <label class="field"><span>全局 desktop_app</span><input class="input" id="aa-global-desktop-app" value="${escapeHtml(draft.desktop_app ?? "")}" placeholder="留空使用默认桌面应用" /><small class="field-hint">保存到 mirrordock.sessionOptions；不会伪装成已写入某台离线设备的偏好。</small></label>
        </div>
        <div class="row-actions"><button class="btn primary" data-aa="global-desktop-save">保存全局默认</button><button class="btn secondary" data-aa="global-desktop-clear-app">清空应用并保存</button></div>
      </div>
    </section>`;
  }

  function renderDesktop(): string {
    const rows = deviceRows();
    const row = selectedRow(rows);
    const selectedValue = row?.key ?? "";
    const options = rows.map((item) => `<option value="${escapeHtml(item.key)}" ${item.key === selectedValue ? "selected" : ""}>${escapeHtml(item.label)}${item.savedOnly ? "（离线偏好）" : ""}</option>`).join("");
    const noOnlineDevices = host.devices().length === 0;
    return `<div class="stack">
      <section class="card">
        <div class="card-head"><div><h2>桌面模式与设备偏好</h2><span class="cell-sub">get_desktop_prefs / set_desktop_prefs 整体保存</span></div><div class="row-actions"><button class="btn sm secondary" data-aa="desktop-reload-prefs" ${prefsLoading ? "disabled" : ""}>${prefsLoading ? "读取中…" : "重新读取偏好"}</button></div></div>
        <div class="card-body stack">
          ${notice(desktopNotice, desktopError ?? prefsError)}
          ${prefsLoading && prefs === null ? `<p class="small muted">正在读取真实设备偏好…</p>` : ""}
          ${prefsError ? emptyState("无法读取设备偏好", "读取失败时不会把空对象当成真实配置，也不会执行整体覆盖。", `<button class="btn secondary" data-aa="desktop-reload-prefs">重试读取</button>`) : ""}
          ${prefs ? (rows.length ? `<label class="field"><span>目标设备</span><select class="select" data-aa-change="desktop-select">${options}</select><small class="field-hint">优先使用 physical_serial，缺失时使用 serial；已保存偏好的离线设备也会列出。</small></label>${row ? renderDevice(row) : ""}` : emptyState("没有可编辑的设备", "当前没有在线设备，也没有已保存的设备偏好；可在下方编辑全局默认。")) : ""}
        </div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2>当前 Aurora 会话</h2><span class="cell-sub">镜像与录制使用主界面的真实切换入口，作用于 Aurora 当前设备</span></div></div>
        <div class="card-body row-actions">
          <button class="btn secondary" data-aa="desktop-mirror" ${actionBusy ? "disabled" : ""}>${actionBusy === "mirror" ? "切换中…" : "切换当前设备镜像"}</button>
          <button class="btn ${host.isRecording() ? "danger" : "primary"}" data-aa="desktop-record" ${actionBusy ? "disabled" : ""}>${actionBusy === "record" ? "切换中…" : host.isRecording() ? "停止当前录制" : "开始当前录制"}</button>
          <span class="cell-sub">桌面目标设备与 Aurora 当前设备可能不同；此处不会伪造 serial 参数。</span>
        </div>
      </section>
      ${noOnlineDevices ? renderGlobalDefaults() : ""}
    </div>`;
  }

  const owned = new Set([...ownedActions]);

  return {
    views: ["desktop"],
    render() {
      return renderDesktop();
    },
    mounted(view) {
      if (view === "desktop" && !prefsAttempted) void loadPrefs();
    },
    owns(action) {
      if (owned.has(action)) return true;
      return Boolean(desktopAliases[action] && document.querySelector('[data-advanced-mount="desktop"]'));
    },
    async act(action, element) {
      const canonical = desktopAliases[action] ?? action;
      if (canonical === "desktop-select") {
        const row = rowFromElement(element);
        if (row) {
          selectedKey = row.key;
          desktopError = null;
          desktopNotice = null;
          appsError = null;
          rerender("desktop");
        }
        return;
      }
      if (canonical === "desktop-reload-prefs") {
        await loadPrefs(true);
        return;
      }
      if (canonical === "desktop-toggle-mode" || canonical === "desktop-toggle-session-legacy") {
        const row = rowFromElement(element);
        if (!row) return;
        const draft = captureDraft(row);
        if (canonical === "desktop-toggle-session-legacy" && element instanceof HTMLInputElement && element.type === "checkbox") {
          draft.desktop_mode = element.checked;
        } else {
          draft.desktop_mode = !draft.desktop_mode;
        }
        if (canonical === "desktop-toggle-session-legacy") await saveDevice(row);
        else rerender("desktop");
        return;
      }
      if (canonical === "desktop-save") {
        const row = rowFromElement(element);
        if (row) await saveDevice(row);
        return;
      }
      if (canonical === "desktop-clear-app") {
        const row = rowFromElement(element);
        if (row) await saveDevice(row, null);
        return;
      }
      if (canonical === "desktop-delete-pref") {
        const row = rowFromElement(element);
        if (row) deletePref(row);
        return;
      }
      if (canonical === "desktop-load-apps") {
        const row = rowFromElement(element);
        if (row) await loadApps(row);
        return;
      }
      if (canonical === "desktop-pick-app") {
        const row = selectedRow();
        const packageName = element.dataset.package;
        if (row && packageName) {
          captureDraft(row);
          drafts[row.key] = { ...draftFor(row), desktop_app: packageName };
          desktopError = null;
          rerender("desktop");
        }
        return;
      }
      if (canonical === "desktop-restore") {
        const row = rowFromElement(element);
        if (row) await restoreDisplay(row);
        return;
      }
      if (canonical === "desktop-mirror") {
        await toggleHostSession("mirror");
        return;
      }
      if (canonical === "desktop-record") {
        await toggleHostSession("record");
        return;
      }
      if (canonical === "global-desktop-toggle") {
        const draft = captureGlobalDraft();
        draft.desktop_mode = !draft.desktop_mode;
        rerender("desktop");
        return;
      }
      if (canonical === "global-desktop-save") {
        saveGlobal(false);
        return;
      }
      if (canonical === "global-desktop-clear-app") {
        saveGlobal(true);
      }
    },
  };
}

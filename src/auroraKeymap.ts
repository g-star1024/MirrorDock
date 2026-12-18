import { invoke } from "@tauri-apps/api/core";
import { open as openFilePicker, save as saveFilePicker } from "@tauri-apps/plugin-dialog";
import {
  escapeHtml,
  errorText,
  notice,
  openFormDialog,
  type AdvancedFeature,
  type AdvancedHost,
  type FormField,
} from "./auroraAdvancedShared";
import {
  INJECTABLE_KEYCODES,
  describeAction,
  isValidCoord,
  isValidDuration,
  isValidKeycode,
  keymapsToJson,
  newLocalId,
  normalizePhysicalKey,
  parseImportedKeymaps,
  physicalKeyLabel,
  readKeymaps,
  writeKeymaps,
  type KeymapAction,
  type KeymapBinding,
  type KeymapProfile,
} from "./inputAutomation";

type Rerender = (...views: string[]) => void;

function uniqueProfileId(profiles: KeymapProfile[]): string {
  const used = new Set(profiles.map((profile) => profile.id));
  let id = newLocalId();
  while (used.has(id)) id = newLocalId();
  return id;
}

function enteredPhysicalKey(raw: string): string | null {
  const token = raw.trim();
  if (!token) return null;
  const code = /^[a-z]$/i.test(token)
    ? `Key${token.toUpperCase()}`
    : /^[0-9]$/.test(token)
      ? `Digit${token}`
      : token;
  return normalizePhysicalKey({ code, key: token });
}

export function createKeymapFeature(host: AdvancedHost, rerender: Rerender): AdvancedFeature {
  const stored = readKeymaps();
  let profiles = stored.profiles;
  let selectedId = stored.activeId ?? profiles[0]?.id ?? null;
  let message = "";
  let error = "";
  let testMessage = "";
  let testError = "";
  const testing = new Set<string>();
  let stopCapture: (() => void) | null = null;

  function currentProfile(): KeymapProfile | undefined {
    return profiles.find((profile) => profile.id === selectedId) ?? profiles[0];
  }

  function commit(nextProfiles: KeymapProfile[], nextSelectedId = selectedId): void {
    profiles = nextProfiles;
    selectedId = nextSelectedId && profiles.some((profile) => profile.id === nextSelectedId)
      ? nextSelectedId
      : profiles[0]?.id ?? null;
    writeKeymaps(profiles, selectedId);
  }

  function selectProfile(id: string): void {
    selectedId = id;
    testMessage = "";
    testError = "";
    writeKeymaps(profiles, selectedId);
    rerender("keymap");
  }

  function newProfile(): void {
    openFormDialog(host, "新建按键映射方案", [
      { name: "name", label: "方案名称", required: true, placeholder: "例如：桌面键盘导航" },
    ], "创建方案", (values) => {
      const name = values.name?.trim();
      if (!name) throw new Error("请输入方案名称。");
      const profile: KeymapProfile = { id: uniqueProfileId(profiles), name: name.slice(0, 60), bindings: [] };
      commit([...profiles, profile], profile.id);
      message = `已创建「${profile.name}」。`;
      error = "";
      rerender("keymap");
    });
  }

  function renameProfile(profile: KeymapProfile): void {
    openFormDialog(host, "重命名方案", [
      { name: "name", label: "方案名称", value: profile.name, required: true },
    ], "保存名称", (values) => {
      const name = values.name?.trim();
      if (!name) throw new Error("方案名称不能为空。");
      commit(profiles.map((item) => item.id === profile.id ? { ...item, name: name.slice(0, 60) } : item));
      message = "方案名称已更新。";
      error = "";
      rerender("keymap");
    });
  }

  function deleteProfile(profile: KeymapProfile): void {
    host.confirm(
      "删除按键映射方案",
      `确定删除「${profile.name}」及其 ${profile.bindings.length} 条绑定？此操作只删除本机方案，不影响手机。`,
      "删除方案",
      () => {
        commit(profiles.filter((item) => item.id !== profile.id));
        message = `已删除「${profile.name}」。`;
        error = "";
        rerender("keymap");
      },
      true,
    );
  }

  function bindingDefaults(binding?: KeymapBinding): Record<string, string | number> {
    const action = binding?.action;
    return {
      physicalKey: binding?.physicalKey ?? "",
      kind: action?.kind ?? "key",
      keycode: action?.kind === "key" ? action.keycode : "KEYCODE_BACK",
      x: action?.kind === "tap" ? action.x : 540,
      y: action?.kind === "tap" ? action.y : 1180,
      x1: action?.kind === "swipe" ? action.x1 : 320,
      y1: action?.kind === "swipe" ? action.y1 : 1450,
      x2: action?.kind === "swipe" ? action.x2 : 320,
      y2: action?.kind === "swipe" ? action.y2 : 900,
      duration: action?.kind === "swipe" ? action.duration : 300,
    };
  }

  function editBinding(profile: KeymapProfile, index: number | null): void {
    const existing = index === null ? undefined : profile.bindings[index];
    const values = bindingDefaults(existing);
    const fields: FormField[] = [
      { name: "physicalKey", label: "电脑物理键", value: values.physicalKey, required: true, hint: "点击下方“捕获按键”，或输入 w、1、Space、ArrowUp；每个物理键在同一方案中只能有一条绑定。" },
      {
        name: "kind", label: "注入动作类型", type: "select", value: values.kind,
        options: [{ value: "key", label: "Android 按键" }, { value: "tap", label: "点击" }, { value: "swipe", label: "滑动" }],
      },
      { name: "keycode", label: "Android 按键码", type: "select", value: values.keycode, options: INJECTABLE_KEYCODES.map((item) => ({ value: item.value, label: `${item.label} · ${item.value}` })) },
      { name: "x", label: "点击 X（设备实际像素）", type: "number", value: values.x, min: 0, max: 9999, step: 1 },
      { name: "y", label: "点击 Y（设备实际像素）", type: "number", value: values.y, min: 0, max: 9999, step: 1 },
      { name: "x1", label: "滑动起点 X", type: "number", value: values.x1, min: 0, max: 9999, step: 1 },
      { name: "y1", label: "滑动起点 Y", type: "number", value: values.y1, min: 0, max: 9999, step: 1 },
      { name: "x2", label: "滑动终点 X", type: "number", value: values.x2, min: 0, max: 9999, step: 1 },
      { name: "y2", label: "滑动终点 Y", type: "number", value: values.y2, min: 0, max: 9999, step: 1 },
      { name: "duration", label: "滑动时长（50–60000ms）", type: "number", value: values.duration, min: 50, max: 60000, step: 50 },
    ];
    openFormDialog(host, existing ? "编辑绑定" : "添加绑定", fields, existing ? "保存绑定" : "添加绑定", (form) => {
      const physicalKey = enteredPhysicalKey(form.physicalKey ?? "");
      if (!physicalKey) throw new Error("无法识别这个物理键；支持字母、数字、方向键、Space、Enter、Esc、Tab、Backspace 和部分修饰键。");
      const duplicate = profile.bindings.findIndex((item, itemIndex) => item.physicalKey === physicalKey && itemIndex !== index);
      if (duplicate >= 0) throw new Error(`${physicalKeyLabel(physicalKey)} 已绑定，请编辑原绑定或先删除它。`);
      const numberValue = (name: string) => Number(form[name]);
      const kind = form.kind;
      let action: KeymapAction;
      if (kind === "key") {
        const keycode = form.keycode ?? "";
        if (!isValidKeycode(keycode)) throw new Error("请选择白名单内的 Android 按键码。");
        action = { kind: "key", keycode };
      } else if (kind === "tap") {
        const x = numberValue("x");
        const y = numberValue("y");
        if (!isValidCoord(x) || !isValidCoord(y)) throw new Error("点击坐标必须是 0–9999 的整数，单位是当前设备实际像素。");
        action = { kind: "tap", x, y };
      } else if (kind === "swipe") {
        const x1 = numberValue("x1");
        const y1 = numberValue("y1");
        const x2 = numberValue("x2");
        const y2 = numberValue("y2");
        const duration = numberValue("duration");
        if (![x1, y1, x2, y2].every(isValidCoord)) throw new Error("滑动坐标必须是 0–9999 的整数，单位是当前设备实际像素。");
        if (!isValidDuration(duration)) throw new Error("滑动时长必须是 50–60000ms 的整数。");
        action = { kind: "swipe", x1, y1, x2, y2, duration };
      } else {
        throw new Error("不支持的动作类型。");
      }
      const binding: KeymapBinding = { physicalKey, label: physicalKeyLabel(physicalKey), action };
      const bindings = [...profile.bindings];
      if (index === null) bindings.push(binding);
      else bindings[index] = binding;
      commit(profiles.map((item) => item.id === profile.id ? { ...item, bindings } : item));
      message = `${binding.label} 的绑定已更新。`;
      error = "";
      rerender("keymap");
    });

    const kindSelect = document.getElementById("aa-field-kind") as HTMLSelectElement | null;
    const groups = ["keycode", "x", "y", "x1", "y1", "x2", "y2", "duration"] as const;
    const syncKind = () => {
      const kind = kindSelect?.value ?? "key";
      for (const name of groups) {
        const control = document.getElementById(`aa-field-${name}`);
        const group = control?.closest(".setting-copy") as HTMLElement | null;
        if (group) group.hidden = kind === "key" ? name !== "keycode" : kind === "tap" ? !["x", "y"].includes(name) : ["keycode", "x", "y"].includes(name);
      }
    };
    kindSelect?.addEventListener("change", syncKind);
    syncKind();

    const physicalInput = document.getElementById("aa-field-physicalKey") as HTMLInputElement | null;
    if (physicalInput) {
      const capture = document.createElement("button");
      capture.type = "button";
      capture.className = "btn sm secondary";
      capture.dataset.aa = "km-capture";
      capture.textContent = "捕获按键";
      physicalInput.insertAdjacentElement("afterend", capture);
    }
  }

  function capturePhysicalKey(button: HTMLElement): void {
    stopCapture?.();
    const input = document.getElementById("aa-field-physicalKey") as HTMLInputElement | null;
    if (!input) return;
    const previousText = button.textContent;
    button.textContent = "请按一个可识别按键…";
    let observer: MutationObserver | null = null;
    const cleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      observer?.disconnect();
      observer = null;
      stopCapture = null;
      if (button.isConnected) button.textContent = previousText;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!input.isConnected || !button.isConnected) {
        cleanup();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const physicalKey = normalizePhysicalKey(event);
      if (!physicalKey) {
        button.textContent = "无法识别，请再按一次";
        return;
      }
      input.value = physicalKey;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      cleanup();
      input.focus();
    };
    stopCapture = cleanup;
    window.addEventListener("keydown", onKeyDown, true);
    observer = new MutationObserver(() => {
      if (!input.isConnected || !button.isConnected) cleanup();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function deleteBinding(profile: KeymapProfile, index: number): void {
    const binding = profile.bindings[index];
    if (!binding) return;
    host.confirm("删除绑定", `确定删除 ${binding.label} → ${describeAction(binding.action)}？`, "删除绑定", () => {
      const bindings = profile.bindings.filter((_, itemIndex) => itemIndex !== index);
      commit(profiles.map((item) => item.id === profile.id ? { ...item, bindings } : item));
      message = "绑定已删除。";
      error = "";
      rerender("keymap");
    }, true);
  }

  async function injectAction(serial: string, action: KeymapAction): Promise<void> {
    if (action.kind === "key") {
      await invoke("inject_device_key", { serial, keycode: action.keycode });
    } else if (action.kind === "tap") {
      await invoke("inject_device_tap", { serial, x: action.x, y: action.y });
    } else {
      await invoke("inject_device_swipe", {
        serial, x1: action.x1, y1: action.y1, x2: action.x2, y2: action.y2, durationMs: action.duration,
      });
    }
  }

  async function testBinding(profile: KeymapProfile, index: number): Promise<void> {
    const binding = profile.bindings[index];
    if (!binding) return;
    const serial = host.requireSerial();
    if (!serial) {
      testError = "请先选择并连接一台已授权设备，再测试单次注入。";
      testMessage = "";
      rerender("keymap");
      return;
    }
    const key = `${profile.id}:${index}`;
    if (testing.has(key)) return;
    testing.add(key);
    testError = "";
    testMessage = `正在向 ${serial} 发送一次${binding.action.kind === "key" ? "按键" : binding.action.kind === "tap" ? "点击" : "滑动"}…`;
    rerender("keymap");
    try {
      await injectAction(serial, binding.action);
      testMessage = `系统已接受本次 ADB 注入：${binding.label} → ${describeAction(binding.action)}。请在手机上确认实际响应。`;
    } catch (cause) {
      testError = errorText(cause, "注入没有完成。");
      testMessage = "";
    } finally {
      testing.delete(key);
      rerender("keymap");
    }
  }

  async function importProfiles(): Promise<void> {
    try {
      const selected = await openFilePicker({
        title: "导入按键映射方案",
        multiple: false,
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (typeof selected !== "string" || !selected) return;
      const raw = await invoke<string>("read_import_file", { path: selected });
      const imported = parseImportedKeymaps(JSON.parse(raw) as unknown);
      if (!imported) throw new Error("格式不正确：需要包含 profiles 数组的 MirrorDock 按键映射 JSON。");
      if (imported.profiles.length === 0) throw new Error("文件中没有可导入的有效方案。");
      host.confirm(
        "导入并替换全部键位方案",
        `文件包含 ${imported.profiles.length} 个有效方案。导入会替换当前本机的 ${profiles.length} 个方案；建议先导出备份。确定继续？`,
        "替换并导入",
        () => {
          commit(imported.profiles, imported.activeId ?? imported.profiles[0]?.id ?? null);
          message = `已导入 ${imported.profiles.length} 个方案。`;
          error = "";
          rerender("keymap");
        },
        true,
      );
    } catch (cause) {
      error = errorText(cause, "导入没有完成；当前方案未改变。");
      message = "";
      rerender("keymap");
    }
  }

  async function exportProfiles(profile?: KeymapProfile): Promise<void> {
    const exporting = profile ? [profile] : profiles;
    if (exporting.length === 0) {
      error = "当前没有可导出的方案。";
      rerender("keymap");
      return;
    }
    try {
      const path = await saveFilePicker({
        title: profile ? `导出「${profile.name}」` : "导出全部按键映射方案",
        defaultPath: profile ? `mirrordock-keymap-${profile.id}.json` : "mirrordock-keymaps.json",
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (!path) return;
      const contents = keymapsToJson({
        profiles: exporting,
        activeId: profile ? profile.id : selectedId,
      });
      await invoke("write_export_file", { path, contents });
      message = profile ? `「${profile.name}」已导出。` : "全部按键映射方案已导出。";
      error = "";
    } catch (cause) {
      error = errorText(cause, "导出没有完成。");
      message = "";
    } finally {
      rerender("keymap");
    }
  }

  function bindingIndex(element: HTMLElement): number | null {
    const row = element.closest<HTMLElement>("[data-binding-index]");
    const raw = element.dataset.bindingIndex ?? row?.dataset.bindingIndex;
    if (raw === undefined) return null;
    const index = Number(raw);
    return Number.isInteger(index) && index >= 0 ? index : null;
  }

  const onTestPanelKeyDown = (event: KeyboardEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const panel = target.closest<HTMLElement>("[data-keymap-test-panel]");
    if (!panel || !panel.isConnected) return;
    if (event.isComposing || event.repeat) {
      event.preventDefault();
      return;
    }
    const physicalKey = normalizePhysicalKey(event);
    if (!physicalKey) return;
    const profile = currentProfile();
    const index = profile?.bindings.findIndex((binding) => binding.physicalKey === physicalKey) ?? -1;
    if (!profile || index < 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void testBinding(profile, index);
  };
  window.addEventListener("keydown", onTestPanelKeyDown, true);

  function render(): string {
    const profile = currentProfile();
    const rows = profile?.bindings.map((binding, index) => {
      const key = `${profile.id}:${index}`;
      const busy = testing.has(key);
      return `<tr data-binding-index="${index}">
        <td class="mono">${escapeHtml(binding.label)}<small class="block muted">${escapeHtml(binding.physicalKey)}</small></td>
        <td>${escapeHtml(binding.action.kind)}</td>
        <td>${escapeHtml(describeAction(binding.action))}</td>
        <td><div class="row-actions">
          <button class="btn sm secondary" data-aa="km-test" data-binding-index="${index}" ${busy ? "disabled" : ""}>${busy ? "发送中…" : "测试"}</button>
          <button class="btn sm ghost" data-aa="km-binding-edit" data-binding-index="${index}">编辑</button>
          <button class="btn sm ghost" data-aa="km-binding-delete" data-binding-index="${index}">删除</button>
        </div></td>
      </tr>`;
    }).join("") ?? "";
    const profileOptions = profiles.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === profile?.id ? "selected" : ""}>${escapeHtml(item.name)} · ${item.bindings.length} 键</option>`).join("");
    return `<div class="split">
      <section class="card">
        <div class="card-head"><div><h2>按键映射方案</h2><p>编辑本机方案与真实 ADB 注入动作；这里不是后台键盘映射引擎。</p></div><span class="spacer"></span>
          <button class="btn sm primary" data-aa="km-new">新建方案</button>
          <button class="btn sm secondary" data-aa="km-import">导入</button>
          <button class="btn sm secondary" data-aa="km-export-all" ${profiles.length ? "" : "disabled"}>导出全部</button>
        </div>
        <div class="card-body">
          ${profiles.length ? `<div class="setting-row"><div class="setting-copy"><strong>当前编辑方案</strong><small>切换方案只改变编辑内容，不表示已在后台启用。</small></div>
            <select class="select" style="min-width:240px" aria-label="选择按键映射方案" data-aa-change="km-select">${profileOptions}</select></div>
            <div class="toolbar">
              <button class="btn sm primary" data-aa="km-binding-new">添加绑定</button>
              <button class="btn sm secondary" data-aa="km-rename">重命名</button>
              <button class="btn sm secondary" data-aa="km-export">导出此方案</button>
              <button class="btn sm danger" data-aa="km-delete">删除方案</button>
            </div>
            <div class="table-wrap"><table><caption>${escapeHtml(profile?.name ?? "")} 的绑定</caption><thead><tr><th>电脑按键</th><th>类型</th><th>手机动作 / 实际像素</th><th class="ops-cell">操作</th></tr></thead><tbody>${rows}</tbody></table></div>
            ${profile?.bindings.length ? "" : `<div class="empty"><h3>这个方案还没有绑定</h3><p>添加一个 Android 按键、点击或滑动动作，再用“测试”确认手机响应。</p><button class="btn primary" data-aa="km-binding-new">添加第一个绑定</button></div>`}
            <div class="divider"></div>
            <div class="setting-row" style="align-items:flex-start;flex-wrap:wrap"><div class="setting-copy" style="flex:1 1 280px;min-width:240px"><strong>按键测试面板</strong><small>聚焦此区域后按一个已绑定的键，只发送一次 ADB 注入；长按与重复 keydown 不会连续发送。</small></div>
              <div class="dropzone" style="flex:1 1 320px;min-width:260px;padding:12px 18px" role="group" aria-label="按键测试面板" tabindex="0" data-keymap-test-panel>聚焦后按已绑定键测试</div>
            </div>
            ${notice(testMessage, testError)}`
            : `<div class="empty"><h3>还没有按键映射方案</h3><p>新建方案，或导入此前导出的 MirrorDock JSON。方案只保存在本机 localStorage，不进入诊断包。</p><div class="row-actions" style="justify-content:center"><button class="btn primary" data-aa="km-new">新建方案</button><button class="btn secondary" data-aa="km-import">导入方案</button></div></div>`}
          ${notice(message, error)}
        </div>
      </section>
      <aside class="stack">
        <section class="card"><div class="card-head"><h2>运行时边界</h2></div><div class="card-body">
          <div class="alert warn"><span><strong>没有后台全局映射与按键拦截。</strong><br>当前只能在本面板点击“测试”，或在测试面板聚焦时按一次键进行 ADB 注入。镜像窗口获得焦点、应用切到后台后，方案不会自动生效。</span></div>
          <p class="small muted">未实现持续按住状态、组合键编排、鼠标视角映射、按键抑制、宏循环或“应用到当前会话”。固定全局快捷键是另一套应用命令，不等于键位映射运行时。</p>
          <p class="small muted">ADB 点击和滑动使用当前设备的实际像素坐标，不随分辨率自动缩放；换设备或改变显示尺寸后必须重新检查。</p>
        </div></section>
        <section class="card"><div class="card-head"><h2>真机验收区分</h2></div><div class="card-body"><p class="small muted" style="margin:0">“系统已接受注入”只表示 Tauri/ADB 命令返回成功，仍需在手机上确认实际点击、按键或滑动效果。游戏反作弊、输入法、UHID 与受保护页面可能拒绝输入；本功能不绕过这些限制。</p></div></section>
      </aside>
    </div>`;
  }

  const owned = new Set([
    "km-new", "km-select", "km-rename", "km-delete", "km-export", "km-export-all", "km-import",
    "km-binding-new", "km-binding-edit", "km-binding-delete", "km-test", "km-capture",
  ]);

  return {
    views: ["keymap"],
    render,
    owns(action) {
      return owned.has(action);
    },
    async act(action, element) {
      if (action === "km-new") { newProfile(); return; }
      if (action === "km-import") { await importProfiles(); return; }
      if (action === "km-export-all") { await exportProfiles(); return; }
      if (action === "km-capture") { capturePhysicalKey(element); return; }
      const profile = currentProfile();
      if (action === "km-select") {
        const select = element.matches("select") ? element as HTMLSelectElement : document.querySelector<HTMLSelectElement>('[data-aa-change="km-select"]');
        if (select) selectProfile(select.value);
        return;
      }
      if (!profile) return;
      if (action === "km-rename") { renameProfile(profile); return; }
      if (action === "km-delete") { deleteProfile(profile); return; }
      if (action === "km-export") { await exportProfiles(profile); return; }
      if (action === "km-binding-new") { editBinding(profile, null); return; }
      const index = bindingIndex(element);
      if (index === null) return;
      if (action === "km-binding-edit") editBinding(profile, index);
      else if (action === "km-binding-delete") deleteBinding(profile, index);
      else if (action === "km-test") await testBinding(profile, index);
    },
  };
}

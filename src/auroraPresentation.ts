import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { open as openLocalPicker } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { isDeckSlidePath, readDeckSlides, writeDeckSlides } from "./deckSlides";
import {
  emptyState,
  errorText,
  escapeHtml,
  notice,
  type AdvancedFeature,
  type AdvancedHost,
} from "./auroraAdvancedShared";

type MirrorWindow = {
  label: string;
  serial: string;
  bounds: { x: number; y: number; width: number; height: number };
};

const owned = new Set([
  "deck-add", "deck-remove", "deck-up", "deck-down", "deck-present", "deck-preview",
  "present-slide", "add-slide", "remove-slide", "slide-up", "slide-down", "preview-slide",
  "overlay", "close-overlay", "overlay-through",
]);

export function createPresentationFeature(host: AdvancedHost, rerender: (...views: string[]) => void): AdvancedFeature {
  let slides = readDeckSlides();
  let selected = 0;
  let presenting: string | null = null;
  let busy = false;
  let error: string | null = null;
  let message: string | null = null;
  let overlayMode: "laser" | "whiteboard" | null = null;
  let overlayLabel: string | null = null;
  let clickThrough = false;
  let pollTimer: number | null = null;
  let lastBounds = "";

  function persist(): void {
    writeDeckSlides(slides);
    selected = Math.min(selected, Math.max(0, slides.length - 1));
  }

  function stopTracking(): void {
    if (pollTimer !== null) window.clearInterval(pollTimer);
    pollTimer = null;
    lastBounds = "";
  }

  async function closeOverlay(): Promise<void> {
    const label = overlayLabel;
    stopTracking();
    overlayLabel = null;
    overlayMode = null;
    clickThrough = false;
    if (label) {
      try { await invoke("close_mirror_overlay", { label }); } catch { /* Window may already be closed. */ }
    }
    message = "标注叠加层已关闭。";
    rerender("present");
  }

  function startTracking(label: string, serial: string): void {
    stopTracking();
    pollTimer = window.setInterval(() => {
      void (async () => {
        try {
          const target = await invoke<MirrorWindow | null>("get_mirror_window_geometry", { serial });
          if (!target) return;
          const signature = JSON.stringify(target.bounds);
          if (signature === lastBounds) return;
          lastBounds = signature;
          await invoke("update_mirror_overlay_bounds", { label, bounds: target.bounds });
          await emitTo(label, "overlay-geometry", { width: target.bounds.width, height: target.bounds.height });
        } catch {
          // The session can disappear between polls; the next successful open recovers.
        }
      })();
    }, 400);
  }

  async function openOverlay(mode: "laser" | "whiteboard"): Promise<void> {
    const serial = host.requireSerial();
    if (!serial) return;
    busy = true;
    error = null;
    message = null;
    rerender("present");
    try {
      let width = 0;
      let height = 0;
      try {
        const resolution = await invoke<[number, number] | null>("device_display_resolution", { serial });
        if (resolution && resolution[0] > 0 && resolution[1] > 0) [width, height] = resolution;
      } catch { /* Without resolution the overlay remains annotation-only. */ }
      const windows = await invoke<MirrorWindow[]>("list_mirror_windows");
      const target = windows.find((window) => window.serial === serial);
      if (!target) throw new Error("没有找到当前设备的镜像窗口；请先为该设备开始镜像，再开启标注。");
      if (overlayLabel) {
        const previousLabel = overlayLabel;
        stopTracking();
        overlayLabel = null;
        overlayMode = null;
        clickThrough = false;
        try { await invoke("close_mirror_overlay", { label: previousLabel }); } catch { /* 旧窗口可能已关闭。 */ }
      }
      const label = `mirror-overlay-${serial.replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 64);
      await invoke("open_mirror_overlay", { label, kind: mode, bounds: target.bounds });
      overlayLabel = label;
      overlayMode = mode;
      clickThrough = false;
      if (width > 0 && height > 0) await emitTo(label, "overlay-device-size", { width, height });
      startTracking(label, serial);
      message = width > 0
        ? mode === "laser" ? "激光笔已开启，点击可转发到手机。" : "白板已开启，笔画可同步到手机。"
        : "叠加层已开启；未读取到设备分辨率，因此只提供本机指示/标注，不转发输入。";
    } catch (cause) {
      error = errorText(cause, "无法开启演示叠加层。");
    } finally {
      busy = false;
      rerender("present");
    }
  }

  async function toggleClickThrough(): Promise<void> {
    if (!overlayLabel) return;
    const next = !clickThrough;
    try {
      await invoke("set_mirror_overlay_click_through", { label: overlayLabel, ignore: next });
      clickThrough = next;
      message = next ? "点击穿透已开启；再次点击该按钮可恢复标注控制。" : "点击穿透已关闭。";
    } catch (cause) {
      error = errorText(cause, "无法切换点击穿透。");
    }
    rerender("present");
  }

  async function addSlides(): Promise<void> {
    const picked = await openLocalPicker({
      title: "选择要推送到手机的图片或 PDF",
      multiple: true,
      filters: [{ name: "演示文件", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"] }],
    });
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    let rejected = 0;
    for (const path of paths) {
      if (!isDeckSlidePath(path)) { rejected += 1; continue; }
      if (slides.some((slide) => slide.path === path)) continue;
      slides.push({ path, name: path.split(/[\\/]/).pop() || path });
    }
    if (slides.length > 200) {
      slides = slides.slice(0, 200);
      error = "演示列表最多保存 200 个文件，超出部分未加入。";
    } else if (rejected > 0) {
      error = `${rejected} 个文件不是支持的图片或 PDF，未加入。`;
    } else error = null;
    persist();
    rerender("present");
  }

  function move(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= slides.length) return;
    [slides[index], slides[target]] = [slides[target], slides[index]];
    selected = target;
    persist();
    rerender("present");
  }

  async function present(index: number): Promise<void> {
    const serial = host.requireSerial();
    if (!serial) return;
    const slide = slides[index];
    if (!slide) return;
    selected = index;
    presenting = slide.path;
    error = null;
    rerender("present");
    try {
      const receipt = await invoke<{ fileName?: string; file_name?: string; path: string }>("present_slide_on_phone", { serial, localPath: slide.path });
      message = `已推送到手机：${receipt.fileName ?? receipt.file_name ?? slide.name}`;
    } catch (cause) {
      error = errorText(cause, "演示文件推送失败。请确认设备已授权且镜像已开始。");
    } finally {
      presenting = null;
      rerender("present");
    }
  }

  function selectedIndexFrom(element: HTMLElement): number {
    const raw = element.dataset.index;
    const index = raw === undefined ? selected : Number(raw);
    return Number.isInteger(index) && index >= 0 && index < slides.length ? index : -1;
  }

  return {
    views: ["present"],
    render() {
      return `<div class="split">
        <section class="stack">
          <section class="card">
            <div class="card-head"><h2>演示就绪与标注</h2><span class="badge ${overlayMode ? "ok" : "neutral"}">${overlayMode === "laser" ? "激光笔开启" : overlayMode === "whiteboard" ? "白板开启" : "叠加层未开启"}</span></div>
            <div class="card-body">
              <div class="row-actions" style="flex-wrap:wrap">
                <button class="btn primary" data-action="toggle-mirror">开始 / 结束演示镜像</button>
                <button class="btn secondary" data-action="arrange">排列全部镜像窗口</button>
                <button class="btn secondary" data-settings-tab="desktop">桌面 / 虚拟屏设置</button>
                <button class="btn secondary" data-aa="overlay" data-mode="laser" ${busy ? "disabled" : ""}>激光笔</button>
                <button class="btn secondary" data-aa="overlay" data-mode="whiteboard" ${busy ? "disabled" : ""}>白板标注</button>
                <button class="btn ghost" data-aa="close-overlay" ${overlayLabel ? "" : "disabled"}>关闭叠加层</button>
                <button class="btn ghost" data-aa="overlay-through" ${overlayLabel ? "" : "disabled"}>${clickThrough ? "关闭点击穿透" : "开启点击穿透"}</button>
              </div>
              ${notice(message, error)}
              <p class="footer-note">标注层跟随真实镜像窗口。设备分辨率读取失败时只在本机标注，不注入手机输入；macOS 点击穿透可能需要辅助功能权限。</p>
            </div>
          </section>
          <section class="card">
            <div class="card-head"><div><h2>本机演示文件</h2><span class="cell-sub">图片/PDF 会真实推送到手机并由系统打开，不是电脑端 PPT 播放器。</span></div><button class="btn sm primary" data-aa="deck-add">添加图片 / PDF</button></div>
            <div class="card-body">
              ${slides.length === 0 ? emptyState("还没有演示文件", "添加本机图片或 PDF；列表和顺序只保存在这台电脑。") : `<div class="table-wrap"><table><thead><tr><th>顺序与文件</th><th class="ops-cell">操作</th></tr></thead><tbody>
                ${slides.map((slide, index) => `<tr class="${index === selected ? "is-selected" : ""}"><td class="cell-title">${index + 1}. ${escapeHtml(slide.name)}<span class="cell-sub" style="display:block;word-break:break-all">${escapeHtml(slide.path)}</span></td><td><div class="row-actions">
                  <button class="btn sm primary" data-aa="deck-present" data-index="${index}" ${presenting ? "disabled" : ""}>${presenting === slide.path ? "推送中…" : "推送到手机"}</button>
                  <button class="btn sm secondary" data-aa="deck-preview" data-index="${index}">本机打开</button>
                  <button class="btn sm ghost" data-aa="deck-up" data-index="${index}" ${index === 0 ? "disabled" : ""}>上移</button>
                  <button class="btn sm ghost" data-aa="deck-down" data-index="${index}" ${index === slides.length - 1 ? "disabled" : ""}>下移</button>
                  <button class="btn sm danger" data-aa="deck-remove" data-index="${index}">移除</button>
                </div></td></tr>`).join("")}
              </tbody></table></div>`}
            </div>
          </section>
        </section>
        <aside class="stack">
          <section class="card"><div class="card-head"><h2>演示前检查</h2></div><div class="card-body"><div class="check-list">
            <div class="check-item"><span>1</span><div><strong>手机已授权并开始镜像</strong><small>没有真实镜像窗口时，标注层不会打开。</small></div></div>
            <div class="check-item"><span>2</span><div><strong>按需选择激光笔或白板</strong><small>白板笔画、撤销和清空在独立标注窗口中操作。</small></div></div>
            <div class="check-item"><span>3</span><div><strong>推送演示文件</strong><small>支持 PNG/JPG/GIF/WebP/BMP/PDF；受 DRM 或 FLAG_SECURE 保护的内容不承诺可展示。</small></div></div>
          </div></div></section>
        </aside>
      </div>`;
    },
    owns(action) { return owned.has(action); },
    async act(action, element) {
      if (action === "deck-add" || action === "add-slide") { await addSlides(); return; }
      if (action === "close-overlay") { await closeOverlay(); return; }
      if (action === "overlay-through") { await toggleClickThrough(); return; }
      if (action === "overlay") {
        const mode = (element.dataset.mode ?? element.dataset.overlay) as "laser" | "whiteboard";
        if (mode === "laser" || mode === "whiteboard") await openOverlay(mode);
        return;
      }
      const index = selectedIndexFrom(element);
      if (index < 0 && !["present-slide"].includes(action)) return;
      if (action === "deck-present" || action === "present-slide") { if (index >= 0) await present(index); return; }
      if (action === "deck-preview" || action === "preview-slide") {
        const slide = slides[index];
        if (slide) { try { await openPath(slide.path); } catch (cause) { error = errorText(cause, "无法用本机默认应用打开文件。"); rerender("present"); } }
        return;
      }
      if (action === "deck-remove" || action === "remove-slide") {
        if (index >= 0) { slides.splice(index, 1); persist(); rerender("present"); }
        return;
      }
      if (action === "deck-up" || action === "slide-up") { if (index >= 0) move(index, -1); return; }
      if (action === "deck-down" || action === "slide-down") { if (index >= 0) move(index, 1); return; }
    },
  };
}

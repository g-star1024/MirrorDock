import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open as openLocalPicker } from "@tauri-apps/plugin-dialog";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  baseName,
  emptyState,
  errorText,
  escapeHtml,
  formatBytes,
  formatTime,
  notice,
  openFormDialog,
  remoteJoin,
  remoteParent,
  type AdvancedFeature,
  type AdvancedHost,
} from "./auroraAdvancedShared";

const PHONE_ROOT = "/storage/emulated/0";
const PAGE_SIZE = 24;

function preferredFmView(): "list" | "grid" {
  try {
    return localStorage.getItem("mirrordock.fmView") === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

type PhoneEntry = { name: string; kind: "dir" | "file"; size: number; modified: number };
type GalleryItem = { id: string; name: string; path: string; kind: "image" | "video"; dateAdded: number; size: number };
type TransferReceipt = { file_name: string; path: string; bytes: number };
type OutputItem = {
  kind: "screenshot" | "recording" | "gif";
  fileName: string;
  path: string;
  bytes: number;
  modifiedMs: number;
};

type FmState = {
  serial: string | null;
  path: string;
  back: string[];
  forward: string[];
  entries: PhoneEntry[] | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  sort: "name" | "size" | "modified";
  query: string;
  view: "list" | "grid";
};

type GalleryState = {
  serial: string | null;
  items: GalleryItem[] | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  filter: "all" | "image" | "video";
  query: string;
  limit: number;
  selected: Set<string>;
  previews: Record<string, string>;
  previewErrors: Set<string>;
  previewPending: Set<string>;
  worker: Promise<void> | null;
  busy: boolean;
};

type HistoryState = {
  items: OutputItem[] | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  filter: "all" | "screenshot" | "recording" | "gif";
  busyPath: string | null;
};

const legacyViews: Record<string, string> = {
  "refresh-files": "files",
  "choose-files": "files",
  "upload-file": "files",
  "new-folder": "files",
  "path-root": "files",
  "refresh-gallery": "gallery",
  "fetch-selected-gallery": "gallery",
  "fetch-all-gallery": "gallery",
  "toggle-gallery-select": "gallery",
  "preview-media": "gallery",
  "media-filter": "gallery",
  "gallery-load-more": "gallery",
  "clear-gallery-selection": "gallery",
};

export function createFilesFeature(host: AdvancedHost, rerender: (...views: string[]) => void): AdvancedFeature {
  const fm: FmState = {
    serial: null, path: PHONE_ROOT, back: [], forward: [], entries: null,
    loading: false, error: null, notice: null, sort: "name", query: "", view: preferredFmView(),
  };
  const gallery: GalleryState = {
    serial: null, items: null, loading: false, error: null, notice: null,
    filter: "all", query: "", limit: PAGE_SIZE, selected: new Set(), previews: {},
    previewErrors: new Set(), previewPending: new Set(), worker: null, busy: false,
  };
  const history: HistoryState = { items: null, loading: false, error: null, notice: null, filter: "all", busyPath: null };
  let fmGeneration = 0;
  let galleryGeneration = 0;

  function currentSerial(): string | null {
    const serial = host.requireSerial();
    if (!serial) return null;
    if (fm.serial !== serial) {
      fm.serial = serial;
      fm.path = PHONE_ROOT;
      fm.back = [];
      fm.forward = [];
      fm.entries = null;
      fm.error = null;
      fm.notice = null;
      fm.query = "";
    }
    if (gallery.serial !== serial) {
      gallery.serial = serial;
      gallery.items = null;
      gallery.error = null;
      gallery.notice = null;
      gallery.query = "";
      gallery.selected.clear();
      gallery.previews = {};
      gallery.previewErrors.clear();
      gallery.previewPending.clear();
      gallery.limit = PAGE_SIZE;
    }
    return serial;
  }

  async function loadFm(path = fm.path): Promise<void> {
    const serial = currentSerial();
    if (!serial) return;
    const generation = ++fmGeneration;
    if (path !== fm.path) fm.query = "";
    fm.path = path;
    fm.entries = null;
    fm.loading = true;
    fm.error = null;
    rerender("files");
    try {
      const entries = await invoke<PhoneEntry[]>("list_phone_dir", { serial, path });
      if (generation !== fmGeneration) return;
      fm.path = path;
      fm.entries = entries;
    } catch (error) {
      if (generation === fmGeneration) fm.error = errorText(error, "无法读取手机目录。");
    } finally {
      if (generation === fmGeneration) {
        fm.loading = false;
        rerender("files");
      }
    }
  }

  function navigate(path: string, push = true): void {
    if (push && path !== fm.path) {
      fm.back.push(fm.path);
      fm.forward = [];
    }
    void loadFm(path);
  }

  async function uploadFiles(): Promise<void> {
    const serial = currentSerial();
    if (!serial) return;
    const selected = await openLocalPicker({ title: "选择要上传到当前手机目录的文件", multiple: true });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    if (paths.length === 0) return;
    fm.notice = null;
    fm.error = null;
    let completed = 0;
    try {
      for (const localPath of paths) {
        await invoke("push_to_phone_dir", { serial, localPath, remoteDir: fm.path });
        completed += 1;
        fm.notice = `已上传 ${completed}/${paths.length}：${baseName(localPath)}`;
        rerender("files");
      }
      await loadFm(fm.path);
      host.toast(`已上传 ${completed} 个文件到 ${fm.path}`);
      host.refresh();
    } catch (error) {
      fm.error = `上传在第 ${completed + 1} 个文件处失败：${errorText(error, "上传没有完成。")}`;
      rerender("files");
    }
  }

  function makeFolder(): void {
    const serial = currentSerial();
    if (!serial) return;
    openFormDialog(host, "新建手机文件夹", [{ name: "name", label: "文件夹名称", required: true, placeholder: "例如：工作资料" }], "创建", async (values) => {
      const name = values.name.trim();
      if (!name || name.includes("/")) throw new Error("名称不能为空，且不能包含 /。");
      await invoke("mkdir_phone_dir", { serial, parent: fm.path, name });
      fm.notice = `已创建文件夹「${name}」。`;
      await loadFm(fm.path);
    });
  }

  async function downloadEntry(entry: PhoneEntry): Promise<void> {
    const serial = currentSerial();
    if (!serial || entry.kind === "dir") return;
    const remotePath = remoteJoin(fm.path, entry.name);
    fm.notice = `正在取回「${entry.name}」…`;
    fm.error = null;
    rerender("files");
    try {
      const receipt = await invoke<TransferReceipt>("pull_from_phone_dir", { serial, remotePath });
      fm.notice = `「${entry.name}」已保存到本机：${receipt.path}`;
      host.toast("文件已取回。");
      host.dialog("取回完成", `<p>已保存「${escapeHtml(receipt.file_name)}」。</p><p class="small muted mono" style="word-break:break-all">${escapeHtml(receipt.path)}</p><div class="row-actions" style="justify-content:flex-end"><button class="btn secondary" data-aa="reveal-local" data-path="${escapeHtml(receipt.path)}">在文件夹显示</button><button class="btn primary" data-close-tool>完成</button></div>`);
    } catch (error) {
      fm.error = errorText(error, "取回失败。");
    } finally {
      rerender("files");
    }
  }

  function renameEntry(entry: PhoneEntry): void {
    const serial = currentSerial();
    if (!serial) return;
    openFormDialog(host, "重命名手机项目", [{ name: "name", label: "新名称", value: entry.name, required: true }], "保存", async (values) => {
      const newName = values.name.trim();
      if (!newName || newName.includes("/")) throw new Error("名称不能为空，且不能包含 /。");
      await invoke("rename_phone_entry", { serial, oldPath: remoteJoin(fm.path, entry.name), newName });
      fm.notice = `已重命名为「${newName}」。`;
      await loadFm(fm.path);
    });
  }

  function deleteEntry(entry: PhoneEntry): void {
    const serial = currentSerial();
    if (!serial) return;
    const recursive = entry.kind === "dir";
    host.confirm(
      `删除手机${recursive ? "文件夹" : "文件"}`,
      `确定删除「${entry.name}」？${recursive ? "文件夹及其全部内容都会从手机删除。" : ""}本机已取回的副本不受影响。`,
      "删除",
      () => {
        void (async () => {
          try {
            await invoke("delete_phone_entry", { serial, path: remoteJoin(fm.path, entry.name), recursive });
            fm.notice = `已删除「${entry.name}」。`;
            await loadFm(fm.path);
          } catch (error) {
            fm.error = errorText(error, "删除失败。");
            rerender("files");
          }
        })();
      },
      true,
    );
  }

  function sortedEntries(): PhoneEntry[] {
    return [...(fm.entries ?? [])].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      if (fm.sort === "size") return b.size - a.size || a.name.localeCompare(b.name, "zh-CN");
      if (fm.sort === "modified") return b.modified - a.modified || a.name.localeCompare(b.name, "zh-CN");
      return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
    });
  }

  function entryActions(entry: PhoneEntry): string {
    return `<div class="row-actions" style="flex-wrap:wrap">
      ${entry.kind === "file" ? `<button class="btn sm secondary" data-aa="fm-download" data-name="${escapeHtml(entry.name)}">取回</button>` : ""}
      <button class="btn sm ghost" data-aa="fm-rename" data-name="${escapeHtml(entry.name)}">重命名</button>
      <button class="btn sm danger" data-aa="fm-delete" data-name="${escapeHtml(entry.name)}" data-kind="${entry.kind}">删除</button>
    </div>`;
  }

  function renderFiles(): string {
    if (!fm.serial) return `<section class="card">${emptyState("选择已授权设备", "连接并授权手机后，即可浏览公共存储。", `<button class="btn primary" data-nav="connect">连接设备</button>`)}</section>`;
    const segments = fm.path.split("/").filter(Boolean);
    let accumulated = "";
    const crumbs = [`<button class="btn sm ghost" data-aa="fm-open-path" data-path="${PHONE_ROOT}">公共存储</button>`];
    for (const segment of segments) {
      accumulated += `/${segment}`;
      if (accumulated === PHONE_ROOT) continue;
      crumbs.push(`<span class="muted">/</span><button class="btn sm ghost" data-aa="fm-open-path" data-path="${escapeHtml(accumulated)}">${escapeHtml(segment)}</button>`);
    }
    const query = fm.query.trim().toLocaleLowerCase();
    const rows = sortedEntries().filter((entry) => !query || entry.name.toLocaleLowerCase().includes(query));
    return `<section class="card">
      <div class="card-head"><div><h2>手机公共存储</h2><span class="cell-sub mono">${escapeHtml(fm.path)}</span></div><span class="badge ${fm.error ? "danger" : "neutral"}">${fm.loading ? "读取中" : `${rows.length} 项`}</span></div>
      <div class="card-body">
        <div class="row-actions" style="flex-wrap:wrap;margin-bottom:12px">
          <button class="btn sm secondary" data-aa="fm-back" ${fm.back.length ? "" : "disabled"}>后退</button>
          <button class="btn sm secondary" data-aa="fm-forward" ${fm.forward.length ? "" : "disabled"}>前进</button>
          <button class="btn sm secondary" data-aa="fm-up" ${fm.path === PHONE_ROOT ? "disabled" : ""}>上一级</button>
          <button class="btn sm secondary" data-aa="fm-refresh">刷新</button>
          <button class="btn sm primary" data-aa="fm-upload">上传到这里</button>
          <button class="btn sm secondary" data-aa="fm-mkdir">新建文件夹</button>
          <div class="tabs" role="group" aria-label="目录视图" style="margin:0">
            <button class="tab ${fm.view === "list" ? "active" : ""}" data-aa="fm-view" data-view="list" aria-pressed="${fm.view === "list"}">列表</button>
            <button class="tab ${fm.view === "grid" ? "active" : ""}" data-aa="fm-view" data-view="grid" aria-pressed="${fm.view === "grid"}">宫格</button>
          </div>
          <select class="select" style="width:auto;margin-left:auto" aria-label="目录排序" data-aa-change="fm-sort">
            <option value="name" ${fm.sort === "name" ? "selected" : ""}>按名称</option>
            <option value="modified" ${fm.sort === "modified" ? "selected" : ""}>按修改时间</option>
            <option value="size" ${fm.sort === "size" ? "selected" : ""}>按大小</option>
          </select>
        </div>
        <div class="row-actions" style="flex-wrap:wrap;margin-bottom:10px">${crumbs.join("")}</div>
        <div class="toolbar" style="margin-bottom:12px">
          <input class="input" id="fm-query" placeholder="筛选当前目录文件名" aria-label="筛选当前目录" value="${escapeHtml(fm.query)}" data-aa-change="fm-query" style="max-width:320px">
          <button class="btn sm secondary" data-aa="fm-query">筛选</button>
          <button class="btn sm ghost" data-action="phone-search">搜索全部公共存储</button>
        </div>
        ${notice(fm.notice, fm.error)}
        ${fm.entries === null && fm.loading ? `<p class="small muted">正在通过 ADB 读取目录…</p>` : ""}
        ${fm.entries === null && !fm.loading && fm.error ? emptyState("目录尚未读取", "读取失败不会被当成空目录。", `<button class="btn secondary" data-aa="fm-refresh">重试</button>`) : ""}
        ${fm.entries !== null && rows.length === 0 ? emptyState("这个文件夹是空的", "可上传文件或新建文件夹。") : ""}
        ${rows.length && fm.view === "list" ? `<div class="table-wrap"><table><caption class="sr-only">手机目录内容</caption><thead><tr><th>名称</th><th>大小</th><th>修改时间</th><th class="ops-cell">操作</th></tr></thead><tbody>
          ${rows.map((entry) => `<tr>
            <td class="cell-title"><button class="btn ghost" style="padding:0;text-align:left" data-aa="fm-open" data-name="${escapeHtml(entry.name)}" data-kind="${entry.kind}">${entry.kind === "dir" ? "▸" : "·"} ${escapeHtml(entry.name)}</button></td>
            <td>${entry.kind === "dir" ? "—" : formatBytes(entry.size)}</td>
            <td>${entry.modified ? formatTime(entry.modified) : "—"}</td>
            <td>${entryActions(entry)}</td>
          </tr>`).join("")}
        </tbody></table></div>` : ""}
        ${rows.length && fm.view === "grid" ? `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px" role="list">
          ${rows.map((entry) => `<article class="setting-row" role="listitem" style="display:flex;flex-direction:column;gap:12px;margin:0;min-width:0">
            <div style="min-width:0">
              <button class="btn ghost" style="padding:0;text-align:left;overflow-wrap:anywhere" data-aa="fm-open" data-name="${escapeHtml(entry.name)}" data-kind="${entry.kind}">${entry.kind === "dir" ? "▸" : "·"} ${escapeHtml(entry.name)}</button>
              <p class="small" style="margin:6px 0 0">${entry.kind === "dir" ? "文件夹" : formatBytes(entry.size)} · ${entry.modified ? formatTime(entry.modified) : "—"}</p>
            </div>
            ${entryActions(entry)}
          </article>`).join("")}
        </div>` : ""}
        <p class="footer-note">仅开放公共存储；Android/data、Android/obb 等受系统保护目录会由后端明确拒绝。上传与删除只作用于当前目录。</p>
      </div>
    </section>`;
  }

  async function loadGallery(): Promise<void> {
    const serial = currentSerial();
    if (!serial) return;
    const generation = ++galleryGeneration;
    gallery.loading = true;
    gallery.error = null;
    gallery.notice = null;
    rerender("gallery");
    try {
      const items = await invoke<GalleryItem[]>("list_gallery_media", { serial });
      if (generation !== galleryGeneration) return;
      gallery.items = items;
      gallery.selected.clear();
      void ensureGalleryPreviews();
    } catch (error) {
      if (generation === galleryGeneration) gallery.error = errorText(error, "无法读取系统相册。");
    } finally {
      if (generation === galleryGeneration) {
        gallery.loading = false;
        rerender("gallery");
      }
    }
  }

  function filteredGalleryItems(): GalleryItem[] {
    const query = gallery.query.trim().toLocaleLowerCase();
    return (gallery.items ?? []).filter((item) =>
      (gallery.filter === "all" || item.kind === gallery.filter)
      && (!query || item.name.toLocaleLowerCase().includes(query) || item.path.toLocaleLowerCase().includes(query))
    );
  }

  function visibleGalleryItems(): GalleryItem[] {
    return filteredGalleryItems().slice(0, gallery.limit);
  }

  async function ensureGalleryPreviews(): Promise<void> {
    if (gallery.worker || !gallery.items) return;
    const serial = gallery.serial;
    if (!serial) return;
    gallery.worker = (async () => {
      try {
        while (serial === gallery.serial) {
          const item = visibleGalleryItems().find((candidate) => candidate.kind === "image" && !gallery.previews[candidate.id] && !gallery.previewErrors.has(candidate.id) && !gallery.previewPending.has(candidate.id));
          if (!item) break;
          gallery.previewPending.add(item.id);
          try {
            const preview = await invoke<{ path: string; kind: string }>("fetch_gallery_preview", {
              serial, path: item.path, name: item.name, mediaId: item.id, kind: item.kind,
            });
            if (serial === gallery.serial) {
              gallery.previews[item.id] = preview.path;
              rerender("gallery");
            }
          } catch {
            gallery.previewErrors.add(item.id);
          } finally {
            gallery.previewPending.delete(item.id);
          }
        }
      } finally {
        gallery.worker = null;
        if (serial === gallery.serial) rerender("gallery");
      }
    })();
    await gallery.worker;
  }

  async function fetchGalleryItems(items: GalleryItem[]): Promise<void> {
    const serial = currentSerial();
    if (!serial || items.length === 0 || gallery.busy) return;
    gallery.busy = true;
    gallery.error = null;
    gallery.notice = `准备取回 ${items.length} 个相册项目…`;
    rerender("gallery");
    const receipts: TransferReceipt[] = [];
    const failures: string[] = [];
    try {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        gallery.notice = `正在取回 ${index + 1}/${items.length}：${item.name}`;
        rerender("gallery");
        try {
          receipts.push(await invoke<TransferReceipt>("fetch_gallery_media", { serial, path: item.path, name: item.name }));
          gallery.selected.delete(item.id);
        } catch (error) {
          failures.push(`${item.name}：${errorText(error, "取回失败")}`);
        }
      }
      gallery.notice = `取回结束：成功 ${receipts.length} 个，失败 ${failures.length} 个。成功文件保存在本机「下载 / MirrorDock / 相册」。`;
      gallery.error = failures.length
        ? `${failures.slice(0, 3).join("；")}${failures.length > 3 ? `；另有 ${failures.length - 3} 个失败。` : ""}`
        : null;
      host.toast(
        failures.length ? `相册取回：${receipts.length} 成功，${failures.length} 失败。` : `相册取回完成：${receipts.length} 个文件。`,
        failures.length ? (receipts.length ? "info" : "danger") : "success",
      );
      if (receipts.length === 1 && failures.length === 0) {
        const receipt = receipts[0];
        host.dialog("取回完成", `<p>已保存「${escapeHtml(receipt.file_name)}」。</p><p class="small muted mono" style="word-break:break-all">${escapeHtml(receipt.path)}</p><div class="row-actions" style="justify-content:flex-end"><button class="btn secondary" data-aa="reveal-local" data-path="${escapeHtml(receipt.path)}">在文件夹显示</button><button class="btn primary" data-close-tool>完成</button></div>`);
      }
    } finally {
      gallery.busy = false;
      rerender("gallery");
    }
  }

  async function previewGalleryItem(item: GalleryItem): Promise<void> {
    const serial = currentSerial();
    if (!serial) return;
    if (item.kind === "video") {
      try {
        const receipt = await invoke<TransferReceipt>("fetch_gallery_media", { serial, path: item.path, name: item.name });
        await openPath(receipt.path);
        gallery.notice = `已用系统播放器打开「${item.name}」。`;
      } catch (error) {
        gallery.error = errorText(error, "视频取回或播放失败。");
      }
      return;
    }
    let previewPath = gallery.previews[item.id];
    try {
      if (!previewPath) {
        const preview = await invoke<{ path: string; kind: string }>("fetch_gallery_preview", {
          serial, path: item.path, name: item.name, mediaId: item.id, kind: item.kind,
        });
        previewPath = preview.path;
        gallery.previews[item.id] = previewPath;
      }
      const src = convertFileSrc(previewPath);
      host.dialog(item.name, `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.name)} 预览" style="max-width:100%;max-height:65vh;object-fit:contain;display:block;margin:0 auto 14px"><p class="small muted">${formatBytes(item.size)} · ${formatTime(item.dateAdded)}</p><div class="row-actions" style="justify-content:flex-end"><button class="btn secondary" data-aa="gallery-download-one" data-id="${escapeHtml(item.id)}">取回原图</button><button class="btn primary" data-close-tool>完成</button></div>`);
    } catch (error) {
      gallery.error = errorText(error, "预览加载失败，可直接取回原图。");
      rerender("gallery");
    }
  }

  function renderGallery(): string {
    if (!gallery.serial) return `<section class="card">${emptyState("选择已授权设备", "授权后读取系统 MediaStore 相册。", `<button class="btn primary" data-nav="connect">连接设备</button>`)}</section>`;
    const all = gallery.items ?? [];
    const filtered = filteredGalleryItems();
    const items = visibleGalleryItems();
    const selectedItems = all.filter((item) => gallery.selected.has(item.id));
    return `<section class="card">
      <div class="card-head"><div><h2>相册媒体库</h2><span class="cell-sub">图片与视频来自手机 MediaStore；预览缓存不会改动原图。</span></div><span class="badge neutral">${all.length} 项</span></div>
      <div class="card-body">
        <div class="row-actions" style="flex-wrap:wrap;margin-bottom:12px">
          ${(["all", "image", "video"] as const).map((filter) => `<button class="btn sm ${gallery.filter === filter ? "primary" : "secondary"}" data-aa="gallery-filter" data-filter="${filter}">${filter === "all" ? "全部" : filter === "image" ? "图片" : "视频"}</button>`).join("")}
          <button class="btn sm secondary" data-aa="gallery-refresh" ${gallery.loading ? "disabled" : ""}>刷新</button>
          <button class="btn sm primary" data-aa="gallery-fetch-selected" ${selectedItems.length && !gallery.busy ? "" : "disabled"}>取回选中（${selectedItems.length}）</button>
          <button class="btn sm secondary" data-aa="gallery-fetch-filtered" ${filtered.length === 0 || gallery.busy ? "" : "disabled"}>取回当前筛选全部（${filtered.length}）</button>
          <button class="btn sm ghost" data-aa="gallery-clear" ${selectedItems.length ? "" : "disabled"}>清除选择</button>
        </div>
        <div class="toolbar" style="margin-bottom:12px">
          <input class="input" id="gallery-query" placeholder="搜索名称或路径" aria-label="搜索相册" value="${escapeHtml(gallery.query)}" data-aa-change="gallery-query" style="max-width:320px">
          <button class="btn sm secondary" data-aa="gallery-query">搜索相册</button>
          ${gallery.query ? `<button class="btn sm ghost" data-aa="gallery-query-clear">清除搜索</button>` : ""}
        </div>
        ${gallery.notice ? `<p class="small" role="status">${escapeHtml(gallery.notice)}</p>` : ""}
        ${gallery.error ? `<p class="field-error" role="alert">${escapeHtml(gallery.error)}</p>` : ""}
        ${gallery.loading && gallery.items === null ? `<p class="small muted">正在读取相册索引…</p>` : ""}
        ${!gallery.loading && gallery.items === null && gallery.error ? emptyState("相册尚未读取", "读取失败不会显示为空相册。", `<button class="btn secondary" data-aa="gallery-refresh">重试</button>`) : ""}
        ${gallery.items !== null && filtered.length === 0 ? emptyState("没有符合筛选条件的媒体", "可切换图片/视频筛选、修改搜索词或刷新相册。") : ""}
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px">
          ${items.map((item) => {
            const selected = gallery.selected.has(item.id);
            const preview = gallery.previews[item.id];
            return `<article style="border:1px solid var(--line);border-radius:12px;padding:8px;${selected ? "outline:2px solid var(--accent)" : ""}">
              <button class="btn ghost" data-aa="gallery-preview" data-id="${escapeHtml(item.id)}" aria-label="预览 ${escapeHtml(item.name)}" style="padding:0;width:100%;height:120px;overflow:hidden;display:grid;place-items:center;background:var(--surface-2)">
                ${preview && item.kind === "image" ? `<img src="${escapeHtml(convertFileSrc(preview))}" alt="" loading="lazy" style="width:100%;height:120px;object-fit:cover;border-radius:8px">` : `<span class="small muted">${item.kind === "video" ? "视频 · 点击取回播放" : gallery.previewErrors.has(item.id) ? "预览不可用 · 点击重试" : "图片预览"}</span>`}
              </button>
              <div class="cell-title" style="margin-top:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
              <div class="cell-sub">${formatBytes(item.size)} · ${formatTime(item.dateAdded)}</div>
              <div class="row-actions" style="margin-top:8px;justify-content:space-between">
                <button class="btn sm ${selected ? "primary" : "secondary"}" data-aa="gallery-select" data-id="${escapeHtml(item.id)}" aria-pressed="${selected}">${selected ? "已选" : "选择"}</button>
                <button class="btn sm ghost" data-aa="gallery-download-one" data-id="${escapeHtml(item.id)}">${item.kind === "video" ? "播放" : "取回"}</button>
              </div>
            </article>`;
          }).join("")}
        </div>
        ${gallery.limit < filtered.length ? `<div class="row-actions" style="justify-content:center;margin-top:16px"><button class="btn secondary" data-aa="gallery-more">加载更多（已显示 ${items.length} / ${filtered.length}）</button></div>` : ""}
      </div>
    </section>`;
  }

  async function loadHistory(): Promise<void> {
    history.loading = true;
    history.error = null;
    rerender("history");
    try {
      history.items = await invoke<OutputItem[]>("list_output_history");
    } catch (error) {
      history.error = errorText(error, "无法读取输出目录。");
    } finally {
      history.loading = false;
      rerender("history");
    }
  }

  function latestOutput(kind?: string): OutputItem | null {
    const items = history.items ?? [];
    const wanted = kind === "shot" ? "screenshot" : kind === "record" ? "recording" : null;
    return items.find((item) => !wanted || item.kind === wanted) ?? null;
  }

  async function revealOutput(item: OutputItem | null, kind?: string): Promise<void> {
    let path = item?.path ?? "";
    if (!path) {
      if (history.items === null) await loadHistory();
      path = latestOutput(kind)?.path ?? "";
      if (!path) {
        host.dialog("输出历史", emptyState("还没有输出文件", "完成一次截图或录像后，文件会出现在这里。"));
        return;
      }
    }
    try {
      await revealItemInDir(path);
    } catch (error) {
      host.toast(errorText(error, "无法在文件管理器中定位文件。"), "danger");
    }
  }

  function deleteOutput(item: OutputItem): void {
    host.confirm("删除本机输出", `确定删除「${item.fileName}」？只删除这台电脑上的文件，不影响手机。`, "删除", () => {
      void (async () => {
        history.busyPath = item.path;
        try {
          await invoke("delete_output_history", { path: item.path });
          history.notice = `已删除「${item.fileName}」。`;
          await loadHistory();
          host.refresh();
        } catch (error) {
          history.error = errorText(error, "删除输出文件失败。");
        } finally {
          history.busyPath = null;
          rerender("history");
        }
      })();
    }, true);
  }

  async function convertGif(item: OutputItem): Promise<void> {
    history.busyPath = item.path;
    history.error = null;
    history.notice = `正在把「${item.fileName}」转换为 GIF…`;
    rerender("history");
    try {
      const receipt = await invoke<TransferReceipt>("convert_recording_to_gif", { input: item.path });
      history.notice = `GIF 已保存：${receipt.path}`;
      host.toast("GIF 转换完成。");
      await loadHistory();
    } catch (error) {
      history.error = errorText(error, "GIF 转换失败；请确认录像已完成且有效。");
    } finally {
      history.busyPath = null;
      rerender("history");
    }
  }

  function renderHistory(): string {
    const items = (history.items ?? []).filter((item) => history.filter === "all" || item.kind === history.filter);
    const labels = { screenshot: "截图", recording: "录像", gif: "GIF" };
    return `<section class="card">
      <div class="card-head"><h2>完整截图、录像与 GIF 历史</h2><span class="badge neutral">${history.items?.length ?? "—"} 个文件</span></div>
      <div class="card-body">
        <div class="row-actions" style="flex-wrap:wrap;margin-bottom:12px">
          ${(["all", "screenshot", "recording", "gif"] as const).map((filter) => `<button class="btn sm ${history.filter === filter ? "primary" : "secondary"}" data-aa="history-filter" data-filter="${filter}">${filter === "all" ? "全部" : labels[filter]}</button>`).join("")}
          <button class="btn sm secondary" data-aa="history-refresh" ${history.loading ? "disabled" : ""}>重新扫描</button>
        </div>
        ${notice(history.notice, history.error)}
        ${history.loading && history.items === null ? `<p class="small muted">正在扫描实际截图与录像目录…</p>` : ""}
        ${history.error && history.items === null ? emptyState("无法读取输出历史", "扫描失败不会被当成没有历史文件。", `<button class="btn secondary" data-aa="history-refresh">重试</button>`) : ""}
        ${history.items !== null && items.length === 0 ? emptyState("没有符合条件的输出", "新的截图、录像和转换后的 GIF 会自动出现在这里。") : ""}
        ${items.length ? `<div class="table-wrap"><table><caption>本机输出历史</caption><thead><tr><th>文件</th><th>类型</th><th>大小</th><th>修改时间</th><th class="ops-cell">操作</th></tr></thead><tbody>
          ${items.map((item) => `<tr><td class="cell-title">${escapeHtml(item.fileName)}<span class="cell-sub" style="display:block;word-break:break-all">${escapeHtml(item.path)}</span></td><td><span class="badge neutral">${labels[item.kind]}</span></td><td>${formatBytes(item.bytes)}</td><td>${formatTime(item.modifiedMs)}</td><td><div class="row-actions">
            <button class="btn sm secondary" data-aa="history-reveal" data-path="${escapeHtml(item.path)}">定位</button>
            ${item.kind === "recording" ? `<button class="btn sm secondary" data-aa="history-gif" data-path="${escapeHtml(item.path)}" ${history.busyPath === item.path ? "disabled" : ""}>转 GIF</button>` : ""}
            <button class="btn sm danger" data-aa="history-delete" data-path="${escapeHtml(item.path)}">删除</button>
          </div></td></tr>`).join("")}
        </tbody></table></div>` : ""}
        <p class="footer-note">扫描应用实际使用的截图目录和录像目录，而不是只显示本次运行记录；删除前会再次确认。</p>
      </div>
    </section>`;
  }

  function entryFromElement(element: HTMLElement): PhoneEntry | undefined {
    const name = element.dataset.name;
    return sortedEntries().find((entry) => entry.name === name);
  }

  function galleryFromElement(element: HTMLElement): GalleryItem | undefined {
    return (gallery.items ?? []).find((item) => item.id === element.dataset.id);
  }

  function outputFromElement(element: HTMLElement): OutputItem | undefined {
    return (history.items ?? []).find((item) => item.path === element.dataset.path);
  }

  const owned = new Set([
    "fm-back", "fm-forward", "fm-up", "fm-root", "fm-refresh", "fm-open", "fm-open-path",
    "fm-upload", "fm-mkdir", "fm-download", "fm-rename", "fm-delete", "fm-sort", "fm-query", "fm-view",
    "gallery-refresh", "gallery-filter", "gallery-query", "gallery-query-clear", "gallery-select", "gallery-fetch-selected",
    "gallery-fetch-filtered", "gallery-clear", "gallery-more", "gallery-preview",
    "gallery-download-one", "history-refresh", "history-filter", "history-reveal",
    "history-delete", "history-gif", "reveal-local", "reveal-output",
  ]);

  return {
    views: ["files", "gallery", "history"],
    render(view) {
      if (view === "files") return renderFiles();
      if (view === "gallery") return renderGallery();
      return renderHistory();
    },
    mounted(view) {
      const serial = host.requireSerial();
      const previousSerial = view === "files" ? fm.serial : gallery.serial;
      if (view === "files" || view === "gallery") currentSerial();
      if (view === "files" && serial && (previousSerial !== serial || (!fm.entries && !fm.loading && !fm.error))) void loadFm();
      if (view === "gallery") {
        if (serial && (previousSerial !== serial || (!gallery.items && !gallery.loading && !gallery.error))) void loadGallery();
        else void ensureGalleryPreviews();
      }
      if (view === "history" && history.items === null && !history.loading) void loadHistory();
    },
    owns(action) {
      if (owned.has(action)) return true;
      const required = legacyViews[action];
      if (!required) return false;
      return Boolean(document.querySelector(`[data-advanced-mount="${required}"]`));
    },
    async act(action, element) {
      if (action === "reveal-local") {
        await revealItemInDir(element.dataset.path ?? "");
        return;
      }
      if (action === "reveal-output") {
        await revealOutput(latestOutput(element.dataset.output), element.dataset.output);
        return;
      }
      if (action === "refresh-files" || action === "fm-refresh") { await loadFm(); return; }
      if (action === "choose-files" || action === "upload-file" || action === "fm-upload") { await uploadFiles(); return; }
      if (action === "new-folder" || action === "fm-mkdir") { makeFolder(); return; }
      if (action === "path-root" || action === "fm-root") { navigate(PHONE_ROOT); return; }
      if (action === "fm-back") {
        const previous = fm.back.pop();
        if (previous) { fm.forward.push(fm.path); await loadFm(previous); }
        return;
      }
      if (action === "fm-forward") {
        const next = fm.forward.pop();
        if (next) { fm.back.push(fm.path); await loadFm(next); }
        return;
      }
      if (action === "fm-up") { navigate(remoteParent(fm.path)); return; }
      if (action === "fm-open-path") { if (element.dataset.path) navigate(element.dataset.path); return; }
      if (action === "fm-open") {
        const entry = entryFromElement(element);
        if (!entry) return;
        if (entry.kind === "dir") navigate(remoteJoin(fm.path, entry.name));
        else await downloadEntry(entry);
        return;
      }
      if (action === "fm-download") { const entry = entryFromElement(element); if (entry) await downloadEntry(entry); return; }
      if (action === "fm-rename") { const entry = entryFromElement(element); if (entry) renameEntry(entry); return; }
      if (action === "fm-delete") { const entry = entryFromElement(element); if (entry) deleteEntry(entry); return; }
      if (action === "fm-query") {
        const input = element instanceof HTMLInputElement ? element : document.getElementById("fm-query") as HTMLInputElement | null;
        fm.query = input?.value ?? "";
        rerender("files");
        return;
      }
      if (action === "fm-view") {
        if (element.dataset.view === "list" || element.dataset.view === "grid") {
          fm.view = element.dataset.view;
          try { localStorage.setItem("mirrordock.fmView", fm.view); } catch { /* 仅影响偏好记忆。 */ }
          rerender("files");
        }
        return;
      }
      if (action === "fm-sort") {
        const select = element.matches("select") ? element as HTMLSelectElement : document.querySelector<HTMLSelectElement>('[data-aa-change="fm-sort"]');
        if (select?.value === "name" || select?.value === "size" || select?.value === "modified") {
          fm.sort = select.value;
          rerender("files");
        }
        return;
      }
      if (action === "gallery-refresh" || action === "refresh-gallery") { await loadGallery(); return; }
      if (action === "gallery-filter" || action === "media-filter") {
        const filter = element.dataset.filter as GalleryState["filter"] | undefined;
        if (filter) { gallery.filter = filter; gallery.limit = PAGE_SIZE; gallery.selected.clear(); rerender("gallery"); void ensureGalleryPreviews(); }
        return;
      }
      if (action === "gallery-query") {
        const input = element instanceof HTMLInputElement ? element : document.getElementById("gallery-query") as HTMLInputElement | null;
        gallery.query = input?.value ?? "";
        gallery.limit = PAGE_SIZE;
        rerender("gallery");
        return;
      }
      if (action === "gallery-query-clear") {
        gallery.query = "";
        gallery.limit = PAGE_SIZE;
        rerender("gallery");
        return;
      }
      if (action === "gallery-select" || action === "toggle-gallery-select") {
        const item = galleryFromElement(element);
        if (!item) return;
        if (gallery.selected.has(item.id)) gallery.selected.delete(item.id);
        else gallery.selected.add(item.id);
        rerender("gallery");
        return;
      }
      if (action === "gallery-clear" || action === "clear-gallery-selection") { gallery.selected.clear(); rerender("gallery"); return; }
      if (action === "gallery-more" || action === "gallery-load-more") { gallery.limit += PAGE_SIZE; rerender("gallery"); void ensureGalleryPreviews(); return; }
      if (action === "gallery-fetch-selected" || action === "fetch-selected-gallery") {
        await fetchGalleryItems((gallery.items ?? []).filter((item) => gallery.selected.has(item.id)));
        return;
      }
      if (action === "gallery-fetch-filtered" || action === "fetch-all-gallery") {
        const items = filteredGalleryItems();
        if (items.length > 10) {
          host.confirm("取回全部筛选媒体", `将顺序取回 ${items.length} 个项目，可能占用较多时间和本机磁盘空间。是否继续？`, "全部取回", () => void fetchGalleryItems(items));
        } else await fetchGalleryItems(items);
        return;
      }
      if (action === "gallery-preview" || action === "preview-media") { const item = galleryFromElement(element); if (item) await previewGalleryItem(item); return; }
      if (action === "gallery-download-one") { const item = galleryFromElement(element); if (item) await fetchGalleryItems([item]); return; }
      if (action === "history-refresh") { await loadHistory(); return; }
      if (action === "history-filter") {
        const filter = element.dataset.filter as HistoryState["filter"] | undefined;
        if (filter) { history.filter = filter; rerender("history"); }
        return;
      }
      if (action === "history-reveal") {
        const path = outputFromElement(element)?.path ?? element.dataset.path;
        if (path) await revealItemInDir(path);
        return;
      }
      if (action === "history-delete") { const item = outputFromElement(element); if (item) deleteOutput(item); return; }
      if (action === "history-gif") { const item = outputFromElement(element); if (item) await convertGif(item); return; }
    },
  };
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from "react";
import { AppSelect } from "./AppSelect";
import {
  ASSISTANT_GROUPS,
  ASSISTANT_VIEWS,
  HIDDEN_ASSISTANT_VIEWS,
  AssistantViewPage,
  type AssistantSection,
  type AssistantViewKey,
} from "./assistantViews";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getVersion } from "@tauri-apps/api/app";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
// 系统文件选择器由官方 dialog 插件提供；MirrorDock 自身不枚举、不猜测用户文件。
import { open as openFilePicker, save as saveFilePicker } from "@tauri-apps/plugin-dialog";
import { check as checkForUpdate } from "@tauri-apps/plugin-updater";
// 会话中的系统级快捷键：镜像窗口（scrcpy 窗口）持有焦点时主窗口收不到键盘事件，
// 只有全局快捷键能不切回主窗口就触发截图/录制/旋转。
import { register, unregisterAll } from "@tauri-apps/plugin-global-shortcut";
import { brandGuides, detectBrand, type BrandGuide } from "./brandGuides";
import { helpArticles } from "./helpContent";
import { knowledgeEntries } from "./knowledgeBase";
import { readLocale, useLocaleBridge, writeLocale, type Locale } from "./i18n";
import { logEvent } from "./logging";
import { defaultOptions, readOptions, type SessionOptions } from "./sessionOptions";
import {
  UI_THEMES,
  applyUiTheme,
  readUiTheme,
  themeMeta,
  writeUiTheme,
  type UiThemeKey,
} from "./uiTheme";
// X10-130 按键映射 / 操作回放的纯逻辑层：类型、校验、描述与本机持久化。
import {
  INJECTABLE_KEYCODES,
  clampWaitMs,
  describeAction,
  describeStep,
  isValidCoord,
  isValidDuration,
  isValidKeycode,
  keymapsToJson,
  newLocalId,
  normalizePhysicalKey,
  parseImportedKeymaps,
  parseImportedReplays,
  physicalKeyLabel,
  readKeymaps,
  readRecordPlans,
  readReplays,
  replaysToJson,
  validateReplayScript,
  writeKeymaps,
  writeRecordPlans,
  writeReplays,
  dateKey,
  isRecordPlanDue,
  type KeymapAction,
  type KeymapProfile,
  type RecordPlan,
  type ReplayScript,
  type ReplayStep,
} from "./inputAutomation";
// X10-219：qrcode（minified 后约 60KB+）只在两个配对流程里用到，改为动态 import
// 拆出独立 chunk，首屏不下载、不解析；用到时才按需加载。
import "./App.css";

type DeviceState = "ready" | "unauthorized" | "offline" | "unknown";

type ConnectionKind = "usb" | "wireless";

type ConnectionEndpoint = {
  serial: string;
  kind: ConnectionKind;
  state: DeviceState;
};

type Device = {
  serial: string;
  label: string;
  state: DeviceState;
  // 硬件序列号（ro.serialno）。同一台手机 USB 与无线一致，用于跨连接去重。
  // 仅已授权设备才会带此值；未授权/离线的设备为 null。
  physical_serial: string | null;
  // 该物理设备当前在 adb 中出现的所有通道（USB / 无线可能并存）。
  connections: ConnectionEndpoint[];
};

type AdbCheck = {
  adb_available: boolean;
  scrcpy_available: boolean;
  devices: Device[];
  diagnostic: string | null;
};

type TrustedWirelessDevice = { endpoint: string };
// 最近使用记录只保存在这台电脑上，用户可以逐条移除。last_used_at 是 Unix 秒。
type RecentDevice = { serial: string; label: string; last_used_at: number };
// 无线设备的标识有两类：`ip:port`（含冒号），以及无线调试的 mDNS 发现条目
// （形如 `adb-xxx._adb-tls-connect._tcp`，不含冒号但也不是 USB）。
// 仅用于决定给出哪种恢复动作；与后端 is_wireless_endpoint 保持同一判定。
function looksLikeWirelessEndpoint(serial: string) {
  return serial.includes(":") || serial.includes("._adb-tls") || serial.includes("._tcp");
}
// 通道提示：同一台设备可能同时走 USB 与无线，合并后需让用户看见。
// 仅统计「已就绪」的通道——adb 拔除后可能残留陈旧/offline 条目，
// 若把它算进徽标，会让只用 Wi-Fi 的设备误标成「USB + 无线」。
function connectionLabel(device: Device) {
  const kinds = new Set(
    device.connections
      .filter((connection) => connection.state === "ready")
      .map((connection) => connection.kind)
  );
  if (kinds.has("usb") && kinds.has("wireless")) return "USB + 无线";
  if (kinds.has("wireless")) return "无线";
  if (kinds.has("usb")) return "USB";
  return "";
}

// X10-111（C）：首选通道徽标——本次点「开始镜像」实际会走的通道。
// 后端 dedup 后 device.serial 即首选通道（USB 优先），与后端 is_wireless_endpoint 同口径判定。
export function preferredChannelLabel(device: Device): string {
  return looksLikeWirelessEndpoint(device.serial) ? "首选 无线" : "首选 USB";
}
// X10-111（B）：是否提示「可改用有线」——当前首选是无线、但同组存在 ready 的 USB 端点。
// 返回该 USB 的 serial（供「改用有线」按钮直接以它启动）；不该提示时返回 null。
// 判据全基于 ready 状态：offline 的 USB 不作数（杜绝「USB 休眠被误当成可切」的误判）。
export function suggestedUsbSerial(device: Device): string | null {
  if (!looksLikeWirelessEndpoint(device.serial)) return null; // 首选已是 USB，无需提示
  const usb = device.connections.find(
    (connection) => connection.kind === "usb" && connection.state === "ready"
  );
  return usb ? usb.serial : null;
}
// 同型号多台设备会显示相同名称（如两台 M2104K10AC），追加 -1、-2 后缀便于区分。
// 以设备在列表中的出现顺序统一编号，key 用实际端点 serial。
function buildDisplayLabels(devices: Device[]): Record<string, string> {
  const counts = new Map<string, number>();
  for (const device of devices) {
    counts.set(device.label, (counts.get(device.label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const labels: Record<string, string> = {};
  for (const device of devices) {
    if ((counts.get(device.label) ?? 1) > 1) {
      const index = (seen.get(device.label) ?? 0) + 1;
      seen.set(device.label, index);
      labels[device.serial] = `${device.label} -${index}`;
    } else {
      labels[device.serial] = device.label;
    }
  }
  return labels;
}
// 最近设备按「实际连接序列号」存储；去重后要在合并设备里按硬件序列号或任一通道匹配。
function findConnectedDevice(devices: Device[] | undefined, serial: string): Device | undefined {
  if (!devices) return undefined;
  return devices.find(
    (device) =>
      device.physical_serial === serial ||
      device.serial === serial ||
      device.connections.some((connection) => connection.serial === serial),
  );
}

// X10-84：把「adb serial / 会话 serial / 无线端点」解析成桌面模式偏好的稳定键。
// 有 physical_serial 用它（USB 与无线一致，重连不变）；解析不到则原样返回
// （可能是已下线设备的历史 pref 键，保持可读）。这是 desktopPrefs 全链路唯一的键口径。
export function desktopPrefKeyFor(devices: Device[] | undefined, serial: string | null): string | null {
  if (!serial) return null;
  const device = findConnectedDevice(devices, serial);
  if (device?.physical_serial) return device.physical_serial;
  return normalizeDeviceIdentityKey(serial);
}

// X10-87：把「adb 无线端点 / mDNS 端点」归一化成物理序列号。
// 形态：`adb-<physical>-<随机>._adb-tls-connect._tcp` → `<physical>`；
// `192.168.x.x:port` 这类 ip:port 端点不含物理 id，无法本地归并（留给设备在线时反查）。
// 其他（短物理 id / USB serial / 型号名）原样返回。
export function normalizeDeviceIdentityKey(key: string): string {
  const mdns = key.match(/^adb-([a-z0-9]+)-[a-z0-9]+\._adb-tls-connect\._tcp$/i);
  if (mdns) return mdns[1];
  return key;
}

// X10-88：设备自定义备注。键用稳定 physical_serial（与桌面模式 pref 同口径），
// 无线/USB 端点怎么变都指向同一条备注。空串视为「清除备注」，回落到型号名。
const DEVICE_NICKNAMES_KEY = "mirrordock.deviceNicknames";
export function readDeviceNicknames(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(DEVICE_NICKNAMES_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, string> = {};
    for (const [key, nickname] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nickname === "string" && nickname.trim()) result[key] = nickname.trim();
    }
    return result;
  } catch {
    return {};
  }
}
export function writeDeviceNickname(key: string, nickname: string): Record<string, string> {
  const current = readDeviceNicknames();
  const trimmed = nickname.trim();
  if (trimmed) current[key] = trimmed;
  else delete current[key];
  try { localStorage.setItem(DEVICE_NICKNAMES_KEY, JSON.stringify(current)); } catch { /* 存储不可用时本次会话仍生效 */ }
  return current;
}
// 设备显示名 = 自定义备注 > （同名去重后的）型号标签。备注以 physical_serial 为键。
export function deviceDisplayName(
  device: { serial: string; label: string; physical_serial: string | null },
  nicknames: Record<string, string>,
  fallbackLabel: string,
): string {
  const key = device.physical_serial ?? device.serial;
  return nicknames[key] ?? fallbackLabel;
}
export function relativeTime(seconds: number) {
  if (!seconds) return "使用时间未知";
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return "刚刚使用";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前使用`;  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前使用`;
  const days = Math.floor(diff / 86400);
  return days === 1 ? "昨天使用" : `${days} 天前使用`;
}
type AppError = { code: string; message: string; recovery: string };
// 诊断包：预览内容与导出文件内容一致——不多不少。
export type DiagnosticsEvent = { timestamp_ms: number; kind: string; code: string; detail: string };
export type DiagnosticsPreviewData = { generated_at_ms: number; app_version: string; system: string; scrcpy_available: boolean; events: DiagnosticsEvent[] };
type DiagnosticsReceipt = { path: string; events: number; bytes: number };
export type SessionPhase = "idle" | "unauthorized" | "offline" | "paired" | "connecting" | "streaming" | "failed";
// 进程正在运行不等于首帧已到达；未接入端到端探针前后端只会返回 unknown。
export type FirstFrame = "unknown" | "reached";
export type MirrorSession = { phase: SessionPhase; serial: string | null; first_frame: FirstFrame; error: AppError | null };
// 能力探测的结论用 null 表示"未知"，不得默认成"支持"或"不支持"。
type NoticeLevel = "info" | "limitation";
type CapabilityNotice = { code: string; level: NoticeLevel; title: string; detail: string };
export type DeviceCapabilities = {
  serial: string;
  label: string;
  android_release: string | null;
  sdk: number | null;
  mirroring_supported: boolean | null;
  audio_forwarding_supported: boolean | null;
  notices: CapabilityNotice[];
};
// 锁屏与屏幕状态。后端读不到时会返回 unknown，前端必须原样展示“未知”而不是猜。
type KeyguardState = "locked" | "unlocked" | "unknown";
type ScreenState = "awake" | "asleep" | "unknown";
export type DeviceLockReport = {
  keyguard: KeyguardState;
  secure_lock: boolean | null;
  screen: ScreenState;
  explanation: string;
  recovery: string;
};
export type { SessionOptions } from "./sessionOptions";
// 镜像窗口形态由启动参数决定，运行中无法改写：后端「应用新设置」= 结束旧窗口 + 按新设置重开。
type SessionUpdate = { applied: boolean; note: string | null; session: MirrorSession };
// 最近一次会话的录制文件。active 表示此刻进程是否仍在写这个文件。
type Recording = { file_name: string; path: string; active: boolean };
// X10-170：录屏转 GIF 的结果（本机路径）。
type GifExportReceipt = { file_name: string; path: string; bytes: number };

// C4-01 伴侣 App 配对（POC）：桌面作为 TLS 服务端，二维码携带连接信息
// 与服务器证书 SPKI 指纹，伴侣 App 出带校验后建立加密会话。
type PairingOffer = {
  version: number;
  hosts: string[];
  port: number;
  token: string;
  fingerprint: string;
};
type PairingStatus = {
  phase: "idle" | "listening" | "connected";
  // M4-2 常驻通道：true = 常驻监听中，已配对设备可免扫码直连。
  resident: boolean;
  events: string[];
  offer: PairingOffer | null;
};

// 开发者中心自动发现（mDNS）：手机无线调试页广播的服务。
type WirelessServices = { pairing: string[]; connect: string[] };

// 应用级设置（后端持久化到 app-settings.json）：只影响客户端自身行为
// （窗口、图标、断线自动重连），与镜像会话参数（SessionOptions）严格分开。
export type AppSettingsView = { hide_dock_icon: boolean; auto_reconnect: boolean; recording_dir?: string | null };

// 归一化后端返回的通用设置：布尔给默认、recording_dir 透传（null=用系统默认目录）。
function normalizeAppSettings(s: Partial<AppSettingsView>): AppSettingsView {
  return {
    hide_dock_icon: s.hide_dock_icon === true,
    auto_reconnect: s.auto_reconnect !== false,
    recording_dir: typeof s.recording_dir === "string" && s.recording_dir.length > 0 ? s.recording_dir : null,
  };
}
// 平台判断：只有 macOS 提供「隐藏 Dock 图标」。做成纯函数方便测试。
export function isMacPlatform(userAgent: string): boolean {
  return /Macintosh|Mac OS X/.test(userAgent);
}

// 扫码配对（Android 11+ 无线调试「使用二维码配对设备」）：
// 桌面出码 → 手机扫码 → 手机广播配对服务 → 桌面自动 adb pair / connect。
type QrPairingOffer = { payload: string; service_name: string; pairing_code: string };
type QrPairingProgress = { stage: "waiting" | "pairing" | "paired" | "done" | "ended"; detail: string | null };
export const qrPairingStageCopy: Record<string, string> = {
  waiting: "等待手机扫码",
  pairing: "已发现手机，正在配对",
  paired: "配对成功，正在连接",
  done: "配对并连接完成",
  ended: "已取消",
};

/// 二维码载荷格式：MDP2|主机列表(逗号分隔)|端口|一次性配对码|桌面身份 SPKI SHA-256。
/// 伴侣 App 与桌面侧共享同一约定（见 companion_pairing.rs 模块注释）。
/// MDP2 起：指纹对应桌面长期身份（重连免扫码），配对后设备进入互信台账。
export function pairingPayload(offer: Pick<PairingOffer, "hosts" | "port" | "token" | "fingerprint">): string {
  return `MDP2|${offer.hosts.join(",")}|${offer.port}|${offer.token}|${offer.fingerprint}`;
}
/// 已配对伴侣设备（桌面互信台账条目，M4-1）。
export type PairedCompanion = { pairing_id: string; model: string; pubkey_hex: string; added_at: number; last_seen: number };

// 本地权益状态：无账户、无激活服务器，后端验签后回传。edition 只有 free/pro。
export type EntitlementView = { edition: string; key_id: string | null; expires_at: number | null };
export function editionLabel(edition: string | undefined | null) {
  return edition === "pro" ? "专业版" : edition === "free" ? "免费版" : "版本未知";
}
export function isProEdition(edition: string | undefined | null) {
  return edition === "pro";
}
export function expiryText(expiresAt: number | null) {
  if (!expiresAt) return "永久有效";
  return `有效期至 ${new Date(expiresAt * 1000).toLocaleDateString()}`;
}
// 截图结果。后端只回文件名、路径与字节数，不回传任何像素数据。
type Screenshot = { file_name: string; path: string; bytes: number };
// 与截图共用同一回执形状：发送时 path 是手机上的路径，取回时是本机路径。
type TransferReceipt = { file_name: string; path: string; bytes: number };
// X10-166 文件管理：`list_phone_dir` 返回的目录条目（与 Rust PhoneDirEntry 一一对应）。
type PhoneDirEntry = { name: string; kind: "dir" | "file"; size: number; modified: number };
// 文件管理起始目录：公共存储根（`/sdcard` 是 `/storage/emulated/0` 的符号链接，走规范根）。
const PHONE_FM_ROOT = "/storage/emulated/0";

/** X10-66 通知镜像一期：手机转来的通知（内容只在内存，不落盘）。
 * `key`/`replyable` 由 0.2.5+ 伴侣端提供：只有 replyable=true（通知自带
 * RemoteInput 回复动作）时才显示快捷回复框（X10-69）。 */
export type PhoneNotification = {
  pkg: string;
  app: string;
  title: string;
  text: string;
  posted: number;
  key?: string;
  replyable?: boolean;
};

/** P0-1：从通知正文保守提取一次性验证码。
 * 只在出现明确的验证码语境（中文「验证码/校验码/动态码/一次性密码」或英文
 * verification code / OTP）且其后 12 个字符内紧跟 4~8 位数字时才识别；
 * 金额、手机号、订单号、普通数字串不会被误判为验证码。 */
export function verificationCode(text: string): string | null {
  if (!text) return null;
  const match = /(?:验证码|校验码|动态码|一次性密码|verification\s*code|one[-\s]?time\s*(?:code|password)|\botp\b)[^\d\n]{0,12}(\d{4,8})(?!\d)/i.exec(text);
  return match ? match[1] : null;
}

/** P0-1：复制验证码到系统剪贴板。优先 Web API，失败走 Rust 系统工具兜底。
 * 返回成功与否；调用方提示语不得包含验证码明文。 */
async function copyCodeToClipboard(code: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
      return true;
    }
  } catch {
    // WebView 可能禁用 Web API，继续走 Rust 兜底。
  }
  try {
    return await invoke<boolean>("copy_text_to_clipboard", { text: code });
  } catch {
    return false;
  }
}

/** 通知时间展示：当天的只显示时刻，跨天带日期。posted 缺失/非法时不渲染 1970 年时间。 */
export function notificationTime(posted: number, now: number = Date.now()): string {
  if (!Number.isFinite(posted) || posted <= 0) return "";
  const date = new Date(posted);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? hm : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}

/**
 * 通知去重身份：伴侣重连或通道重复推送时，同一条通知可能多次到达。
 * 有后端 key 时以 key 为准；无 key 的旧通道用 包名+时间+标题 组合兜底。
 */
export function notificationIdentity(n: PhoneNotification): string {
  return n.key ? `key:${n.key}` : `noid:${n.pkg}:${n.posted}:${n.title}`;
}
// 安装 APK 的回执：summary 是后端把 adb 结论解析后的可读结果。
type ApkInstallReceipt = { file_name: string; bytes: number; summary: string };

// X10-129 批量安装队列里的一项；status 反映 adb 的真实结论，不做乐观假状态。
type BatchApkItem = {
  name: string;
  path: string;
  status: "pending" | "installing" | "done" | "failed";
  message?: string;
};

// X10-161 相册媒体库：来自 Android MediaStore 的真实记录（图片 + 视频）。
type GalleryMedia = {
  id: string;
  name: string;
  path: string;
  kind: "image" | "video";
  dateAdded: number;
  size: number;
};
type GalleryFilter = "all" | "image" | "video";
// X10-162 预览回执：本机应用缓存路径，只供 asset:// 显示，不作为用户取回文件。
type GalleryPreview = { path: string; kind: string };

// X10-184 灯箱兜底：图片解码失败（0 字节 / 损坏文件）时替换成提示图，不显示 broken 图标。
const GALLERY_PLACEHOLDER_SVG =
  "data:image/svg+xml;charset=utf-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#eef2f7"/><text x="320" y="236" text-anchor="middle" font-size="18" fill="#8a94a6">无法预览</text><text x="320" y="266" text-anchor="middle" font-size="14" fill="#a6afbd">文件可能为空或已损坏</text></svg>'
  );

// X10-187 投屏演示文稿：本机演示文件（图片/PDF）列表，只存本地路径，不上传。
export type DeckSlide = { path: string; name: string };
const DECK_STORAGE_KEY = "mirrordock.deckSlides";
const DECK_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"];

export function readDeckSlides(): DeckSlide[] {
  try {
    const value = JSON.parse(localStorage.getItem(DECK_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is DeckSlide => Boolean(item && typeof item.path === "string" && typeof item.name === "string"))
      .slice(0, 200);
  } catch {
    return [];
  }
}

export function writeDeckSlides(slides: DeckSlide[]): void {
  try { localStorage.setItem(DECK_STORAGE_KEY, JSON.stringify(slides)); } catch { /* 存储失败不阻断演示 */ }
}

/** 扩展名是否属于演示文稿白名单（图片/PDF）。 */
export function isDeckSlidePath(path: string): boolean {
  const ext = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
  return DECK_EXTENSIONS.includes(ext);
}

// X10-189 阶段2：镜像窗口 overlay（激光笔/白板）与多屏排版的类型与纯函数。
/** 与 Rust 侧 window_locate::Rect 对齐的窗口几何。 */
export interface MirrorWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** list_mirror_windows / get_mirror_window_geometry 返回的窗口视图。 */
export interface MirrorWindowView {
  serial: string;
  window_id: number;
  owner_pid: number;
  title: string;
  bounds: MirrorWindowBounds;
}
/** 把可能含 `:`（无线端点）的序列号净化成合法 Tauri 窗口 label。 */
export function sanitizeWindowLabel(serial: string): string {
  return serial.replace(/[^A-Za-z0-9_-]/g, "-");
}
export { readOptions } from "./sessionOptions";

// X10-71：桌面模式是设备级能力——多台设备不会都开桌面模式，「桌面模式开关 +
// 虚拟屏启动的应用」按设备单独保存（localStorage），其余设置仍是全局一份。
// 手机序列号（无线端点）在重连后可能变化，此时按新端点重新设置即可。
export type DeviceApp = { package: string; name: string };
// X10-167：导出 APK 的回执（Rust `export_apk`）。一个应用可能是 split APK，
// files 是导出目录里的一个或多个文件，dir 是本机保存目录。
type ApkExportFile = { name: string; path: string; bytes: number };
type ApkExportReceipt = { package: string; dir: string; files: ApkExportFile[]; total_bytes: number };

/** X10-136 电池与存储摘要：字段可缺失（后端读不到就返回 null，不猜默认值）。 */
export type DevicePowerStorage = {
  battery_level: number | null;
  charging: boolean | null;
  temperature: number | null;
  storage_total: string | null;
  storage_free: string | null;
};
// X10-168：设备控制（亮度/音量读取）与性能快照。字段可缺失，读不到如实 null。
export type DeviceDisplaySettings = { brightness: number | null; volume: number | null };
export type DevicePerformance = {
  cpu_percent: number | null;
  mem_total_mb: number | null;
  mem_avail_mb: number | null;
  temperature: number | null;
};
// X10-169：存储分析（存储卷摘要 + 顶层目录占用）与手机文件搜索结果。
export type StorageTopDir = { name: string; bytes: number; human: string };
export type StorageAnalysis = {
  total: string | null;
  free: string | null;
  used: string | null;
  top_dirs: StorageTopDir[];
};
// X10-181：设备信息整页快照——一次后端命令读齐电源/存储、亮度/音量、性能、存储分析。
// 各节字段可缺失，读不到如实 null / 空，不猜默认值。
export type DeviceInfoSnapshot = {
  power: DevicePowerStorage;
  display: DeviceDisplaySettings;
  performance: DevicePerformance;
  storage: StorageAnalysis;
};
export type PhoneSearchResult = { path: string; name: string; bytes: number };
export type DesktopPref = { desktop_mode: boolean; desktop_app: string | null };

// 把某台设备的桌面模式偏好叠加到全局设置上：仅覆盖桌面模式相关字段，并维持
// 与「后置摄像头画面」的互斥（开桌面模式时摄像头源强制关闭）。
export function composeOptionsWithDesktop(options: SessionOptions, pref: DesktopPref | null): SessionOptions {
  if (!pref) return options;
  return {
    ...options,
    desktop_mode: pref.desktop_mode,
    // 桌面模式关闭时不下发 desktop_app，避免遗留包名触发后端白名单校验失败。
    desktop_app: pref.desktop_mode ? pref.desktop_app : null,
    camera_source: pref.desktop_mode ? false : options.camera_source,
  };
}

// X10-71 + X10-72：桌面模式是设备级能力。旧的实现只在「两台以上设备正在镜像」
// 时才渲染设备选择器，单设备 / 未镜像时读写落到全局 options —— 功能存在但用户
// 看不见、也无法在未镜像时按设备预配。这里把候选设备的构建提成纯函数：
//
// 候选来源（去重、按 adb 顺序稳定输出）：
//   1. 当前 adb 设备列表（ready / unauthorized / offline 全部列出，让用户能提前配置）
//   2. 正在镜像或连接的会话设备（可能已从 adb 列表消失）
//   3. 已有桌面模式偏好的设备（历史配置，不能因为设备不在列表里就丢掉入口）
//
// 无线端点（192.168.x.x:port）重连后会变，调用方需按 physical_serial 归并，
// 归并后取当前活跃端点作为 key。
export type DesktopPrefDevice = {
  serial: string;
  label: string;
  state: DeviceState;
  /** 该设备是否正在镜像/连接 */
  streaming: boolean;
  /** 该设备是否已有独立的桌面模式配置（用于列表上的"已配置"标记） */
  configured: boolean;
  /**
   * 桌面模式偏好的稳定键（X10-84）：physical_serial（ro.serialno），USB 与无线一致。
   * 无线端点（ip:port / adb-xxx._adb-tls-connect._tcp）重连后会变，绝不能当 pref 键；
   * 没有 physical_serial（未授权/离线残留）时退回 serial。
   */
  pref_key: string;
};

export function buildDesktopPrefDevices(input: {
  adbDevices: Device[];
  labels?: Record<string, string>;
  sessionSerials?: string[];
  prefs?: Record<string, DesktopPref>;
}): DesktopPrefDevice[] {
  const { adbDevices, labels = {}, sessionSerials = [], prefs = {} } = input;
  // 物理序列号 → 当前端点：同一台手机的 USB/无线端点归并，避免出现两行。
  const byPhysical = new Map<string, Device>();
  const bySerial = new Map<string, Device>();
  for (const device of adbDevices) {
    bySerial.set(device.serial, device);
    const key = device.physical_serial ?? device.serial;
    const existing = byPhysical.get(key);
    // 已存在的通道不覆盖：ready 优先于其它状态，保证列表首行是能连的那条。
    if (!existing || (existing.state !== "ready" && device.state === "ready")) {
      byPhysical.set(key, device);
    }
  }
  // 会话设备但已不在 adb 列表（设备断开、序列号变更）也要给入口，否则用户无法
  // 找到并清理它的桌面模式设置。
  for (const serial of sessionSerials) {
    if (bySerial.has(serial)) continue;
    const key = prefs[serial] ? serial : serial;
    if (byPhysical.has(key)) continue;
    byPhysical.set(key, {
      serial,
      label: labels[serial] ?? serial,
      state: "offline",
      physical_serial: null,
      connections: [],
    });
  }
  // 已有偏好的设备若不在 adb 列表也补进来（配置持久化在本地，设备可能长期未插）。
  // X10-87：pref 键先归一化——同一物理设备的 mDNS 端点/短物理 id 归并为一行，
  // 避免「adb-xxx-..._tcp」和「xxx」并列出现两条（用户实测一台设备显示多条）。
  for (const serial of Object.keys(prefs)) {
    const normalizedKey = normalizeDeviceIdentityKey(serial);
    if (bySerial.has(normalizedKey)) continue;
    if (byPhysical.has(normalizedKey)) continue;
    byPhysical.set(normalizedKey, {
      serial: normalizedKey,
      label: labels[normalizedKey] ?? labels[serial] ?? normalizedKey,
      state: "offline",
      physical_serial: normalizedKey,
      connections: [],
    });
  }
  const sessionSet = new Set(sessionSerials);
  return [...byPhysical.values()].map((device) => {
    // X10-84：pref 键一律用稳定 physical_serial；没有它才退回当前 serial。
    // 无线端点会变，若用 serial 当键，启动时（adb serial）与设置时（归并键）
    // 会对不上，desktop_app 丢失、--start-app 不下发（用户实测白屏根因）。
    const prefKey = device.physical_serial ?? device.serial;
    return {
      serial: device.serial,
      label: labels[device.serial] ?? device.label,
      state: device.state,
      streaming: sessionSet.has(device.serial) || device.connections.some((c) => sessionSet.has(c.serial)),
      configured: Boolean(prefs[prefKey]),
      pref_key: prefKey,
    };
  });
}

export function readDesktopPrefs(): Record<string, DesktopPref> {
  try {
    const value = JSON.parse(localStorage.getItem("mirrordock.desktopPrefs") ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const prefs: Record<string, DesktopPref> = {};
    for (const [serial, pref] of Object.entries(value as Record<string, unknown>)) {
      if (!pref || typeof pref !== "object") continue;
      const candidate = pref as Record<string, unknown>;
      if (typeof candidate.desktop_mode !== "boolean") continue;
      prefs[serial] = {
        desktop_mode: candidate.desktop_mode,
        desktop_app: typeof candidate.desktop_app === "string" && candidate.desktop_app.trim() ? candidate.desktop_app.trim() : null,
      };
    }
    return prefs;
  } catch {
    return {};
  }
}

// 会话进行中可用的系统级快捷键（B-快捷键）。镜像窗口聚焦时只有全局快捷键能
// 收到按键；CommandOrControl 在 Windows/Linux 是 Ctrl、macOS 是 ⌘。
// 组合可由用户在设置页自定义，默认值与 ToDesk 类工具的习惯一致。
export type ShortcutSettings = { screenshot: string; record: string; rotate: string };
export const defaultShortcuts: ShortcutSettings = {
  screenshot: "CommandOrControl+Alt+S",
  record: "CommandOrControl+Alt+R",
  rotate: "CommandOrControl+Alt+D",
};
const shortcutModifiers = new Set(["CommandOrControl", "Command", "Cmd", "Control", "Ctrl", "Alt", "Option", "Meta", "Super", "Shift"]);
// 合法组合 = 至少一个修饰键 + 一个非修饰键（避免单键全局抢占）。大小写不敏感。
export function isValidShortcut(combo: string): boolean {
  const parts = combo.trim().split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const keys = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return keys.some((key) => shortcutModifiers.has(key)) && keys.some((key) => !shortcutModifiers.has(key));
}
const SHORTCUT_ACTIONS = ["screenshot", "record", "rotate"] as const;
export function readShortcuts(): ShortcutSettings {
  const fallback = { ...defaultShortcuts };
  try {
    const value = JSON.parse(localStorage.getItem("mirrordock.shortcuts") ?? "null");
    if (value && typeof value === "object") {
      for (const action of SHORTCUT_ACTIONS) {
        const combo = (value as Record<string, unknown>)[action];
        if (typeof combo === "string" && isValidShortcut(combo)) fallback[action] = combo.trim();
      }
    }
  } catch { /* 本地设置不可用时用默认组合。 */ }
  return fallback;
}
export function sessionShortcutKeys(settings: ShortcutSettings = readShortcuts()): string[] {
  return [settings.screenshot, settings.record, settings.rotate];
}

// 截图与录像的文件名都按**本机时间**生成（后端不猜时区），随后由后端按 ASCII 白名单
// 严格校验。只使用数字与短横线，任何路径分隔符都不会出现在这里。
function localTimestamp(now: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}`;
}

export function screenshotFileName(now: Date) {
  return `MirrorDock-${localTimestamp(now)}.png`;
}

/** 多设备批量截图的文件名：同一秒内多台设备不会互相覆盖，序列号拼进文件名。 */
export function screenshotFileNameForDevice(now: Date, serial: string) {
  // 序列号可能是无线地址（含冒号、点），只保留文件名白名单字符，其余换成短横线。
  const tag = serial.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.\.+/g, ".");
  return `MirrorDock-${localTimestamp(now)}-${tag}.png`;
}

export function recordingFileName(now: Date) {
  return `MirrorDock-${localTimestamp(now)}.mp4`;
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 文件发送区只返回文件名：类型由扩展名判断，不猜测或虚构文件大小。 */
export function fileTypeLabel(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "apk" || ext === "xapk" || ext === "apks") return "安装包";
  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "bmp"].includes(ext)) return "图片";
  if (["mp4", "mov", "mkv", "avi", "webm"].includes(ext)) return "视频";
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "压缩包";
  if (["pdf", "doc", "docx", "txt", "md", "xls", "xlsx", "ppt", "pptx"].includes(ext)) return "文档";
  if (["mp3", "wav", "flac", "m4a", "aac"].includes(ext)) return "音频";
  return ext ? `${ext.toUpperCase()} 文件` : "文件";
}

function galleryMediaDirectory(item: GalleryMedia) {
  return item.path.split("/").slice(-2, -1)[0] || "公共存储";
}

function galleryMediaDate(item: GalleryMedia) {
  if (!item.dateAdded) return null;
  const date = new Date(item.dateAdded * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

function galleryMediaSubtitle(item: GalleryMedia) {
  return [galleryMediaDirectory(item), galleryMediaDate(item)].filter(Boolean).join(" · ");
}

export function appInitial(name: string, packageName: string) {
  const value = (name || packageName).trim();
  return Array.from(value)[0]?.toUpperCase() || "A";
}

/** 业务页统一面板：标题/说明在左，真实操作在右，内容与页脚保持同一结构。 */
function WorkspacePanel({
  title,
  hint,
  actions,
  footer,
  children,
  className = "",
  bodyClassName = "",
}: {
  title: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={`card workspace-panel ${className}`}>
      <div className="section-head workspace-panel-head">
        <div className="workspace-panel-heading">
          <h2>{title}</h2>
          {hint && <p>{hint}</p>}
        </div>
        {actions && <div className="workspace-panel-actions">{actions}</div>}
      </div>
      <div className={`workspace-panel-body ${bodyClassName}`}>{children}</div>
      {footer && <div className="workspace-panel-footer">{footer}</div>}
    </section>
  );
}

// X10-180 存储分析环形图：把「顶层目录占用」渲染成 SVG 圆环（donut）。
// 纯展示组件：输入 top_dirs（含 bytes），输出分段圆环 + 图例 + 中心摘要。
// 分段以「所有已列目录字节和」为基准，避免与 df 的 used 口径不一致造成圆环缺口或超圈。
export const STORAGE_DONUT_PALETTE = [
  "var(--donut-1)", "var(--donut-2)", "var(--donut-3)", "var(--donut-4)",
  "var(--donut-5)", "var(--donut-6)", "var(--donut-7)", "var(--donut-8)",
];

export function storageDonutSegments(dirs: StorageTopDir[]) {
  const sum = dirs.reduce((acc, dir) => acc + dir.bytes, 0);
  if (sum <= 0) return { sum: 0, segments: [] as { dir: StorageTopDir; frac: number; len: number; offset: number; color: string }[] };
  // X10-184：饼图放大（168 → 232）作为视觉主角，右侧列表限高滚动。
  const SIZE = 232;
  const STROKE = 24;
  const R = (SIZE - STROKE) / 2;
  const C = 2 * Math.PI * R;
  let offset = 0;
  const segments = dirs.map((dir, i) => {
    const frac = dir.bytes / sum;
    const len = frac * C;
    const seg = { dir, frac, len, offset, color: STORAGE_DONUT_PALETTE[i % STORAGE_DONUT_PALETTE.length] };
    offset += len;
    return seg;
  });
  return { sum, segments };
}

function StorageDonut({ analysis }: { analysis: StorageAnalysis }) {
  const dirs = analysis.top_dirs ?? [];
  const { sum, segments } = storageDonutSegments(dirs);
  if (!sum || !segments.length) return null;
  // X10-184：与 storageDonutSegments 的 SIZE/STROKE 保持一致（弧长计算依赖同组数值）。
  const SIZE = 232;
  const STROKE = 24;
  const R = (SIZE - STROKE) / 2;
  const C = 2 * Math.PI * R;
  const center = SIZE / 2;
  return (
    <div className="storage-donut-wrap">
      <svg
        className="storage-donut"
        width={SIZE}
        height={SIZE}
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        role="img"
        aria-label="存储目录占用环形图"
      >
        {/* 底环 */}
        <circle cx={center} cy={center} r={R} fill="none" stroke="var(--surface-2)" strokeWidth={STROKE} />
        {segments.map((seg) => (
          <circle
            key={seg.dir.name}
            cx={center}
            cy={center}
            r={R}
            fill="none"
            stroke={seg.color}
            strokeWidth={STROKE}
            strokeDasharray={`${seg.len} ${C - seg.len}`}
            strokeDashoffset={-seg.offset}
            transform={`rotate(-90 ${center} ${center})`}
          >
            <title>{`${seg.dir.name}：${seg.dir.human}（${Math.round(seg.frac * 100)}%）`}</title>
          </circle>
        ))}
        <text className="storage-donut-center" x={center} y={center - 2} textAnchor="middle">
          {analysis.used ?? ""}
        </text>
        <text className="storage-donut-center-label" x={center} y={center + 18} textAnchor="middle">
          已用
        </text>
      </svg>
      <div className="storage-legend">
        {segments.map((seg) => (
          <div className="storage-legend-row" key={seg.dir.name}>
            <span className="storage-legend-dot" style={{ background: seg.color }} aria-hidden="true" />
            <span className="storage-legend-name" title={seg.dir.name}>{seg.dir.name}</span>
            <span className="storage-legend-size">{seg.dir.human}</span>
            <span className="storage-legend-pct">{Math.round(seg.frac * 100)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// X10-180 骨架屏：数据加载时的 shimmer 占位，让页面「先见骨架、再填内容」，
// 避免打开即显示「未读取/读取中…」再跳变。纯展示，无交互、无 aria 语义负担。
function Skeleton({ width, height, className, radius }: { width?: number | string; height?: number | string; className?: string; radius?: number | string }) {
  return (
    <span
      className={`skeleton${className ? ` ${className}` : ""}`}
      style={{ width: width ?? "100%", height: height ?? "14px", borderRadius: radius ?? "6px" }}
      aria-hidden="true"
    />
  );
}

/** 亮度/音量滑条（X10-181）：保留原生 range 的无障碍与键盘行为，
    用自定义轨道 + 填充段 + 圆形滑块替换浏览器默认的「原始」样式。
    已填充比例通过 `--p` 变量驱动轨道渐变，滑块是白底描边圆点。 */
function DeviceSlider({
  label,
  icon,
  value,
  max,
  disabled,
  ariaLabel,
  onChange,
  displayValue,
}: {
  label: string;
  icon: ReactNode;
  value: number;
  max: number;
  disabled: boolean;
  ariaLabel: string;
  onChange: (value: number) => void;
  displayValue: string;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : 0;
  return (
    <div className={`device-control-row${disabled ? " is-disabled" : ""}`}>
      <span className="device-control-label" title={label}>
        <span className="device-control-icon" aria-hidden="true">{icon}</span>
        {label}
      </span>
      <div className="device-slider">
        <input
          type="range"
          min={0}
          max={max}
          step={1}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(Number(event.target.value))}
          aria-label={ariaLabel}
          style={{ "--p": `${pct}%` } as CSSProperties}
        />
      </div>
      <span className="device-control-value">{displayValue}</span>
    </div>
  );
}

/** 亮度图标：太阳轮廓（16 视口，随文字色）。 */
function BrightnessIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

/** 音量图标：喇叭轮廓（16 视口，随文字色）。 */
function VolumeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5 6 9H2v6h4l5 4z" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
    </svg>
  );
}

export function lockSummary(report: DeviceLockReport) {
  const keyguard =
    report.keyguard === "locked"
      ? report.secure_lock === true
        ? "已锁屏（需要解锁凭据）"
        : "锁屏中"
      : report.keyguard === "unlocked"
        ? "已解锁"
        : "锁屏状态未知";
  const screen = report.screen === "awake" ? "屏幕已点亮" : report.screen === "asleep" ? "屏幕已关闭" : "屏幕状态未知";
  return `${keyguard} · ${screen}`;
}

/** 设备卡上的锁屏便签（X10-33）：短语级，替代原先的整块锁屏状态面板。 */
export function lockTag(report: DeviceLockReport): string {
  const keyguard =
    report.keyguard === "locked"
      ? report.secure_lock === true
        ? "安全锁屏"
        : "已锁屏"
      : report.keyguard === "unlocked"
        ? "已解锁"
        : "锁屏未知";
  const screen = report.screen === "awake" ? "亮屏" : report.screen === "asleep" ? "熄屏" : "屏幕未知";
  return `${keyguard} · ${screen}`;
}

export function errorMessage(error: unknown, fallback: string) {
  if (typeof error === "object" && error !== null && "message" in error && "recovery" in error) {
    const detail = error as AppError;
    return `${detail.message} ${detail.recovery}`;
  }
  return typeof error === "string" ? error : fallback;
}

export function sessionErrorText(session: MirrorSession, fallback: string) {
  return session.error ? `${session.error.message} ${session.error.recovery}` : fallback;
}

export function supportText(value: boolean | null, yes: string, no: string, unknown: string) {
  return value === true ? yes : value === false ? no : unknown;
}

export function capabilitySummary(capabilities: DeviceCapabilities) {
  const system = capabilities.android_release
    ? `Android ${capabilities.android_release}`
    : "系统版本未知";
  const mirror = supportText(
    capabilities.mirroring_supported,
    "画面可以镜像到电脑",
    "系统较旧，画面镜像可能不稳定",
    "画面能否镜像还无法确认",
  );
  const audio = supportText(
    capabilities.audio_forwarding_supported,
    "手机声音会一起传到电脑",
    "手机声音无法传到电脑",
    "手机声音能否转发还无法确认",
  );
  return `${capabilities.label}（${system}）：${mirror}，${audio}。`;
}

/** X10-162：把设备名（用户数据）与可翻译短语拆开渲染，避免整段漏翻或篡改设备名。 */
export function capabilitySummaryParts(capabilities: DeviceCapabilities) {
  const system = capabilities.android_release
    ? `Android ${capabilities.android_release}`
    : "系统版本未知";
  const mirror = supportText(
    capabilities.mirroring_supported,
    "画面可以镜像到电脑",
    "系统较旧，画面镜像可能不稳定",
    "画面能否镜像还无法确认",
  );
  const audio = supportText(
    capabilities.audio_forwarding_supported,
    "手机声音会一起传到电脑",
    "手机声音无法传到电脑",
    "手机声音能否转发还无法确认",
  );
  return [capabilities.label, system, mirror, audio] as const;
}

export function sessionStatus(session: MirrorSession): string | null {
  switch (session.phase) {
    case "idle":
      return null;
    case "connecting":
      return "正在启动镜像窗口…";
    case "streaming":
      return session.first_frame === "reached"
        ? "镜像正在运行。关闭镜像窗口即可结束本次会话。"
        : "画面正在启动…若几秒后仍未出现，请检查手机屏幕是否亮起并确认授权。";
    case "unauthorized":
      return sessionErrorText(session, "手机尚未允许这台电脑进行调试，请解锁手机后重新允许。");
    case "offline":
      return sessionErrorText(session, "手机当前处于离线状态，请重新插拔数据线或重新连接无线调试。");
    case "paired":
      return "无线设备已配对并连接，可以开始镜像。";
    case "failed":
      return sessionErrorText(session, "镜像会话失败，请重新检查连接后再试。");
  }
}

const stateCopy: Record<DeviceState, { label: string; detail: string }> = {
  ready: { label: "可以开始镜像", detail: "手机已授权这台电脑。" },
  unauthorized: {
    label: "等待手机确认",
    detail: "请解锁手机，然后在“允许 USB 调试吗？”提示中选择允许。",
  },
  offline: {
    label: "连接暂不可用",
    detail: "请拔下数据线后重新连接，保持手机解锁。",
  },
  unknown: {
    label: "需要检查连接",
    detail: "请检查数据线和手机上的 USB 连接模式。",
  },
};

// X10-150：设备中心「常用工具」六宫格——全部是既存真实视图的跳转入口，没有假能力。
const HOME_TOOLS: { view: AssistantViewKey | "clipboard"; title: string; hint: string; icon: string; tone: string }[] = [
  { view: "files", title: "文件传输", hint: "拖入或选择文件", icon: "M12 16V4m-4 4 4-4 4 4M5 20h14", tone: "c2" },
  { view: "shot", title: "截图", hint: "保存到本机", icon: "M4 7h3l1.5-2h7L17 7h3v12H4zM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z", tone: "c1" },
  { view: "record", title: "录像", hint: "MP4 · 本机保存", icon: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", tone: "c3" },
  { view: "clipboard", title: "剪贴板", hint: "仅点击时读取或发送", icon: "M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3M9 3h6v4H9zM8 12h8M8 16h5", tone: "c4" },
  { view: "album", title: "相册", hint: "按日期浏览并取回", icon: "M4 5h16v14H4zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM4 17l5-5 4 4 3-3 4 4", tone: "c5" },
  { view: "install", title: "批量安装", hint: "支持 APK 队列", icon: "M12 3v12M7 10l5 5 5-5M4 21h16", tone: "c6" },
  { view: "apps", title: "应用管理", hint: "启动 / 导出 / 卸载", icon: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z", tone: "c3" },
  { view: "notify", title: "通知中心", hint: "授权后实时镜像", icon: "M6 9a6 6 0 1 1 12 0c0 5 2 5 2 6H4c0-1 2-1 2-6zM10 19h4", tone: "c5" },
];

// Aurora v3.2：主导航只保留四个高频目的地；完整 20 个真实视图在「全部功能」
// 与功能覆盖索引中仍可直达，不能因为信息架构合并而删除业务入口。
const AURORA_NAV_GROUPS: { name: string; ids: AssistantViewKey[] }[] = [
  { name: "工作区", ids: ["home", "files", "apps", "notify"] },
  { name: "更多能力", ids: ["present"] },
  { name: "系统", ids: ["settings", "help"] },
];

const AURORA_TOOL_VIEWS: AssistantViewKey[] = ["shot", "record", "present", "schedule", "replay", "multi", "mirror"];

const AURORA_NAV_LABELS: Partial<Record<AssistantViewKey, string>> = {
  home: "设备中心",
  files: "文件中心",
  apps: "应用与安装",
  present: "工具箱",
  help: "帮助与诊断",
};

type WorkspaceTabItem = { id: string; label: string; count?: number };

function WorkspaceTabBar({
  label,
  items,
  active,
  onSelect,
}: {
  label: string;
  items: WorkspaceTabItem[];
  active: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="workspace-subnav" role="tablist" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          className={`tab${active === item.id ? " active" : ""}`}
          aria-selected={active === item.id}
          tabIndex={active === item.id ? 0 : -1}
          onClick={() => onSelect(item.id)}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
            const index = tabs.indexOf(event.currentTarget);
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
            tabs[next]?.focus();
            tabs[next]?.click();
          }}
        >
          {item.label}
          {typeof item.count === "number" && <span className="tab-count">{item.count}</span>}
        </button>
      ))}
    </div>
  );
}

function auroraPrimaryView(view: AssistantViewKey): AssistantViewKey {
  if (view === "connect" || view === "info" || view === "multi") return "home";
  if (view === "fileman" || view === "album") return "files";
  if (view === "install") return "apps";
  if (["mirror", "present", "keymap", "schedule", "replay", "shot", "record"].includes(view)) return "present";
  return view;
}

// X10-150：设备中心「最近任务」——本应用运行期间真实执行过的操作记录，
// 只保留最近 8 条、不持久化。没有发生过的操作绝不会出现在这里。
type RecentTask = { id: number; title: string; status: "done" | "failed" | "active"; time: string };

// 左侧导航（参照 ToDesk / UU 远程的分栏布局）。每个面板都常驻渲染、由 CSS
// 控制显隐：切换导航不销毁任何状态（输入框内容、上传结果都不丢）。
type TabKey = "home" | "wireless" | "settings" | "help";
type ConnectMode = "usb" | "wireless" | "companion";
const LEGACY_VIEWS = new Set<AssistantViewKey>(["home", "connect", "settings", "help"]);

// X10-144：设置中心二级分组导航。每一项对应一个既存设置卡；卡片 DOM 与事件
// 绑定保持原样，只由 CSS 控制显隐——切换分组不丢输入内容、不卸载任何控件。
// 铁律：新版本必须保留设置中心的全部真实设置项，不允许用演示开关替换。
type SettingsGroupKey = "appearance" | "general" | "mirror" | "desktop" | "shortcuts" | "license" | "about" | "logs";
// X10-157：图标对齐预览 settings-nav（i-sun/i-set/i-mirror/i-phone/i-keyboard/i-shield/i-info）。
const SETTINGS_GROUPS: { key: SettingsGroupKey; label: string; note: string; icon: string }[] = [
  { key: "appearance", label: "外观主题", note: "5 套本机主题", icon: "M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8ZM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19" },
  { key: "general", label: "通用", note: "启动 / 重连 / 停靠", icon: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h13M16 4a2 2 0 1 0 0 4 2 2 0 1 0 0-4ZM10 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4ZM19 16a2 2 0 1 0 0 4 2 2 0 1 0 0-4Z" },
  { key: "mirror", label: "镜像窗口", note: "画质 / 帧率 / 输入 / 录制", icon: "M4 5h16v13H4ZM8 21h8M12 18v3M10 9l4 2.5-4 2.5Z" },
  { key: "desktop", label: "设备与桌面模式", note: "每设备独立配置", icon: "M7 4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2ZM11 18h2" },
  { key: "shortcuts", label: "全局快捷键", note: "截图 / 录制 / 旋转", icon: "M3 7h18v10H3ZM6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6" },
  { key: "license", label: "版本与授权", note: "专业版离线激活", icon: "M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6ZM9 12l2 2 4-4" },
  { key: "about", label: "关于 MirrorDock", note: "版本 / 许可 / 更新", icon: "M12 11v5M12 8h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" },
  // X10-175：运行日志——诊断信息落本机日志文件，供复现「功能失效」后导出定位。
  { key: "logs", label: "运行日志", note: "诊断 / 导出", icon: "M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h4" },
];

const SETTINGS_SEARCH_ALIASES: Record<SettingsGroupKey, string> = {
  appearance: "主题 外观 深色 浅色 Aurora",
  general: "开机 自启 托盘 Dock 关闭 重连 自动重连 截图目录 录像目录",
  mirror: "音频 声音 麦克风 UHID 键盘 画质 帧率 编码 摄像头 触摸 只读 剪贴板 唤醒 全屏 置顶 录制",
  desktop: "虚拟屏 桌面模式 启动应用 display 恢复桌面",
  shortcuts: "快捷键 截图 录制 旋转 组合键",
  license: "Pro 专业版 激活 许可证 离线 授权 到期 撤销",
  about: "版本 更新 GitHub 官网 SBOM 许可 第三方",
  logs: "日志 诊断 脱敏 导出 预览 错误",
};

function settingsGroupMatchesQuery(group: (typeof SETTINGS_GROUPS)[number], query: string) {
  const needle = query.trim().toLowerCase();
  return !needle || `${group.label} ${group.note} ${SETTINGS_SEARCH_ALIASES[group.key]}`.toLowerCase().includes(needle);
}

// 顶栏主题菜单的小色点：取各主题的签名色（重设计 v2.5）。
const THEME_DOT: Record<UiThemeKey, string> = {
  a: "#4a7cf3",
  b: "#101216",
  c: "#7a5cf0",
  d: "#ffffff",
  e: "#8fb4ff",
};

// 页头过滤只服务通用数据表；应用、相册、通知与文件管理使用各自区域内的搜索。
const FILTERABLE_VIEWS = new Set<AssistantViewKey>([
  "multi", "keymap", "schedule", "install",
]);

// Context Panel（右栏）只在设备相关的视图渲染（重设计 §4：右栏从全量降级为情境面板）。
// X10-153：右栏按重构预览 1:1——情境右栏仅设备相关视图显示（connect/info/multi/mirror/present），
// 其余视图隐藏（重构约束 #2：避免空栏占位 280px）。与预览 CTX_VIEWS 完全一致。
const RAIL_VIEWS = new Set<AssistantViewKey>(["connect", "info", "multi", "mirror", "present"]);

function tabForAssistantView(view: AssistantViewKey): TabKey {
  if (view === "home") return "home";
  if (view === "connect") return "wireless";
  if (view === "settings") return "settings";
  if (view === "help") return "help";
  // 非 legacy 视图下整个旧 tab 面板区不挂载，tab 值不会被消费；回落到 home 即可。
  return "home";
}

const assistantViewIcons: Record<AssistantViewKey, ReactElement> = {
  home: <NavIcon d="M4 20h16M6 20V9.5L12 4l6 5.5V20M10 20v-5h4v5" />,
  connect: <NavIcon d="M3.5 5.5A2 2 0 0 1 5.5 3.5h13a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-9Zm5 13h7" />,
  info: <NavIcon d="M12 11v5M12 8h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />,
  multi: <NavIcon d="M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20v-2a5 5 0 0 1 10 0v2Zm10 0v-2a5 5 0 0 1 8-4" />,
  mirror: <NavIcon d="M8 5l11 7-11 7z" />,
  present: <NavIcon d="M4 5h16v11H4zM9 20h6M12 16v4" />,
  keymap: <NavIcon d="M4 7h16v10H4zM7 10h.01M11 10h.01M15 10h.01M7 14h10" />,
  schedule: <NavIcon d="M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />,
  replay: <NavIcon d="M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4M12 8v4l3 2" />,
  files: <NavIcon d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  fileman: <NavIcon d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18M8 15h4" />,
  shot: <NavIcon d="M4 7h3l1.5-2h7L17 7h3v12H4zM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" />,
  record: <NavIcon d="M12 19a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z" />,
  album: <NavIcon d="M3 5h18v14H3zM7 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM4 18l5-5 4 4 3-3 4 4" />,
  install: <NavIcon d="M12 3v11M8 10l4 4 4-4M5 20h14" />,
  apps: <NavIcon d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />,
  notify: <NavIcon d="M6 9a6 6 0 1 1 12 0c0 5 2 5 2 6H4c0-1 2-1 2-6zM10 19h4" />,
  settings: <NavIcon d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7-3a7 7 0 0 0-.1-1.2l2-1.5-2-3.5-2.4 1a7 7 0 0 0-2-1.2L14 3h-4l-.5 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.5 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.5 2.4-1a7 7 0 0 0 2 1.2L10 21h4l.5-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.5-2-1.5c.07-.4.1-.8.1-1.2Z" />,
  help: <NavIcon d="M12 17h.01M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />,
  pro: <NavIcon d="M12 3l8 3v6c0 5-3.4 8-8 9-4.6-1-8-4-8-9V6zM9 12l2 2 4-4" />,
};

function NavIcon({ d }: { d: string }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

// X10-221：特殊字形收敛。PingFang SC 不含 → ⌘ ⌕ ⌥ ✓ ★ ↑↓ ⚠ 🔒 ✎ 的字形，
// 每次文本 layout 都要经系统字体 XPC 同步回退找字形；窗口处于后台 Space 时该 XPC
// 可挂起主线程（采样实证的冻死根因）。统一改为内联 SVG：1em 随字号缩放、
// currentColor 继承文字色，视觉贴近原字符；纯装饰统一 aria-hidden，可读名称由
// 相邻文本或按钮 aria-label 承担。
type GlyphName =
  | "arrow-right"
  | "arrow-up"
  | "arrow-down"
  | "command"
  | "option"
  | "search"
  | "check"
  | "star"
  | "star-outline"
  | "warning"
  | "lock"
  | "edit";
const GLYPH_PATHS: Record<GlyphName, ReactNode> = {
  "arrow-right": (<><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></>),
  "arrow-up": (<><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></>),
  "arrow-down": (<><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></>),
  // 四瓣环：⌘ 命令键。
  command: (<><path d="M15 6V4a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /><path d="M18 15h2a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v2" /><path d="M6 18v2a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v2z" /></>),
  // ⌥ Option 键：底线加斜切。
  option: (<><path d="M3 3h6l6 18h6" /><path d="M14 3h7" /></>),
  search: (<><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>),
  check: <path d="m20 6-11 11-5-5" />,
  star: <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />,
  "star-outline": <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />,
  warning: (<><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></>),
  lock: (<><rect width="18" height="11" x="3" y="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></>),
  edit: (<><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></>),
};
function Glyph({ name, className = "" }: { name: GlyphName; className?: string }) {
  const filled = name === "star";
  return (
    <svg
      viewBox="0 0 24 24"
      className={`glyph${className ? ` ${className}` : ""}`}
      fill={filled ? "currentColor" : "none"}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {GLYPH_PATHS[name]}
    </svg>
  );
}

export type TransferGroup = { kind: string; label: string; files: string[] };

/**
 * 按用途把手机发送区的文件分组（X10-75）。
 *
 * 面向的是不懂技术的人：`.apk` 是「装到手机的软件包」，常见文档格式单列，
 * 其余归「其他文件」。分组的意义是让人一眼扫过去就知道"哪些是安装包、哪些是
 * 要看的文档"，而不是面对一列同质的文件名。
 *
 * 纯函数：分组顺序固定（安装包 → 文档 → 其他），组内按名称自然排序，
 * 这样两次刷新之间行不会跳动。空组不返回。
 */
export function groupTransferFiles(names: string[]): TransferGroup[] {
  // 分类要认得 Android 传输产生的重名副本：`foo.apk.1`、`foo.apk (1).1`。
  // 这些本质仍是安装包（用户从微信/QQ 传过来的），若按严格结尾判断会被甩进
  // 「其他文件」，用户一眼扫不出哪些是安装包 —— 那就白分组了。
  const INSTALLER = /\.(apk|apks|xapk)\b/i;
  const DOCUMENT = /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|epub|json|log)\b/i;
  const buckets: Record<string, string[]> = { installer: [], document: [], other: [] };
  for (const name of names) {
    if (INSTALLER.test(name)) buckets.installer.push(name);
    else if (DOCUMENT.test(name)) buckets.document.push(name);
    else buckets.other.push(name);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, "zh-Hans-CN");
  return [
    { kind: "installer", label: "安装包", files: buckets.installer.sort(byName) },
    { kind: "document", label: "文档", files: buckets.document.sort(byName) },
    { kind: "other", label: "其他文件", files: buckets.other.sort(byName) },
  ].filter((group) => group.files.length > 0);
}

function App() {
  const [tab, setTab] = useState<TabKey>("home");
  // X10-128：爱思风格原型对齐后，真实导航以 19 个功能视图为准；
  // tab 只保留给仍使用原有完整面板的「连接 / 设置 / 帮助」等页面。
  const [view, setView] = useState<AssistantViewKey>(() => {
    // Aurora 的未迁移动作可跳到 /legacy.html#view；只接受已知真实视图。
    if (!window.location.pathname.endsWith("legacy.html")) return "home";
    const hash = window.location.hash.replace(/^#/, "") as AssistantViewKey;
    return hash in ASSISTANT_VIEWS ? hash : "home";
  });
  const [viewFilter, setViewFilter] = useState("");
  // X10-146：应用管理按预览在卡头提供名称 / 包名排序；只影响展示顺序。
  const [appsSort, setAppsSort] = useState<"name" | "package">("name");
  // X10-166 懒加载；X10-221：首屏由 120 降到 60 行（344 包全量挂载 DOM 节点过多），
  // 滚动到哨兵自动追加 APPS_PAGE，手动「加载更多」保留作兜底。
  const APPS_INITIAL = 60;
  const APPS_PAGE = 120;
  const [appsLimit, setAppsLimit] = useState(APPS_INITIAL);
  // X10-221：应用清单滚动自动追加哨兵。
  const appsLoadMoreRef = useRef<HTMLDivElement | null>(null);
  // X10-153：侧栏按重构预览 1:1 复刻——静态分组标题 + 常显导航项（无折叠、无设备树）。
  // 分组数据与视图键见 assistantViews.tsx ASSISTANT_GROUPS（与预览 NAV 完全一致）。
  const [uiTheme, setUiTheme] = useState<UiThemeKey>(() => readUiTheme());
  // 重设计 v2.5：⌘K 命令面板、顶栏主题菜单、⌘B 侧栏折叠。
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [cmdkQuery, setCmdkQuery] = useState("");
  const [cmdkIndex, setCmdkIndex] = useState(0);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [sessionDialogOpen, setSessionDialogOpen] = useState(false);
  const [coverageOpen, setCoverageOpen] = useState(false);
  const [coverageQuery, setCoverageQuery] = useState("");
  const [allToolsOpen, setAllToolsOpen] = useState(false);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [fileTab, setFileTab] = useState<"transfer" | "files" | "album" | "activity">("transfer");
  const sessionDialogRef = useRef<HTMLElement | null>(null);
  const sessionTriggerRef = useRef<HTMLElement | null>(null);
  // X10-218：命令面板关闭后把焦点还给打开前持有焦点的元素。
  const cmdkLastActiveRef = useRef<HTMLElement | null>(null);
  // X10-218：统一确认对话框，替代三处 window.confirm（卸载应用 / 删手机文件 / 文件管理删除）。
  // 原生 confirm 脱离主题、阻断渲染且无法管理焦点；对话框与 ⌘K 面板同一套遮罩语言。
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    cancelLabel: string;
    danger: boolean;
  } | null>(null);
  const confirmResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  // X10-144：设置中心二级分组（默认外观，与原设置页首屏一致）。
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroupKey>("appearance");
  // X10-160：界面语言（中文 / English），仅影响本机界面， localStorage 持久化。
  const [locale, setLocale] = useState<Locale>(() => readLocale());
  useLocaleBridge(locale);
  useEffect(() => {
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
  }, [locale]);
  // X10-175：应用启动 + 语言切换打点（日志定位「升级重启后点击侧边栏无反应」：
  // 看 locale 是否在首次启动时发生非预期翻转、桥接是否反复重建）。
  useEffect(() => {
    logEvent("info", `app mounted, locale=${locale}, view=${view}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    logEvent("info", `locale applied: ${locale}`);
  }, [locale]);
  // X10-176：侧边栏展开/收起状态打点——用户报告「展开收起坏了」时，日志能看出
  // railCollapsed 是否真的切换（区分「按钮点击未生效」vs「setState 后样式未变」）。
  useEffect(() => {
    logEvent("info", `railCollapsed: ${railCollapsed ? "collapsed" : "expanded"}`);
  }, [railCollapsed]);

  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const viewScrollPositions = useRef(new Map<AssistantViewKey, number>());
  const scrollViewRef = useRef<AssistantViewKey>(view);

  useEffect(() => {
    if (!window.location.pathname.endsWith("legacy.html")) return;
    const applyHashView = () => {
      const hash = window.location.hash.replace(/^#/, "") as AssistantViewKey;
      if (!(hash in ASSISTANT_VIEWS)) return;
      setCapturingKey(false);
      setView(hash);
      setViewFilter("");
      setTab(tabForAssistantView(hash));
    };
    window.addEventListener("hashchange", applyHashView);
    return () => window.removeEventListener("hashchange", applyHashView);
  }, []);

  function openView(next: AssistantViewKey) {
    // 镜像参数已在设置中心；镜像页只保留为会话弹层内容，不再占一级导航。
    if (next === "mirror") {
      sessionTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSessionDialogOpen(true);
      logEvent("info", "openView: mirror -> session dialog");
      return;
    }
    if (next === "files") setFileTab("transfer");
    if (next === "fileman") setFileTab("files");
    if (next === "album") setFileTab("album");
    const scroll = mainScrollRef.current;
    if (next === view) {
      // 同一页面的重复点击只回到顶部，不清空用户正在使用的筛选条件。
      viewScrollPositions.current.set(view, 0);
      scroll?.scrollTo({ top: 0, behavior: "auto" });
      return;
    }
    // 必须在 setView 前保存旧页；渲染后容器 scrollTop 可能已被浏览器钳制或重置。
    if (scroll) viewScrollPositions.current.set(view, scroll.scrollTop);
    // 离开按键映射页时取消全局捕获，否则监听仍挂在 window 上会吞掉其他页面的按键。
    setCapturingKey(false);
    setView(next);
    setViewFilter("");
    setTab(tabForAssistantView(next));
    if (window.location.pathname.endsWith("legacy.html")) {
      window.history.replaceState(null, "", `#${next}`);
    }
    logEvent("info", `openView: ${next}`);
  }

  useLayoutEffect(() => {
    const scroll = mainScrollRef.current;
    if (!scroll || scrollViewRef.current === view) return;
    scroll.scrollTop = viewScrollPositions.current.get(view) ?? 0;
    scrollViewRef.current = view;
  }, [view]);

  // X10-127：主题只影响本机视觉，切换后立即写入 DOM 与 localStorage。
  useEffect(() => {
    applyUiTheme(uiTheme);
  }, [uiTheme]);

  // ⌘K / Ctrl+K 打开命令面板；⌘B / Ctrl+B 折叠侧栏（重设计 v2.5）。
  useEffect(() => {
    const onShellHotkey = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === "k") {
        event.preventDefault();
        // X10-218：记录打开前焦点，关闭时还原；若当前焦点在面板输入框内（⌘K 关闭），
        // 还原 effect 会用 isConnected 守卫跳过已卸载的输入框。
        cmdkLastActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setCmdkOpen((open) => !open);
        setCmdkQuery("");
        setCmdkIndex(0);
      } else if ((event.metaKey || event.ctrlKey) && key === "b") {
        event.preventDefault();
        logEvent("info", `sidebar hotkey Cmd+B pressed, current=${railCollapsed ? "collapsed" : "expanded"}`);
        setRailCollapsed((collapsed) => !collapsed);
      }
    };
    window.addEventListener("keydown", onShellHotkey);
    return () => window.removeEventListener("keydown", onShellHotkey);
  }, []);

  // 会话弹层：Esc 关闭、Tab 焦点约束；关闭后焦点回到触发按钮。
  useEffect(() => {
    if (!sessionDialogOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const dialog = sessionDialogRef.current;
    const focusables = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? []).filter((el) => el.offsetParent !== null || el === document.activeElement);
    const initial = focusables().find((el) => el.getAttribute("aria-label") === "关闭会话控制") ?? focusables()[0];
    initial?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setSessionDialogOpen(false); return; }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
      const trigger = sessionTriggerRef.current;
      if (trigger?.isConnected) trigger.focus();
      sessionTriggerRef.current = null;
    };
  }, [sessionDialogOpen]);

  // X10-218：命令面板关闭后把焦点还给触发元素；元素已卸载则不强行聚焦（回落 body）。
  useEffect(() => {
    if (cmdkOpen) return;
    const previous = cmdkLastActiveRef.current;
    if (previous && previous.isConnected) previous.focus();
    cmdkLastActiveRef.current = null;
  }, [cmdkOpen]);

  // X10-218：确认对话框打开即把焦点放到「取消」（破坏性动作默认不确认），Esc 等同取消。
  useEffect(() => {
    if (!confirmDialog) return;
    confirmCancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      confirmResolveRef.current?.(false);
      confirmResolveRef.current = null;
      setConfirmDialog(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmDialog]);

  const chooseUiTheme = (next: UiThemeKey) => {
    setUiTheme(next);
    writeUiTheme(next);
  };
  const [check, setCheck] = useState<AdbCheck | null>(null);
  const [isChecking, setIsChecking] = useState(true);
  const [isLaunching, setIsLaunching] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [connectMode, setConnectMode] = useState<ConnectMode>("usb");
  const [pairEndpoint, setPairEndpoint] = useState("");
  const [connectEndpoint, setConnectEndpoint] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [wirelessMessage, setWirelessMessage] = useState<string | null>(null);
  const [wirelessBusy, setWirelessBusy] = useState(false);
  // 开发者中心自动发现（mDNS）：自动填地址，配对码仍由用户从手机屏幕读取。
  const [discovering, setDiscovering] = useState(false);
  const [discoverMessage, setDiscoverMessage] = useState<string | null>(null);
  // 扫码配对：桌面出码，手机原生「使用二维码配对设备」扫码后自动完成配对连接。
  const [qrOffer, setQrOffer] = useState<QrPairingOffer | null>(null);
  const [qrImage, setQrImage] = useState<string | null>(null);
  const [qrProgress, setQrProgress] = useState<QrPairingProgress | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  // 全局快捷键组合：用户可在设置页修改，本机持久化。
  const [shortcuts, setShortcuts] = useState<ShortcutSettings>(readShortcuts);
  const [trustedDevices, setTrustedDevices] = useState<TrustedWirelessDevice[]>([]);
  const [recentMessage, setRecentMessage] = useState<string | null>(null);
  const [selectedSerial, setSelectedSerial] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<DeviceCapabilities | null>(null);
  // 锁屏状态按设备记录：多台并发时每张设备卡都要显示各自的锁屏便签（X10-33）。
  const [lockReports, setLockReports] = useState<Record<string, DeviceLockReport>>({});
  const [lockError, setLockError] = useState<string | null>(null);
  const [lockBusy, setLockBusy] = useState(false);
  const [screenshot, setScreenshot] = useState<Screenshot | null>(null);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  // X10-139 多端一键截图的结论（逐台成功/失败），只在多端视图展示。
  const [multiCaptureSummary, setMultiCaptureSummary] = useState<string | null>(null);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [recordingBusy, setRecordingBusy] = useState(false);
  // 文件传输：发送与取回共用一处状态。设备文件列表按需加载，不随会话轮询。
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferMessage, setTransferMessage] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  // X10-75：取回状态按**文件**记录，不再只有一个 lastTransfer。
  // 旧实现只有一个 lastTransfer，导致：①同时/连续取回多个文件时只认最后一次，
  // 界面却一直显示同一个「取回」按钮，用户不知道哪个已经取回；②底部提示
  // 「已保存到这台电脑的下载/MirrorDock 文件夹」会让人以为**全部**都保存了。
  // 现在每个文件有自己的状态，操作列据此切换成「已取回 ✓」而不是重复的按钮。
  const [fetchedFiles, setFetchedFiles] = useState<Record<string, TransferReceipt>>({});
  // 正在取回的文件名（用于行内 loading，只让该行转圈而不是整表转圈）。
  const [fetchingName, setFetchingName] = useState<string | null>(null);
  // X10-75（impeccable 评审）：失败必须是**行内**状态，不能只是面板底部一行红字 ——
  // 8 行列表里那行字扫不出来，而且失败后没有恢复动作会让人卡死。
  const [fetchErrors, setFetchErrors] = useState<Record<string, string>>({});
  // 安装 APK：批量安装的反馈信息只存在内存里（不写 localStorage，不入日志）。
  const [apkMessage, setApkMessage] = useState<string | null>(null);
  const [apkError, setApkError] = useState<string | null>(null);
  // X10-129 批量安装：多选 APK 逐个安装；每个结论都来自 adb 的真实回执。
  const [batchApks, setBatchApks] = useState<BatchApkItem[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const batchCancelRef = useRef(false);
  // X10-161 相册媒体库：全机图片 + 视频（MediaStore），按类型 / 文件名筛选。
  const [galleryItems, setGalleryItems] = useState<GalleryMedia[] | null>(null);
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>("all");
  const [galleryQuery, setGalleryQuery] = useState("");
  const [galleryBusy, setGalleryBusy] = useState(false);
  const [galleryError, setGalleryError] = useState<string | null>(null);
  const [galleryMessage, setGalleryMessage] = useState<string | null>(null);
  const [galleryFetched, setGalleryFetched] = useState<Record<string, TransferReceipt>>({});
  const [galleryErrors, setGalleryErrors] = useState<Record<string, string>>({});
  const [fetchingGalleryPath, setFetchingGalleryPath] = useState<string | null>(null);
  // X10-162 相册预览：缩略图只写应用缓存；视频用占位封面 + 系统播放器。
  const [galleryPreviewPaths, setGalleryPreviewPaths] = useState<Record<string, string>>({});
  const [galleryPreviewLoading, setGalleryPreviewLoading] = useState<Record<string, boolean>>({});
  const [galleryPreviewFailed, setGalleryPreviewFailed] = useState<Record<string, boolean>>({});
  const [galleryLightbox, setGalleryLightbox] = useState<{ src: string; name: string } | null>(null);
  // X10-218：灯箱 Esc 关闭 + 焦点移入/还原（打开前是哪张相册卡片，关闭后焦点回哪张）。
  const lightboxLastActiveRef = useRef<HTMLElement | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  // X10-218：灯箱 Esc 关闭；打开时焦点移入「关闭」按钮，关闭后还原到触发的相册卡片。
  useEffect(() => {
    if (!galleryLightbox) {
      const previous = lightboxLastActiveRef.current;
      if (previous && previous.isConnected) previous.focus();
      lightboxLastActiveRef.current = null;
      return;
    }
    lightboxCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setGalleryLightbox(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [galleryLightbox]);
  // X10-166 相册懒加载；X10-221 卡顿缓解：首屏由 120 降到 28（性能采样时 62 张图已致位图绘制占主线程近半、
  // RSS 达 1GB），滚动到底部哨兵自动追加 GALLERY_PAGE，手动「加载更多」保留作兜底。
  const GALLERY_INITIAL = 28;
  const GALLERY_PAGE = 60;
  const [galleryLimit, setGalleryLimit] = useState(GALLERY_INITIAL);
  // X10-185 相册视图切换：宫格 / 列表 二选一（原来上下并列功能重复）。默认宫格。
  const [galleryView, setGalleryView] = useState<"grid" | "list">("grid");
  const [gallerySelected, setGallerySelected] = useState<ReadonlySet<string>>(new Set());
  // X10-185 进入卡顿打点：记录媒体库列表与首屏缩略图耗时，页头 badge 展示可监测。
  const [galleryPerf, setGalleryPerf] = useState<{ listMs: number | null; firstThumbMs: number | null }>({ listMs: null, firstThumbMs: null });
  // X10-185 设备信息页打点：快照与存储分析耗时（秒），页头展示。
  const [infoPerf, setInfoPerf] = useState<{ snapMs: number | null; storageMs: number | null }>({ snapMs: null, storageMs: null });
  // X10-178 缩略图并发池：同时最多 4 个 fetch_gallery_preview，其余 FIFO 排队。
  // 打开相册时 IntersectionObserver 会一次性触发首屏几十个缩略图加载，若不限并发，
  // 几十个 adb pull 同时进行会卡顿 UI；限 4 个在飞，其余按序执行，不阻塞交互。
  const GALLERY_PREVIEW_CONCURRENCY = 6;
  const galleryPreviewQueueRef = useRef<string[]>([]);
  const galleryPreviewQueuedRef = useRef(new Set<string>());
  const galleryPreviewInflightRef = useRef(0);
  // X10-221：相册滚动自动追加的哨兵（宫格 / 列表共用同一个「加载更多」行）。
  const galleryLoadMoreRef = useRef<HTMLDivElement | null>(null);
  const galleryGenerationRef = useRef(0);
  const galleryRequestSerialRef = useRef<string | null>(null);
  const galleryLoadedSerialRef = useRef<string | null>(null);
  const galleryPreviewStateRef = useRef({
    paths: galleryPreviewPaths,
    loading: galleryPreviewLoading,
    failed: galleryPreviewFailed,
  });
  galleryPreviewStateRef.current = {
    paths: galleryPreviewPaths,
    loading: galleryPreviewLoading,
    failed: galleryPreviewFailed,
  };
  // X10-185 首屏缩略图打点：refreshGallery 设起点，首个缩略图完成记录耗时。
  const galleryPerfT0Ref = useRef(0);
  // X10-130 按键映射：方案与绑定只保存在本机 localStorage。
  const [keymaps, setKeymaps] = useState<{ profiles: KeymapProfile[]; activeId: string | null }>(() => readKeymaps());
  const [capturingKey, setCapturingKey] = useState(false);
  const [capturedKey, setCapturedKey] = useState<{ physicalKey: string; label: string } | null>(null);
  const [newActionKind, setNewActionKind] = useState<"key" | "tap" | "swipe">("key");
  const [newKeycode, setNewKeycode] = useState<string>(INJECTABLE_KEYCODES[0].value);
  const [draftTap, setDraftTap] = useState({ x: "540", y: "1200" });
  const [draftSwipe, setDraftSwipe] = useState({ x1: "540", y1: "1600", x2: "540", y2: "400", duration: "300" });
  const [keymapNotice, setKeymapNotice] = useState<string | null>(null);
  const [keymapError, setKeymapError] = useState<string | null>(null);
  const [lastInjected, setLastInjected] = useState<string | null>(null);
  // X10-130 操作回放：脚本与本机映射一样只存 localStorage；执行状态逐步展示。
  const [replays, setReplays] = useState<ReplayScript[]>(() => readReplays());
  const [activeReplayId, setActiveReplayId] = useState<string | null>(null);
  const [draftStepKind, setDraftStepKind] = useState<"tap" | "swipe" | "key">("tap");
  const [draftStepWait, setDraftStepWait] = useState("500");
  const [replayStatus, setReplayStatus] = useState<string[] | null>(null);
  const [replayRunning, setReplayRunning] = useState(false);
  const [replayNotice, setReplayNotice] = useState<string | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  // X10-187 投屏演示文稿：本机演示文件列表（图片/PDF），只存本地路径，不上传。
  const [deckSlides, setDeckSlides] = useState<DeckSlide[]>(() => readDeckSlides());
  const [deckPresenting, setDeckPresenting] = useState<string | null>(null);
  const [deckNotice, setDeckNotice] = useState<string | null>(null);
  const [deckError, setDeckError] = useState<string | null>(null);
  // X10-189 阶段2：镜像窗口 overlay（激光笔/白板）+ 多屏排版。
  const [overlayActive, setOverlayActive] = useState<"laser" | "whiteboard" | null>(null);
  const [overlaySerial, setOverlaySerial] = useState<string | null>(null);
  const [overlayNotice, setOverlayNotice] = useState<string | null>(null);
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const [arrangeBusy, setArrangeBusy] = useState(false);
  const [arrangeMessage, setArrangeMessage] = useState<string | null>(null);
  const overlayPollRef = useRef<number | null>(null);
  const overlayWindowRef = useRef<{ label: string; serial: string } | null>(null);
  const replayCancelRef = useRef(false);
  // X10-131 定时录制计划：计划存本机 localStorage；运行日志只在内存展示。
  // 触发前提与应用运行一致——不做后台拉起，不绕过设备授权；到点时设备需
  // 已有显示会话（录制依赖显示会话），失败会如实写进运行日志。
  const [recordPlans, setRecordPlans] = useState<RecordPlan[]>(() => readRecordPlans());
  // 「立即录制」请求在途标记：防止 start_recording 未返回前重复点击产生重复录制。
  const [planStartingId, setPlanStartingId] = useState<string | null>(null);
  const [planRunLog, setPlanRunLog] = useState<{ at: number; planName: string; text: string; error: boolean }[]>([]);
  const [draftPlan, setDraftPlan] = useState({ name: "", time: "09:30", duration: "15", network: "wifi" as "wifi" | "any" });
  const planLastRunRef = useRef<Record<string, string>>({});
  const planStopRef = useRef<{ at: number; planId: string } | null>(null);
  // 诊断包：默认不生成、不落盘；预览后由用户显式导出。
  const [diagnostics, setDiagnostics] = useState<DiagnosticsPreviewData | null>(null);
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [diagnosticsMessage, setDiagnosticsMessage] = useState<string | null>(null);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [deviceFiles, setDeviceFiles] = useState<string[] | null>(null);
  // 跨设备竞态守卫：换设备时作废旧设备的在途请求，晚到响应不得覆盖新设备视图（对齐相册世代范式）。
  const filesGenerationRef = useRef(0);
  // X10-166 文件管理：浏览手机公共存储（完整读写）。目录按需加载，不随会话轮询。
  const [fmPath, setFmPath] = useState<string>(PHONE_FM_ROOT);
  const [fmEntries, setFmEntries] = useState<PhoneDirEntry[] | null>(null);
  const [fmBusy, setFmBusy] = useState(false);
  const fmGenerationRef = useRef(0);
  const fmRequestSerialRef = useRef<string | null>(null);
  const [fmMessage, setFmMessage] = useState<string | null>(null);
  const [fmError, setFmError] = useState<string | null>(null);
  const [fmSearch, setFmSearch] = useState("");
  // 正在操作的条目（行内 loading，只让该行转圈，不整表转圈）。
  const [fmBusyEntry, setFmBusyEntry] = useState<string | null>(null);
  // X10-180 文件管理视图模式：列表 / 宫格，用户偏好持久化到本机。
  const [fmView, setFmView] = useState<"list" | "grid">(() => {
    try { return localStorage.getItem("mirrordock.fmView") === "grid" ? "grid" : "list"; } catch { return "list"; }
  });
  function changeFmView(next: "list" | "grid") {
    setFmView(next);
    try { localStorage.setItem("mirrordock.fmView", next); } catch { /* 存储不可用则本次会话生效 */ }
  }
  // X10-60：伴侣端推送「发送区有新文件」的时间戳（null = 无新事件）。
  const [filesChangedHint, setFilesChangedHint] = useState<number | null>(null);
  // X10-60：伴侣端报来的崩溃堆栈（仅内存展示，不落盘、不上传；点「知道了」即散）。
  const [companionCrash, setCompanionCrash] = useState<string | null>(null);
  const [companionCrashExpanded, setCompanionCrashExpanded] = useState(false);
  // X10-66 通知镜像：手机转来的通知（最新在前，最多 50 条，仅内存）。
  const [phoneNotifications, setPhoneNotifications] = useState<PhoneNotification[]>([]);
  const notifyHydratedRef = useRef(false);
  /** P0-1/P0-2：不含验证码明文的提示语（明文一律不进 state 之外的任何地方）。 */
  const [notifyNotice, setNotifyNotice] = useState<string | null>(null);
  /** P0-3：手机发来的剪贴板文字，用户点「复制」才写入系统剪贴板。 */
  const [incomingClipboard, setIncomingClipboard] = useState<string | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  // X10-133 本机保留：默认关闭（通知仍只在内存）；开启后通知列表写本机
  // localStorage，重启应用后恢复。关闭即清除已存记录，不上传。
  const [notifyKeep, setNotifyKeep] = useState<boolean>(() => {
    try {
      return localStorage.getItem("mirrordock.notifyKeep") === "1";
    } catch {
      return false;
    }
  });
  const [notifyFilter, setNotifyFilter] = useState<"all" | "code" | "reply">("all");
  const [notifyAppFilter, setNotifyAppFilter] = useState("all");
  // X10-69 快捷回复：每条通知的草稿与发送状态（按通知 key 索引，仅内存）。
  const [notifReplyDrafts, setNotifReplyDrafts] = useState<Record<string, string>>({});
  const [notifReplyBusy, setNotifReplyBusy] = useState<string | null>(null);
  const [notifReplyNotice, setNotifReplyNotice] = useState<{ key: string; text: string; error: boolean } | null>(null);

  // X10-133：切换「本机保留通知记录」。开启时把当前通知快照写入本机，
  // 关闭时清除已存记录；通知内容不出本机。
  function toggleNotifyKeep() {
    const next = !notifyKeep;
    setNotifyKeep(next);
    try {
      localStorage.setItem("mirrordock.notifyKeep", next ? "1" : "0");
      if (next) localStorage.setItem("mirrordock.notifyLog", JSON.stringify(phoneNotifications));
      else localStorage.removeItem("mirrordock.notifyLog");
    } catch {
      /* 存储不可用时仅本次会话生效 */
    }
  }

  // 通知列表变化时同步写入本机（仅开启保留时）。
  useEffect(() => {
    if (!notifyKeep || !notifyHydratedRef.current) return;
    try {
      localStorage.setItem("mirrordock.notifyLog", JSON.stringify(phoneNotifications));
    } catch {
      /* 存储不可用时仅本次会话生效 */
    }
  }, [notifyKeep, phoneNotifications]);

  // 启动时恢复上次保留的通知（仅开启保留时）。
  useEffect(() => {
    if (!notifyKeep) {
      notifyHydratedRef.current = true;
      return;
    }
    try {
      const raw: unknown = JSON.parse(localStorage.getItem("mirrordock.notifyLog") ?? "[]");
      if (Array.isArray(raw)) {
        const restored = raw.filter(
          (item): item is PhoneNotification =>
            typeof item === "object" && item !== null && typeof (item as PhoneNotification).pkg === "string",
        );
        if (restored.length > 0) {
          const seen = new Set<string>();
          setPhoneNotifications(
            restored
              .filter((n) => {
                const id = notificationIdentity(n);
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
              })
              .slice(0, 50),
          );
        }
      }
    } catch {
      /* 坏数据直接忽略，按无历史处理 */
    } finally {
      notifyHydratedRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 发送快捷回复：经后端命令下发到手机伴侣端（常驻通道），由它填进原通知。
  async function sendNotificationReply(item: PhoneNotification & { key: string }) {
    const text = (notifReplyDrafts[item.key] ?? "").trim();
    if (!text || notifReplyBusy) return;
    setNotifReplyBusy(item.key);
    setNotifReplyNotice(null);
    try {
      const sent = await invoke<boolean>("companion_notification_reply", { key: item.key, text });
      if (sent) {
        setNotifReplyDrafts((prev) => {
          const next = { ...prev };
          delete next[item.key];
          return next;
        });
        setNotifReplyNotice({ key: item.key, text: "回复已发送到手机。", error: false });
      } else {
        setNotifReplyNotice({ key: item.key, text: "手机端连接不在线（需要手机伴侣 App 的常驻连接保持连接），稍后再试。", error: true });
      }
    } catch (error) {
      setNotifReplyNotice({ key: item.key, text: errorMessage(error, "回复发送失败，请稍后再试。"), error: true });
    } finally {
      setNotifReplyBusy(null);
    }
  }
  // P0-1：复制验证码。提示语不含明文；复制失败明确报错，不伪装成功。
  async function copyNotificationCode(code: string) {
    setNotifyNotice(null);
    const ok = await copyCodeToClipboard(code);
    setNotifyNotice(ok ? "验证码已复制到本机剪贴板。" : "复制失败：浏览器与系统剪贴板均不可用，请手动选中复制。");
  }

  // P0-2：清除通知同步到手机。手机不在线时保留本地列表并说明原因，
  // 绝不先清本地再假装"已同步"——避免用户误以为手机也清了。
  async function clearNotifications(key?: string) {
    setNotifyNotice(null);
    try {
      const sent = await invoke<boolean>("companion_notification_clear", key ? { key } : {});
      if (!sent) {
        setNotifyNotice("手机伴侣常驻连接不在线，未清除通知；请确认手机在线后重试。");
        return;
      }
      setPhoneNotifications((prev) => (key ? prev.filter((n) => n.key !== key) : []));
      setNotifyNotice(key ? "已清除该通知，手机同步移除。" : "已清空通知，手机同步移除。");
    } catch (error) {
      setNotifyNotice(errorMessage(error, "清除失败，请稍后再试。"));
    }
  }

  // P0-3 电脑→手机：用户点按钮才读本机系统剪贴板并下发，不自动监听。
  async function sendClipboardToPhone() {
    setClipboardNotice(null);
    try {
      const result = await invoke<boolean | null>("companion_clipboard_send");
      if (result === null) setClipboardNotice("本机剪贴板没有可发送的文字。");
      else if (result === false) setClipboardNotice("手机常驻连接不在线，未发送；请确认手机在线后重试。");
      else setClipboardNotice("已发送剪贴板文字到手机。");
    } catch (error) {
      setClipboardNotice(errorMessage(error, "发送失败，请稍后再试。"));
    }
  }

  // P0-3 手机→电脑：手机发来的文字只在内存；用户点「复制」才写入系统剪贴板。
  async function acceptIncomingClipboard() {
    if (!incomingClipboard) return;
    const ok = await copyCodeToClipboard(incomingClipboard);
    setClipboardNotice(ok ? "已写入本机剪贴板。" : "写入剪贴板失败，请手动选中文字复制。");
    if (ok) setIncomingClipboard(null);
  }

  // 版本与授权：读取失败时按「版本未知」呈现，不阻断镜像主流程。
  const [entitlement, setEntitlement] = useState<EntitlementView | null>(null);
  const [licenseInput, setLicenseInput] = useState("");
  const [licenseBusy, setLicenseBusy] = useState(false);
  const [licenseMessage, setLicenseMessage] = useState<string | null>(null);
  const [licenseError, setLicenseError] = useState<string | null>(null);
  // 品牌引导：用户手动选择优先于按设备 label 自动猜测；null 表示尚未选择。
  const [guideKey, setGuideKey] = useState<string | null>(null);
  // 伴侣 App 配对（POC）：仅在前端展示，token 不写入任何持久化记录。
  const [pairingOffer, setPairingOffer] = useState<PairingOffer | null>(null);
  const [pairingStatus, setPairingStatus] = useState<PairingStatus | null>(null);
  // M4-2 常驻通道：本地开关镜像（真实状态以后端 status().resident 为准）。
  const [residentActive, setResidentActive] = useState(false);
  const [residentPort, setResidentPort] = useState<number | null>(null);
  const [residentBusy, setResidentBusy] = useState(false);
  const [residentMessage, setResidentMessage] = useState<string | null>(null);
  // 开启成功后的如实提醒（X10-64）：端口只在扫码那一刻交给手机，已断开的手机
  // 收不到更新——这类提示不是错误，用独立状态、与失败消息分开呈现。
  const [residentNotice, setResidentNotice] = useState<string | null>(null);
  const [pairingQr, setPairingQr] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairedDevices, setPairedDevices] = useState<PairedCompanion[]>([]);
  const [sessions, setSessions] = useState<MirrorSession[]>([]);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [applyingOptions, setApplyingOptions] = useState(false);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);
  // X10-27 里程碑 2：多会话时设置可选择应用到哪台设备；null = 主会话（单会话默认）。
  const [settingsTargetSerial, setSettingsTargetSerial] = useState<string | null>(null);
  // X10-68 设备收藏：置顶显示，持久化到本机（与最近记录同生命周期，本机存储）。
  const [favoriteDevices, setFavoriteDevices] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("mirrordock.favoriteDevices") ?? "[]");
      return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  });
  // X10-88：设备自定义备注（physical_serial → 备注名）。避免同型号手机显示一样。
  const [deviceNicknames, setDeviceNicknames] = useState<Record<string, string>>(() => readDeviceNicknames());
  // 正在编辑备注的设备键 + 草稿；null 表示没有打开编辑框。
  const [nicknameEditing, setNicknameEditing] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState("");
  // 按设备结束镜像（X10-27 复测反馈）：记录正在结束的会话归属，
  // 让每台设备自己的「结束」按钮显示各自的进行中状态，而不是全局一把抓。
  const [stoppingSerial, setStoppingSerial] = useState<string | null>(null);
  // 取消授权的两段式确认：第一次点击进入待确认状态，再点才真正执行（X10-32）。
  const [revokeArmedSerial, setRevokeArmedSerial] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeNotice, setRevokeNotice] = useState<{ text: string; error: boolean } | null>(null);
  // 「关于」板块的应用版本（tauri.conf.json 的 version，随包分发）。
  const [appVersion, setAppVersion] = useState<string>("");
  // macOS 宿主输入源被自动托管时的提示（X10-39）：第三方输入法会吞掉镜像输入
  // 的原始键码，后端已临时切到系统输入源，会话结束后自动恢复。
  const [hostImNotice, setHostImNotice] = useState<string | null>(null);
  const [reconnectNotice, setReconnectNotice] = useState<string | null>(null);
  // 取消授权成功后立即把这台设备从列表隐藏（X10-33）：调试开关已关，adb 列表
  // 通常几秒内自己消失，隐藏让它不闪一下「离线」。设备重新就绪（重新授权）即自动恢复显示。
  // 隐藏清单持久化到本机存储（X10-35）：离线设备的取消授权指令往往送不到手机，
  // adb 列表里的残影不会自己消失，重启客户端也不能再冒出来。
  const [hiddenRevokedSerials, setHiddenRevokedSerials] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("mirrordock.revokedSerials") ?? "[]");
      return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  });
  const hideRevokedSerial = (serial: string) => {
    setHiddenRevokedSerials((prev) => {
      if (prev.includes(serial)) return prev;
      const next = [...prev, serial];
      try { localStorage.setItem("mirrordock.revokedSerials", JSON.stringify(next)); } catch { /* 存储不可用时仅本次会话生效 */ }
      return next;
    });
  };
  // 启动中的会话归属：多张设备卡同时可见时，「正在启动…」只出现在点下的那张卡上。
  const [launchingSerial, setLaunchingSerial] = useState<string | null>(null);
  // 拖拽安装 APK：拖入时显示全屏提示；安装结果以右下角浮层反馈（任何页签可见）。
  const [apkDragOver, setApkDragOver] = useState(false);
  const [dropInstallNotice, setDropInstallNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  // 帮助中心折叠（X10-125）：默认全部只显示标题，点标题独立展开/收起。
  const [expandedHelpIds, setExpandedHelpIds] = useState<ReadonlySet<string>>(new Set());
  // X10-159：功能说明知识库折叠状态（与帮助文章同款交互）。
  const [expandedKbIds, setExpandedKbIds] = useState<ReadonlySet<string>>(new Set());
  const [helpQuery, setHelpQuery] = useState("");
  const [helpSearchCollapsedIds, setHelpSearchCollapsedIds] = useState<ReadonlySet<string>>(new Set());
  // X10-27 并发多设备：后端按设备维护会话表；这里保留「主会话」视图供既有
  // 单会话 UI（顶栏、状态提示、设置应用）使用，各设备自己的状态按 serial 查询。
  const session = sessions.find((item) => item.phase === "streaming" || item.phase === "connecting") ?? sessions[0] ?? null;
  const sessionActive = sessions.some((item) => item.phase === "connecting" || item.phase === "streaming");
  const sessionFor = (serial: string | null) =>
    serial ? sessions.find((item) => item.serial === serial) ?? null : null;
  const activeSessionCount = sessions.filter((item) => item.phase === "connecting" || item.phase === "streaming").length;
  // 有明确归属（serial 非空）的进行中会话：供「正在镜像的设备」逐台列出与单独结束。
  const activeSessionList = sessions.filter(
    (item): item is MirrorSession & { serial: string } =>
      (item.phase === "connecting" || item.phase === "streaming") && item.serial != null
  );
  // 授权状态读取失败（null）按免费版呈现：录制开关禁用并给出激活指引。
  const proEdition = isProEdition(entitlement?.edition);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSessions = "";
    let lastRecording = "";
    function schedule() {
      // 窗口隐藏时停止轮询；重新可见时立即补一次，避免后台持续唤醒 webview。
      if (!disposed && document.visibilityState === "visible") {
        timer = setTimeout(() => void poll(), 1000);
      }
    }
    async function poll() {
      try {
        const current = await invoke<MirrorSession[]>("mirror_sessions");
        if (!disposed) {
          const next = current ?? [];
          const signature = JSON.stringify(next);
          // 空闲时后端每秒返回相同快照。引用不变可避免整个工作台每秒重渲染。
          if (signature !== lastSessions) {
            lastSessions = signature;
            setSessions(next);
          }
          setSessionError(null);
        }
      } catch { if (!disposed) setSessionError("无法更新会话状态，请重新打开应用后检查。"); }
      try {
        const captured = await invoke<Recording | null>("current_recording");
        if (!disposed) {
          const signature = JSON.stringify(captured);
          if (signature !== lastRecording) {
            lastRecording = signature;
            setRecording(captured);
          }
        }
      } catch { /* 录制信息是附加信息，读不到不影响会话状态本身的展示。 */ }
      schedule();
    }
    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        if (timer) clearTimeout(timer);
        void poll();
      } else if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  const [options, setOptions] = useState<SessionOptions>(readOptions);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [pinPadActive, setPinPadActive] = useState(false);
  const sessionSerial = session?.serial ?? null;
  // 密码页守护：会话进行中时周期探测「安全表面（密码输入页）」。
  // 真机定案：密码页是 Android 安全表面，截屏与镜像同时被拒（镜像黑屏）——
  // 不可绕过也不应绕过。检测到时在锁屏面板明确告知用户「请在手机上解锁」，
  // 密码页退出后提示自动消失。探测只读状态与截屏字节数，像素不落盘、不回传。
  useEffect(() => {
    if (!sessionActive || !sessionSerial) {
      setPinPadActive(false);
      return;
    }
    const serial = sessionSerial;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // X10-219：窗口隐藏时跳过 adb 探测（用户看不见提示，探了也无意义），
    // 重新可见立即补一次并恢复 8 秒节奏，与锁屏报告轮询同一模式。
    async function probe() {
      if (document.visibilityState === "visible") {
        try {
          const value = await invoke<{ active: boolean }>("probe_pin_pad_state", { serial });
          if (!disposed) setPinPadActive(value.active);
        } catch {
          // 读不到（设备离线等）保持现状，不闪烁。
        }
      }
      if (!disposed) timer = setTimeout(probe, 8000);
    }
    function onVisibilityChange() {
      if (document.visibilityState !== "visible") return;
      if (timer) clearTimeout(timer);
      void probe();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    void probe();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [sessionActive, sessionSerial]);
  // 通用设置：开机自启（autostart 插件持久化）与 macOS 隐藏 Dock（后端持久化）。
  const [appSettings, setAppSettings] = useState<AppSettingsView>({ hide_dock_icon: false, auto_reconnect: true });
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [generalNotice, setGeneralNotice] = useState<string | null>(null);
  const isMac = isMacPlatform(navigator.userAgent);

  // 挂载时读取一次通用设置。两者都允许静默失败：读不到就用默认值，
  // 不该因为一个偏好设置读不出来而影响连接与镜像。
  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        const settings = await invoke<Partial<AppSettingsView>>("get_app_settings");
        if (!disposed) setAppSettings(normalizeAppSettings(settings));
      } catch { if (!disposed) setAppSettings(normalizeAppSettings({})); }
      try {
        const enabled = await invoke<unknown>("plugin:autostart|is_enabled");
        if (!disposed) setAutostartEnabled(enabled === true);
      } catch { /* 非 Tauri 环境（浏览器/测试）没有该命令，保持关闭 */ }
      try {
        const version = await getVersion();
        if (!disposed) setAppVersion(version);
      } catch { /* 非 Tauri 环境读不到版本，留空即可 */ }
    })();
    return () => { disposed = true; };
  }, []);

  // X10-175：运行日志——挂载时读取日志目录路径，供设置中心展示/打开/导出。
  const [logDir, setLogDir] = useState("");
  const [logMessage, setLogMessage] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    void invoke<unknown>("get_log_dir")
      .then((dir) => { if (!disposed) setLogDir(typeof dir === "string" ? dir : ""); })
      .catch(() => { /* 非 Tauri 环境读不到目录，留空 */ });
    return () => { disposed = true; };
  }, []);

  async function toggleAutostart(enabled: boolean) {
    const previous = autostartEnabled;
    setAutostartEnabled(enabled);
    setGeneralNotice(null);
    try {
      await invoke(enabled ? "plugin:autostart|enable" : "plugin:autostart|disable");
      setGeneralNotice(enabled ? "已开启开机自动启动。" : "已关闭开机自动启动。");
    } catch (error) {
      setAutostartEnabled(previous);
      setGeneralNotice(errorMessage(error, "无法修改开机自动启动。"));
    }
  }

  async function toggleHideDockIcon(hide: boolean) {
    const previous = appSettings;
    setAppSettings({ ...appSettings, hide_dock_icon: hide });
    setGeneralNotice(null);
    try {
      const saved = await invoke<Partial<AppSettingsView>>("set_app_settings", { settings: { ...appSettings, hide_dock_icon: hide } });
      setAppSettings(normalizeAppSettings(saved));
      setGeneralNotice(hide ? "已隐藏 Dock 图标，从屏幕顶部菜单栏图标使用 MirrorDock。" : "已恢复 Dock 图标。");
    } catch (error) {
      setAppSettings(previous);
      setGeneralNotice(errorMessage(error, "无法修改 Dock 图标设置。"));
    }
  }

  async function toggleAutoReconnect(enabled: boolean) {
    const previous = appSettings;
    setAppSettings({ ...appSettings, auto_reconnect: enabled });
    setGeneralNotice(null);
    try {
      const saved = await invoke<Partial<AppSettingsView>>("set_app_settings", { settings: { ...appSettings, auto_reconnect: enabled } });
      setAppSettings(normalizeAppSettings(saved));
      setGeneralNotice(enabled ? "已开启断线自动重连：无线掉线或数据线被拔掉后，会等待连接恢复并自动重建镜像（最多 15 分钟）。" : "已关闭自动重连：断开后需要手动重新连接。");
    } catch (error) {
      setAppSettings(previous);
      setGeneralNotice(errorMessage(error, "无法修改自动重连设置。"));
    }
  }

  // X10-95：选择录像保存文件夹。不选（取消）保持现状；选了立即持久化到后端。
  async function chooseRecordingDir() {
    setGeneralNotice(null);
    let picked: string | null = null;
    try {
      const result = await openFilePicker({ directory: true, multiple: false, title: "选择录像保存文件夹" });
      picked = typeof result === "string" ? result : null;
    } catch (error) {
      setGeneralNotice(errorMessage(error, "无法打开文件夹选择。"));
      return;
    }
    if (!picked) return; // 用户取消
    const previous = appSettings;
    setAppSettings({ ...appSettings, recording_dir: picked });
    try {
      const saved = await invoke<Partial<AppSettingsView>>("set_app_settings", { settings: { ...appSettings, recording_dir: picked } });
      setAppSettings(normalizeAppSettings(saved));
      setGeneralNotice(`录像将保存到：${picked}`);
    } catch (error) {
      setAppSettings(previous);
      setGeneralNotice(errorMessage(error, "无法使用这个录像保存位置。"));
    }
  }

  // 恢复默认录像目录（视频目录/MirrorDock）。
  async function resetRecordingDir() {
    const previous = appSettings;
    setAppSettings({ ...appSettings, recording_dir: null });
    setGeneralNotice(null);
    try {
      const saved = await invoke<Partial<AppSettingsView>>("set_app_settings", { settings: { ...appSettings, recording_dir: null } });
      setAppSettings(normalizeAppSettings(saved));
      setGeneralNotice("已恢复默认录像保存位置（本机视频目录下的 MirrorDock 文件夹）。");
    } catch (error) {
      setAppSettings(previous);
      setGeneralNotice(errorMessage(error, "无法恢复默认录像位置。"));
    }
  }
  // 检查更新（X10-47）：check → 发现新版则下载安装（验签由后端 updater 完成）→ 重启。
  const [updateState, setUpdateState] = useState<"idle" | "checking" | "installing">("idle");
  const [updateMessage, setUpdateMessage] = useState<string | null>(null);
  async function checkForUpdates() {
    logEvent("info", "checkForUpdates: start");
    setUpdateMessage(null);
    setUpdateState("checking");
    try {
      const update = await checkForUpdate();
      if (!update) {
        logEvent("info", "checkForUpdates: up-to-date");
        setUpdateMessage("当前已是最新版本。");
        setUpdateState("idle");
        return;
      }
      logEvent("info", `checkForUpdates: found ${update.version}`);
      setUpdateState("installing");
      setUpdateMessage(`发现新版本 ${update.version}，正在下载并安装…`);
      await update.downloadAndInstall();
      setUpdateMessage("更新已安装，应用即将重启…");
      await invoke("restart_app");
    } catch (error) {
      logEvent("error", `checkForUpdates failed: ${String(error)}`);
      setUpdateMessage(errorMessage(error, "检查或安装更新失败，请稍后再试，也可以到 GitHub 仓库的 Releases 页手动下载。"));
      setUpdateState("idle");
    }
  }

  // 在手机上打开「实体键盘」设置页（X10-46）：UHID 打字依赖手机端启用的布局。
  const [keyboardNotice, setKeyboardNotice] = useState<string | null>(null);
  const [keyboardBusy, setKeyboardBusy] = useState(false);
  async function openKeyboardSettings() {
    if (!readySerial) return;
    setKeyboardBusy(true);
    setKeyboardNotice(null);
    try {
      await invoke("open_keyboard_settings", { serial: readySerial });
      const notice = "已在手机【物理屏】打开「实体键盘」设置，请确认 scrcpy 键盘已启用「英语（美国）」布局。桌面模式镜像窗口不受影响；镜像窗口里按 MOD+k 也会在手机屏打开同一页面。";
      setKeyboardNotice(notice);
      setSettingsNotice(notice);
    } catch (error) {
      const text = errorMessage(error, "无法打开手机的键盘设置（设备可能未连接）。");
      setKeyboardNotice(text);
      setSettingsNotice(text);
    } finally {
      setKeyboardBusy(false);
    }
  }

  // X10-161：设置页万一一度落到 scrcpy 虚拟屏（白屏且虚拟屏无导航栏），
  // 用户可在按键映射页点这里恢复，无需关闭整个镜像。
  async function restoreDesktopView() {
    if (!readySerial) return;
    setKeyboardBusy(true);
    try {
      const note = await invoke<string>("restore_desktop_display", {
        serial: readySerial,
        package: options.desktop_mode ? options.desktop_app : null,
      });
      setKeyboardNotice(note);
    } catch (error) {
      setKeyboardNotice(errorMessage(error, "无法恢复桌面模式画面。"));
    } finally {
      setKeyboardBusy(false);
    }
  }

  // 桌面模式「虚拟屏启动的应用」候选（X10-53；X10-71 起带应用名并按设备缓存）：
  // 桌面模式相关设置出现在界面上时拉取一次。拉取失败不阻塞——用户仍可手动填包名。
  const [deviceApps, setDeviceApps] = useState<Record<string, DeviceApp[]>>({});
  // 应用清单读取失败原因（按设备 serial 留痕）：失败不得伪装成「设备没有应用」的空态。
  const [appsErrors, setAppsErrors] = useState<Record<string, string>>({});
  const deviceAppsInflight = useRef<Set<string>>(new Set());
  const [appsRefreshing, setAppsRefreshing] = useState(false);
  async function ensureDeviceApps(serial?: string | null, force = false) {
    if (!serial || (!force && deviceApps[serial]) || deviceAppsInflight.current.has(serial)) return;
    deviceAppsInflight.current.add(serial);
    setAppsErrors((prev) => {
      if (!(serial in prev)) return prev;
      const next = { ...prev };
      delete next[serial];
      return next;
    });
    try {
      const apps = await invoke<DeviceApp[]>("list_device_apps", { serial });
      setDeviceApps((prev) => ({ ...prev, [serial]: apps }));
    } catch (error) {
      // 失败与「真的零应用」必须可区分：错误单独留痕，列表回退空数组保证下游 memo 不崩。
      setAppsErrors((prev) => ({ ...prev, [serial]: errorMessage(error, "无法读取应用清单。") }));
      setDeviceApps((prev) => ({ ...prev, [serial]: [] }));
    } finally {
      deviceAppsInflight.current.delete(serial);
    }
  }

  async function refreshDeviceApps() {
    if (!appsTargetSerial || appsRefreshing) return;
    setAppsRefreshing(true);
    try {
      await ensureDeviceApps(appsTargetSerial, true);
    } finally {
      setAppsRefreshing(false);
    }
  }

  // X10-134 应用动作：启动 / 卸载。启动用 monkey 触发默认入口；卸载先弹显式
  // 确认（不可恢复），成功后清掉应用清单缓存，下次打开视图重新读真实状态。
  const [appActionBusy, setAppActionBusy] = useState<string | null>(null);
  const [appActionNotice, setAppActionNotice] = useState<{ text: string; error: boolean } | null>(null);

  async function launchDeviceApp(packageName: string) {
    if (!readySerial || appActionBusy) return;
    setAppActionBusy(packageName);
    setAppActionNotice(null);
    try {
      await invoke("launch_device_app", { serial: readySerial, package: packageName });
      setAppActionNotice({ text: `已在手机上打开 ${packageName}。`, error: false });
    } catch (error) {
      setAppActionNotice({ text: errorMessage(error, "应用没有在手机上打开。"), error: true });
    } finally {
      setAppActionBusy(null);
    }
  }

  // X10-218：主题化确认对话框（替代 window.confirm）。返回用户是否点了确认；
  // 遮罩点击 / Esc / 取消都算 false。卸载、删除等不可逆动作统一走这里。
  function askConfirm(options: {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }): Promise<boolean> {
    return new Promise((resolve) => {
      confirmResolveRef.current = resolve;
      setConfirmDialog({
        title: options.title,
        message: options.message,
        confirmLabel: options.confirmLabel ?? "确定",
        cancelLabel: options.cancelLabel ?? "取消",
        danger: options.danger ?? false,
      });
    });
  }
  function closeConfirm(ok: boolean) {
    confirmResolveRef.current?.(ok);
    confirmResolveRef.current = null;
    setConfirmDialog(null);
  }

  async function uninstallDeviceApp(packageName: string, appName: string) {
    if (!readySerial || appActionBusy) return;
    const ok = await askConfirm({
      title: "卸载应用",
      message: `确定在手机上卸载「${appName || packageName}」（${packageName}）吗？卸载后无法恢复；系统预装应用无法卸载。`,
      confirmLabel: "卸载",
      danger: true,
    });
    if (!ok) return;
    setAppActionBusy(packageName);
    setAppActionNotice(null);
    try {
      await invoke("uninstall_device_app", { serial: readySerial, package: packageName, keepData: false });
      setAppActionNotice({ text: `已卸载 ${appName || packageName}。`, error: false });
      setDeviceApps((prev) => {
        if (!readySerial) return prev;
        const next = { ...prev };
        delete next[readySerial];
        return next;
      });
    } catch (error) {
      setAppActionNotice({ text: errorMessage(error, "卸载没有完成。"), error: true });
    } finally {
      setAppActionBusy(null);
    }
  }

  // X10-167：导出应用的所有 APK 到本机「下载 / MirrorDock / APK / <包名>」。
  // 支持 split APK（一次拉取多个文件）；成功后定位到导出目录。
  async function exportDeviceApp(packageName: string, appName: string) {
    if (!readySerial || appActionBusy) return;
    setAppActionBusy(packageName);
    setAppActionNotice(null);
    try {
      const receipt = await invoke<ApkExportReceipt>("export_apk", { serial: readySerial, package: packageName });
      const summary = receipt.files.length > 1 ? `${receipt.files.length} 个文件（含 split 拆分包）` : "1 个文件";
      setAppActionNotice({ text: `已导出 ${appName || packageName}（${summary}，共 ${formatBytes(receipt.total_bytes)}）到 ${receipt.dir}。`, error: false });
      if (receipt.files.length > 0) {
        try { await revealItemInDir(receipt.files[0].path); } catch { /* 定位失败不影响成功提示。 */ }
      }
    } catch (error) {
      setAppActionNotice({ text: errorMessage(error, "APK 没有导出到本机。"), error: true });
    } finally {
      setAppActionBusy(null);
    }
  }

  // X10-136 电池与存储摘要：进入设备信息视图自动读取一次，可手动刷新；
  // 结果按设备标记，换设备后不显示旧数据。只读，不落盘。
  const [powerStorage, setPowerStorage] = useState<DevicePowerStorage | null>(null);
  const [powerSerial, setPowerSerial] = useState<string | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  // X10-150：设备中心「最近任务」。只记录真实完成的操作（截图/安装/录制），
  // 会话内存态、最多 8 条、不持久化——与预览模板的演示数据严格区分。
  const [recentTasks, setRecentTasks] = useState<RecentTask[]>([]);
  const recentTaskSeq = useRef(0);
  function pushRecentTask(title: string, status: RecentTask["status"]) {
    recentTaskSeq.current += 1;
    const entry: RecentTask = {
      id: recentTaskSeq.current,
      title,
      status,
      time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }),
    };
    setRecentTasks((prev) => [entry, ...prev].slice(0, 8));
  }

  async function loadPowerStorage(serial: string) {
    const generation = ++powerGenerationRef.current;
    setPowerBusy(true);
    try {
      const result = await invoke<DevicePowerStorage>("device_battery_storage", { serial });
      if (generation !== powerGenerationRef.current) return;
      setPowerStorage(result);
      setPowerSerial(serial);
    } catch (error) {
      if (generation !== powerGenerationRef.current) return;
      setPowerStorage(null);
      setPowerSerial(serial);
    } finally {
      if (generation === powerGenerationRef.current) setPowerBusy(false);
    }
  }

  // X10-181：设备信息整页快照——一次后端命令读齐电源/存储、亮度/音量、性能、存储分析，
  // 取代原来进入「设备信息」页的 4 条并发命令（底层 9 个 adb 子进程，开页卡顿主因）。
  // 数据按设备标记，换设备即失效；进入「设备信息」页自动读取一次，可手动刷新。
  const [infoSnapshot, setInfoSnapshot] = useState<DeviceInfoSnapshot | null>(null);
  const [infoSerial, setInfoSerial] = useState<string | null>(null);
  const [infoBusy, setInfoBusy] = useState(false);
  const [deviceControlError, setDeviceControlError] = useState<string | null>(null);
  const [deviceControlBusy, setDeviceControlBusy] = useState(false);
  const brightnessTimer = useRef<number | null>(null);
  // 快照/分析/电源三条读链路各自的世代守卫：换设备后旧请求的晚到响应（尤其失败响应）
  // 不得清空新设备数据或冒名报错。
  const infoGenerationRef = useRef(0);
  const storageGenerationRef = useRef(0);
  const powerGenerationRef = useRef(0);

  async function loadInfoSnapshot(serial: string) {
    const generation = ++infoGenerationRef.current;
    setInfoBusy(true);
    setDeviceControlError(null);
    const t0 = performance.now();
    try {
      const snap = await invoke<DeviceInfoSnapshot>("device_info_snapshot", { serial });
      if (generation !== infoGenerationRef.current) return;
      setInfoSnapshot(snap);
      setInfoSerial(serial);
      const ms = Math.round(performance.now() - t0);
      setInfoPerf((prev) => ({ ...prev, snapMs: ms }));
      console.info(`[perf] device_info_snapshot ${ms}ms`);
    } catch (error) {
      if (generation !== infoGenerationRef.current) return;
      setInfoSnapshot(null);
      setInfoSerial(serial);
      setDeviceControlError(errorMessage(error, "无法读取设备信息。"));
    } finally {
      if (generation === infoGenerationRef.current) setInfoBusy(false);
    }
  }

  async function commitBrightness(value: number) {
    if (!readySerial || deviceControlBusy) return;
    setDeviceControlBusy(true);
    try {
      await invoke("set_device_brightness", { serial: readySerial, value });
      setInfoSnapshot((prev) => (prev ? { ...prev, display: { ...prev.display, brightness: value } } : prev));
    } catch (error) {
      setDeviceControlError(errorMessage(error, "亮度没有调整。"));
    } finally {
      setDeviceControlBusy(false);
    }
  }

  async function commitVolume(value: number) {
    if (!readySerial || deviceControlBusy) return;
    setDeviceControlBusy(true);
    try {
      await invoke("set_device_volume", { serial: readySerial, value });
      setInfoSnapshot((prev) => (prev ? { ...prev, display: { ...prev.display, volume: value } } : prev));
    } catch (error) {
      setDeviceControlError(errorMessage(error, "音量没有调整。"));
    } finally {
      setDeviceControlBusy(false);
    }
  }

  // 滑条拖动 debounce 300ms：拖动过程中只更新本地 UI，松手停顿后提交一次，
  // 避免拖动整条亮度/音量把 adb 命令风暴压向手机。
  function onBrightnessInput(value: number) {
    setInfoSnapshot((prev) => (prev ? { ...prev, display: { ...prev.display, brightness: value } } : prev));
    if (brightnessTimer.current) window.clearTimeout(brightnessTimer.current);
    brightnessTimer.current = window.setTimeout(() => void commitBrightness(value), 300);
  }
  function onVolumeInput(value: number) {
    setInfoSnapshot((prev) => (prev ? { ...prev, display: { ...prev.display, volume: value } } : prev));
    if (brightnessTimer.current) window.clearTimeout(brightnessTimer.current);
    brightnessTimer.current = window.setTimeout(() => void commitVolume(value), 300);
  }

  // 卸载时清掉待提交的滑条定时器，避免组件销毁后仍发起 adb 写操作与 setState。
  useEffect(() => () => {
    if (brightnessTimer.current) window.clearTimeout(brightnessTimer.current);
  }, []);

  // X10-183：存储分析（df + du 顶层目录）改为独立异步读取。`du -sh` 递归遍历公共存储
  // 全部文件是「首次进设备信息卡 5 秒」的主因，已从 device_info_snapshot 快照移出；
  // 进页先渲染快数据（电量/亮度/音量/性能/总容量），环形图由这里后台拉到后填充。
  // 数据按设备标记，换设备即失效；进入「设备信息」页自动拉取一次，可手动刷新。
  const [storageAnalysis, setStorageAnalysis] = useState<StorageAnalysis | null>(null);
  const [storageSerial, setStorageSerial] = useState<string | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);

  async function loadStorageAnalysis(serial: string) {
    const generation = ++storageGenerationRef.current;
    setStorageBusy(true);
    setDeviceControlError(null);
    const t0 = performance.now();
    try {
      const analysis = await invoke<StorageAnalysis>("storage_analysis", { serial });
      if (generation !== storageGenerationRef.current) return;
      setStorageAnalysis(analysis);
      setStorageSerial(serial);
      const ms = Math.round(performance.now() - t0);
      setInfoPerf((prev) => ({ ...prev, storageMs: ms }));
      console.info(`[perf] storage_analysis ${ms}ms`);
    } catch (error) {
      if (generation !== storageGenerationRef.current) return;
      setStorageAnalysis(null);
      setStorageSerial(serial);
      setDeviceControlError(errorMessage(error, "无法读取存储分析。"));
    } finally {
      if (generation === storageGenerationRef.current) setStorageBusy(false);
    }
  }

  // X10-169：手机文件搜索。搜索是独立读操作，与快照互不干扰。
  const [searchResults, setSearchResults] = useState<PhoneSearchResult[] | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  async function runPhoneSearch(query: string) {
    if (!readySerial || searchBusy) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearchBusy(true);
    setSearchError(null);
    try {
      const results = await invoke<PhoneSearchResult[]>("search_phone_files", {
        serial: readySerial,
        query: trimmed,
      });
      setSearchResults(results);
    } catch (error) {
      setSearchResults([]);
      setSearchError(errorMessage(error, "搜索没有完成。"));
    } finally {
      setSearchBusy(false);
    }
  }

  // X10-71：按设备保存桌面模式偏好；只影响这台设备，其他设备与全局默认不动。
  // X10-90：数据源从前端 localStorage 迁到后端 app data（托盘等任意入口都能读），
  // localStorage 只作迁移来源，迁移成功后清除。
  const [desktopPrefs, setDesktopPrefs] = useState<Record<string, DesktopPref>>({});
  // X10-72：桌面模式模块的编辑目标独立于「镜像窗口」那张卡的目标，理由见
  // settingsTargetSerial 的重置 effect 注释——未插线的设备也要能提前配好。
  const [desktopTargetSerial, setDesktopTargetSerial] = useState<string | null>(null);
  function updateDesktopPref(serial: string, patch: Partial<DesktopPref>) {
    setDesktopPrefs((prev) => {
      const base = prev[serial] ?? { desktop_mode: options.desktop_mode, desktop_app: options.desktop_app };
      const next = { ...base, ...patch };
      const nextPrefs = { ...prev, [serial]: next };
      // X10-90：写后端持久化；失败如实提示，不假装保存成功。
      invoke("set_desktop_prefs", { prefs: nextPrefs }).catch((error: unknown) => {
        setSettingsNotice(errorMessage(error, "桌面模式配置无法保存，本次会话仍可使用。"));
      });
      return nextPrefs;
    });
  }

  // X10-90：挂载时把桌面模式偏好从 localStorage 迁到后端，再从后端拉取。
  // 一次性（空依赖）：后端是唯一持久层；迁移成功后清掉 localStorage，避免下次重复迁。
  // localStorage 里保留的数据结构 = Record<key, {desktop_mode, desktop_app}>（readDesktopPrefs
  // 已做校验），直接透传给后端即可；后端写盘时会再做一次键归一化。
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const legacy = readDesktopPrefs();
      const hasLegacy = Object.keys(legacy).length > 0;
      if (hasLegacy) {
        try {
          await invoke("set_desktop_prefs", { prefs: legacy });
          try { localStorage.removeItem("mirrordock.desktopPrefs"); } catch { /* 存储不可用则下次再迁 */ }
        } catch (error) {
          // 迁移失败：本次仍用 localStorage 的值兜底，不清 localStorage（下次启动重迁）。
          if (!cancelled) {
            setDesktopPrefs(legacy);
            setSettingsNotice(errorMessage(error, "桌面模式配置迁移失败，本次沿用本机原有配置。"));
          }
          return;
        }
      }
      try {
        const prefs = await invoke<Record<string, DesktopPref>>("get_desktop_prefs");
        // 后端返回 null/异常形态时兜底为空表，避免渲染期 Object.keys(null) 崩溃白屏。
        if (!cancelled) setDesktopPrefs(prefs ?? {});
      } catch (error) {
        if (!cancelled) {
          setSettingsNotice(errorMessage(error, "无法读取桌面模式配置。"));
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // X10-84 + X10-87：pref 键统一迁移到稳定 physical_serial。两个来源：
  //  ① 设备在线时反查：无线端点/adb serial → physical_serial（desktopPrefKeyFor）；
  //  ② 离线归一化：adb-<physical>-..._tcp 端点直接提取物理 id（normalizeDeviceIdentityKey）。
  // 同一物理设备的多个历史键（端点/ip/型号名）合并为一条，值保留「最近设置」——
  // 由于无法判断新旧，保留目标键已有值，仅清掉重复旧键，避免列表出现多行（用户实测
  // 一台设备显示 5 条桌面模式记录）。
  useEffect(() => {
    const devices = check?.devices;
    setDesktopPrefs((prev) => {
      let changed = false;
      const next: Record<string, DesktopPref> = { ...prev };
      for (const key of Object.keys(prev)) {
        // 设备在线时优先反查真实 physical；离线则用归一化规则。
        const stable = (devices && devices.length > 0)
          ? desktopPrefKeyFor(devices, key)
          : normalizeDeviceIdentityKey(key);
        if (stable && stable !== key) {
          if (!(stable in next)) next[stable] = prev[key];
          delete next[key];
          changed = true;
        }
      }
      if (changed) {
        // X10-90：键归一化后的整表回写后端。
        invoke("set_desktop_prefs", { prefs: next }).catch((error: unknown) => {
          setSettingsNotice(errorMessage(error, "桌面模式配置无法保存，本次会话仍可使用。"));
        });
      }
      return changed ? next : prev;
    });
    // 设备列表每次变化都重跑一次：设备上线时能反查出更多旧端点 → 继续归并。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check?.devices]);

  // 恢复默认设置时，各设备的桌面模式偏好一并清空——「默认」应意味着全部回到出厂值。
  function resetAllOptions() {
    updateOptions(defaultOptions);
    setDesktopPrefs(() => {
      // X10-90：清空后端持久层（localStorage 已在迁移后清除，无需再动）。
      invoke("set_desktop_prefs", { prefs: {} }).catch((error: unknown) => {
        setSettingsNotice(errorMessage(error, "桌面模式配置无法清空，本次会话仍可使用默认设置。"));
      });
      return {};
    });
  }

  function updateOptions(next: SessionOptions) {
    setOptions(next);
    // 设置一旦被改动，上一次「已应用 / 无需重启」的结论就不再适用，先清掉避免误导。
    setApplyNotice(null);
    try { localStorage.setItem("mirrordock.sessionOptions", JSON.stringify(next)); }
    catch { setSettingsNotice("本机设置无法保存，本次会话仍可使用这些选项。"); }
  }

  // X10-68：收藏/取消收藏设备。只影响本机显示排序，不动连接与授权。
  function toggleFavoriteDevice(serial: string) {
    setFavoriteDevices((prev) => {
      const next = prev.includes(serial) ? prev.filter((item) => item !== serial) : [...prev, serial];
      try { localStorage.setItem("mirrordock.favoriteDevices", JSON.stringify(next)); }
      catch { /* 保存失败只影响下次启动时的置顶，本次会话内仍然生效。 */ }
      return next;
    });
  }

  // 目标设备的会话结束后，设置目标回退到主会话，避免打到已结束的设备上。
  // 注意：只回退「镜像窗口」那张卡的目标（settingsTargetSerial）。桌面模式按设备
  // 的选择走独立的 desktopTargetSerial —— 用户要能在设备没插上时提前配好它，
  // 若跟着会话结束一起被清掉，这个模块就又变成"只能边连边配"。
  useEffect(() => {
    if (settingsTargetSerial && !activeSessionList.some((item) => item.serial === settingsTargetSerial)) {
      setSettingsTargetSerial(null);
    }
  }, [activeSessionList, settingsTargetSerial]);

  // 会话进行中应用新设置：镜像窗口会按新参数重新打开，画面会短暂中断。
  async function applyOptionsUpdate(next: SessionOptions) {
    updateOptions(next);
    setApplyingOptions(true);
    setApplyNotice(null);
    const targetSerial = settingsTargetSerial ?? session?.serial ?? null;
    // X10-71：桌面模式开关与虚拟屏应用按设备叠加——改其他设置时不会把这台
    // 设备的桌面模式偏好冲掉，反之亦然。X10-84：键统一为 physical_serial。
    const prefKey = desktopPrefKeyFor(check?.devices, targetSerial);
    const effective = composeOptionsWithDesktop(next, prefKey ? desktopPrefs[prefKey] ?? null : null);
    try {
      const result = await invoke<SessionUpdate>("update_session_options", {
        options: effective,
        // 只有开启录制时才生成文件名；后端在未开启录制时会忽略它。
        recordFileName: effective.record ? recordingFileName(new Date()) : null,
        // X10-27：多会话时作用于选中的设备；未选择时作用于主会话（真正持有镜像进程的设备优先）。
        serial: targetSerial,
      });
      setSessions((prev) => {
        if (result.session.serial == null) return prev;
        const next2 = prev.filter((item) => item.serial !== result.session.serial);
        return [...next2, result.session].sort((a, b) => (a.serial ?? "").localeCompare(b.serial ?? ""));
      });
      const targetLabel = targetSerial
        ? check?.devices.find((device) => device.serial === targetSerial)?.label ?? targetSerial
        : null;
      const prefix = targetLabel ? `「${targetLabel}」` : "";
      setApplyNotice(
        result.applied
          ? `${prefix}新设置已生效：镜像窗口已按新设置重新打开。`
          : result.note ?? "设置与当前会话一致，未重启镜像窗口。",
      );
    } catch (error) {
      setApplyNotice(errorMessage(error, "无法应用新设置。"));
    } finally {
      setApplyingOptions(false);
    }
  }

  async function applySessionOptions() {
    await applyOptionsUpdate(options);
  }

  // 全局快捷键处理器需要读到最新的 options / 设备 / 会话状态；用 ref 镜像，
  // 避免注册进快捷键的闭包拿到过期值。
  const shortcutsRef = useRef({ options, readySerial: null as string | null, proEdition, sessionActive });
  shortcutsRef.current = { options, readySerial: null, proEdition, sessionActive };

  // 会话进行中的系统级快捷键：截图 / 录制开关 / 轮换显示方向，组合可在设置页修改。
  // 仅在真实 Tauri 环境注册；浏览器 / 测试环境没有 __TAURI_INTERNALS__，直接跳过。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    if (!sessionActive) return;
    let cancelled = false;
    const toggleRecord = () => {
      const current = shortcutsRef.current;
      if (!current.proEdition) {
        setApplyNotice("录制是专业版功能，激活后即可使用。");
        return;
      }
      // X10-92：快捷键直接触发双通道录制启停，不再改动 record 设置项、不重启显示窗口。
      if (current.sessionActive) void toggleRecording();
      else setApplyNotice("请先开始镜像，再使用录制快捷键。");
    };
    const rotate = () => {
      const current = shortcutsRef.current;
      const next = { ...current.options, rotation: (current.options.rotation + 90) % 360 };
      if (current.sessionActive) void applyOptionsUpdate(next);
      else updateOptions(next);
    };
    const actions: [string, () => void][] = [
      [shortcuts.screenshot, () => { const serial = shortcutsRef.current.readySerial; if (serial) void captureScreen(serial); }],
      [shortcuts.record, toggleRecord],
      [shortcuts.rotate, rotate],
    ];
    void (async () => {
      try {
        for (const [key, action] of actions) {
          if (cancelled) return;
          await register(key, (event) => {
            if (event.state === "Pressed") action();
          });
        }
      } catch {
        // 全局快捷键注册失败（如被系统占用）不阻断镜像；主窗口内的操作始终可用。
        setApplyNotice(null);
      }
    })();
    return () => { cancelled = true; void unregisterAll().catch(() => { /* 会话已结束时注销失败无需处理 */ }); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionActive, shortcuts]);

  async function refreshDevices() {
    setIsChecking(true);
    try {
      setCheck(await invoke<AdbCheck>("check_adb_devices"));
    } catch {
      setCheck({
        adb_available: false,
        scrcpy_available: false,
        devices: [],
        diagnostic: "无法读取连接状态。请关闭后重新打开 MirrorDock。",
      });
    } finally {
      setIsChecking(false);
    }
  }

  useEffect(() => {
    try { setSelectedSerial(localStorage.getItem("mirrordock.lastDeviceSerial")); } catch { /* Storage may be unavailable. */ }
    void refreshDevices();
    void refreshTrustedDevices();
    void refreshRecentDevices();
    void refreshEntitlement();
  }, []);

  // X10-84：设备列表由后端 watcher 事件驱动（devices-changed），不再前端高频轮询。
  // 后端每 2s 探一次、仅在设备集合变化时 emit；首次挂载仍主动拉一次保证首屏有数据。
  // 手动「重新检查」入口保留。adb 调用已在后端带超时兜底（X10-84），卡死不再拖死 UI。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    const pull = () => {
      invoke<AdbCheck>("check_adb_devices", { silent: true })
        .then((next) => { if (!disposed) setCheck(next); })
        .catch(() => { /* 失败保持上一次结果，不闪烁、不打断 */ });
    };
    // 首屏由上方 refreshDevices 拉取；这里只订阅后续设备变化，避免启动时重复 ADB 检查。
    void listen("devices-changed", pull)
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  async function refreshEntitlement() {
    try {
      setEntitlement(await invoke<EntitlementView>("entitlement_status"));
      setLicenseError(null);
    } catch (error) {
      setEntitlement(null);
      setLicenseError(errorMessage(error, "无法读取授权状态，功能按免费版呈现。"));
    }
  }

  // 激活离线完成：许可证只发往本地后端验签，密钥原文不会被写入任何日志。
  async function activateLicense() {
    setLicenseBusy(true);
    setLicenseMessage(null);
    setLicenseError(null);
    try {
      const view = await invoke<EntitlementView>("entitlement_activate", { licenseKey: licenseInput.trim() });
      setEntitlement(view);
      setLicenseInput("");
      setLicenseMessage("专业版已激活：MP4 录制现已可用。授权保存在本机。");
    } catch (error) {
      setLicenseError(errorMessage(error, "激活失败，请检查许可证后重试。"));
    } finally {
      setLicenseBusy(false);
    }
  }

  // 撤销只删除本机的授权状态文件，不影响许可证本身（可重新激活同一密钥）。
  async function deactivateLicense() {
    setLicenseBusy(true);
    setLicenseMessage(null);
    setLicenseError(null);
    try {
      const view = await invoke<EntitlementView>("entitlement_deactivate");
      setEntitlement(view);
      setLicenseMessage("已撤销本机的专业版授权。录制功能回到免费版状态。");
    } catch (error) {
      setLicenseError(errorMessage(error, "撤销授权失败，请重试。"));
    } finally {
      setLicenseBusy(false);
    }
  }

  // X10-85：首页不再展示最近设备列表，但数据仍在后端记录（供无线重连）。
  // refreshRecentDevices 仅用于启动镜像后让后端完成记录写入，UI 不消费返回值。
  async function refreshRecentDevices() {
    try {
      await invoke<RecentDevice[]>("list_recent_devices");
    } catch (error) {
      setRecentMessage(errorMessage(error, "无法读取本机最近使用的设备记录。"));
    }
  }

  // 客户端侧取消授权（X10-32）：关手机调试开关 + 断开全部无线连接 + 清本机记录，
  // 并打开手机的开发者选项引导本人完成「撤销 USB 调试授权」（清除授权记录
  // 只能手机端做，这是 Android 的安全设计）。成功后这台设备立即从列表移除（X10-33）。
  async function revokeDeviceAccess(serial: string) {
    setRevoking(true);
    setRevokeArmedSerial(null);
    setRevokeNotice(null);
    try {
      const receipt = await invoke<{ steps: string[] }>("revoke_device_access", { serial });
      setRevokeNotice({ text: receipt.steps.join(" "), error: false });
      hideRevokedSerial(serial);
      await refreshDevices();
      await refreshRecentDevices();
    } catch (error) {
      setRevokeNotice({ text: errorMessage(error, "无法完成取消授权，请稍后重试。"), error: true });
    } finally {
      setRevoking(false);
    }
  }

  // 无线设备的连接端口每次重新开启无线调试都可能变化，因此这里不承诺一定能连上。
  async function reconnectRecentDevice(endpoint: string) {
    setRecentMessage(null);
    try {
      await invoke("connect_wireless_device", { endpoint });
      setRecentMessage("已发送连接请求。若手机重启过无线调试，端口可能已变化，需重新配对。");
      await refreshDevices();
    } catch (error) {
      setRecentMessage(errorMessage(error, "这条记录无法直接连接，请在「无线」页重新配对。"));
    }
  }

  async function refreshTrustedDevices() {
    try {
      // 后端返回 null/异常形态时兜底为空数组，避免渲染期 trustedDevices.length 崩溃白屏。
      setTrustedDevices((await invoke<TrustedWirelessDevice[]>("list_trusted_wireless_devices")) ?? []);
    } catch (error) {
      setTrustedDevices([]);
      setWirelessMessage(errorMessage(error, "无法读取本机已保存的无线设备列表。"));
    }
  }

  async function startMirroring(serial: string) {
    setSelectedSerial(serial);
    setIsLaunching(true);
    setLaunchingSerial(serial);
    setLaunchError(null);
    setApplyNotice(null);
    try {
      // X10-71：这台设备自己的桌面模式偏好（若有）叠加在全局设置之上。
      // X10-84：pref 键统一为 physical_serial——serial 是无线端点会变，直接当键会查空。
      const prefKey = desktopPrefKeyFor(check?.devices, serial);
      const effective = composeOptionsWithDesktop(options, prefKey ? desktopPrefs[prefKey] ?? null : null);
      await invoke("start_mirroring", {
        serial,
        options: effective,
        // 只有开启录制时才生成文件名；后端在未开启录制时会忽略它。
        recordFileName: effective.record ? recordingFileName(new Date()) : null,
      });
      try { localStorage.setItem("mirrordock.lastDeviceSerial", serial); } catch { setSettingsNotice("无法保存最近设备，本次连接不受影响。"); }
      // 启动成功后端才记入最近设备，这里同步刷新以反映新的排序。
      void refreshRecentDevices();
    } catch (error) {
      setLaunchError(errorMessage(error, "无法启动镜像窗口。请重新检查连接后再试。"));
    } finally {
      setIsLaunching(false);
      setLaunchingSerial(null);
    }
  }

  // 结束镜像：默认结束全部会话；传入 serial 时只结束该设备的会话（X10-27）。
  // stoppingSerial 让「这台设备的结束按钮」单独显示进行中，其它设备不受影响。
  async function stopMirroring(serial?: string) {
    setIsStopping(true);
    setStoppingSerial(serial ?? null);
    setLaunchError(null);
    try {
      await invoke("stop_mirroring", { serial: serial ?? null });
      // 会话已结束，上一次「新设置已生效」的提示不再有意义。
      setApplyNotice(null);
    } catch (error) {
      setLaunchError(errorMessage(error, "无法结束镜像会话，请手动关闭镜像窗口。"));
    } finally {
      setIsStopping(false);
      setStoppingSerial(null);
    }
  }

  // 开发者中心自动发现：手机无线调试的配对页 / 主页会通过 mDNS 广播地址。
  // Android 不提供配对二维码，6 位配对码仍需用户从手机屏幕读取后手动填写。
  async function discoverWirelessEndpoints() {
    setDiscovering(true);
    setDiscoverMessage(null);
    try {
      const found = await invoke<WirelessServices>("discover_pairing_services");
      const filled: string[] = [];
      if (found.pairing.length > 0) { setPairEndpoint(found.pairing[0]); filled.push("配对地址"); }
      if (found.connect.length > 0) { setConnectEndpoint(found.connect[0]); filled.push("连接地址"); }
      if (filled.length === 0) {
        setDiscoverMessage("未发现服务。让手机停在「使用配对码配对设备」或无线调试主页面再试。");
      } else {
        setDiscoverMessage(`已自动填入${filled.join("与")}，配对码以手机屏幕为准。`);
      }
    } catch (error) {
      setDiscoverMessage(errorMessage(error, "自动发现不可用。"));
    } finally {
      setDiscovering(false);
    }
  }

  async function refreshLockReport(serial: string) {
    try {
      const report = await invoke<DeviceLockReport>("device_lock_report", { serial });
      setLockReports((prev) => ({ ...prev, [serial]: report }));
    } catch {
      // 锁屏便签读不到就不显示该设备的便签，不打断其它状态展示。
    }
  }

  // 只点亮屏幕：不解锁、不输入任何凭据。安全锁屏仍需你本人在手机上解锁。
  async function wakeDevice(serial: string) {
    setLockBusy(true);
    setLockError(null);
    try {
      await invoke("wake_device", { serial });
      await refreshLockReport(serial);
    } catch (error) {
      setLockError(errorMessage(error, "无法点亮手机屏幕。"));
    } finally {
      setLockBusy(false);
    }
  }

  // 截图：把手机当前画面保存到这台电脑的「图片 / MirrorDock」。
  // 受保护页面（支付、密码输入等）由 Android 自行屏蔽，截出来是黑屏——这是系统行为，
  // 不是故障，MirrorDock 也不会尝试绕过它。
  async function captureScreen(serial: string) {
    setScreenshotBusy(true);
    setScreenshotError(null);
    try {
      const saved = await invoke<Screenshot>("capture_screenshot", {
        serial,
        fileName: screenshotFileName(new Date()),
      });
      setScreenshot(saved);
      if (saved) pushRecentTask(`${saved.file_name} 已保存`, "done");
    } catch (error) {
      setScreenshot(null);
      setScreenshotError(errorMessage(error, "无法保存截图。"));
      pushRecentTask(`截图失败：${errorMessage(error, "无法保存截图。")}`, "failed");
    } finally {
      setScreenshotBusy(false);
    }
  }

  // X10-139 一键全部截图：对所有就绪设备各截一张，文件名带序列号避免同秒覆盖；
  // 单台失败不阻断其他设备，结论逐台展示。
  async function captureAllScreens() {
    const targets = (check?.devices ?? []).filter((device) => device.state === "ready");
    if (targets.length === 0) {
      setMultiCaptureSummary("没有就绪的手机可截图；先在「连接」页连上并授权设备。");
      return;
    }
    setScreenshotBusy(true);
    setMultiCaptureSummary(null);
    let done = 0;
    const failures: string[] = [];
    for (const device of targets) {
      const fileName = screenshotFileNameForDevice(new Date(), device.serial);
      try {
        await invoke<Screenshot>("capture_screenshot", { serial: device.serial, fileName });
        done += 1;
      } catch (error) {
        failures.push(`${displayLabels[device.serial] ?? device.label}：${errorMessage(error, "截图失败")}`);
      }
    }
    setScreenshotBusy(false);
    setMultiCaptureSummary(
      `全部截图结束：${done}/${targets.length} 台成功，保存在「图片 / MirrorDock」。` +
        (failures.length > 0 ? `失败：${failures.join("；")}` : ""),
    );
    pushRecentTask(`全部截图：${done}/${targets.length} 台成功`, failures.length > 0 ? "failed" : "done");
  }

  // 撤销：删除刚刚保存的那张截图。只删这一个文件，不动其它内容。
  async function undoCapture() {
    if (!screenshot) return;
    setScreenshotBusy(true);
    setScreenshotError(null);
    try {
      await invoke("delete_screenshot", { fileName: screenshot.file_name });
      setScreenshot(null);
    } catch (error) {
      setScreenshotError(errorMessage(error, "无法删除这张截图。"));
    } finally {
      setScreenshotBusy(false);
    }
  }

  async function revealCapture() {
    if (!screenshot) return;
    setScreenshotError(null);
    try {
      await revealItemInDir(screenshot.path);
    } catch (error) {
      setScreenshotError(errorMessage(error, "无法打开截图所在的文件夹。"));
    }
  }

  // X10-92（方案甲）：开始/结束录制。走独立录制通道（start_recording/stop_recording），
  // 显示窗口全程不重启。何时录、录多久完全由用户决定——这与设置项「启用屏幕录制功能」
  // （仅作能力开关）解耦。文件名沿用既有时间戳格式，与旧行为一致。
  async function toggleRecording() {
    if (!proEdition) {
      setRecordingError("录制是专业版功能，激活后即可使用。");
      return;
    }
    setRecordingBusy(true);
    setRecordingError(null);
    try {
      if (recording?.active) {
        const stopped = await invoke<Recording | null>("stop_recording", {});
        if (stopped) { setRecording(stopped); pushRecentTask(`${stopped.file_name} 已保存`, "done"); }
        else setRecording(null);
      } else {
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        const started = await invoke<Recording>("start_recording", {
          fileName: `mirrordock-record-${stamp}.mp4`,
        });
        setRecording(started);
        if (started) pushRecentTask(`${started.file_name} 录制中`, "active");
      }
    } catch (error) {
      setRecordingError(errorMessage(error, recording?.active ? "无法结束录制。" : "无法开始录制。"));
      // X10-99：结束录制报错（如后端核验「没产出文件」）时，后端的录制状态其实已清，
      // 前端不能还把按钮停在「录制中」——把本地状态一并复位，托盘/按钮回到「开始录制」。
      if (recording?.active) setRecording(null);
    } finally {
      setRecordingBusy(false);
    }
  }

  // 撤销：删除这段录像。正在录制中的文件会被后端拒绝，界面如实展示原因。
  async function removeRecording() {
    if (!recording) return;
    setRecordingBusy(true);
    setRecordingError(null);
    try {
      await invoke("delete_recording", { fileName: recording.file_name });
      setRecording(null);
    } catch (error) {
      setRecordingError(errorMessage(error, "无法删除这段录像。"));
    } finally {
      setRecordingBusy(false);
    }
  }

  async function revealRecording() {
    if (!recording) return;
    setRecordingError(null);
    try {
      await revealItemInDir(recording.path);
    } catch (error) {
      setRecordingError(errorMessage(error, "无法打开录像所在的文件夹。"));
    }
  }

  // X10-170：把录屏 .mp4 转成 GIF（本机 ffmpeg，同目录同名 .gif）。
  const [gifBusy, setGifBusy] = useState(false);
  const [gifResult, setGifResult] = useState<GifExportReceipt | null>(null);

  async function convertRecordingToGif() {
    if (!recording || gifBusy) return;
    setGifBusy(true);
    setRecordingError(null);
    setGifResult(null);
    try {
      const receipt = await invoke<GifExportReceipt>("convert_recording_to_gif", {
        input: recording.path,
      });
      setGifResult(receipt);
      pushRecentTask(`${receipt.file_name} 已生成`, "done");
    } catch (error) {
      setRecordingError(errorMessage(error, "视频转 GIF 没有完成。"));
    } finally {
      setGifBusy(false);
    }
  }

  // ---- X10-131 定时录制计划 ---------------------------------------------
  // 计划只在本应用运行时触发：到点自动 start_recording，时长到自动 stop。
  // 录制依赖显示会话，若到点时设备没有会话，adb 会失败并如实写进运行日志。

  function pushPlanLog(planName: string, text: string, error: boolean) {
    setPlanRunLog((prev) => [{ at: Date.now(), planName, text, error }, ...prev].slice(0, 20));
  }

  function addRecordPlan() {
    const name = draftPlan.name.trim() || `计划 ${recordPlans.length + 1}`;
    const duration = Number(draftPlan.duration);
    if (!/^\d{2}:\d{2}$/.test(draftPlan.time) || !Number.isInteger(duration) || duration < 1 || duration > 240) {
      setRecordingError("计划时长需为 1–240 分钟的整数，时间需为 HH:MM。");
      return;
    }
    const plan: RecordPlan = { id: newLocalId(), name, time: draftPlan.time, durationMin: duration, enabled: true, network: draftPlan.network };
    const next = [...recordPlans, plan];
    setRecordPlans(next);
    writeRecordPlans(next);
    setRecordingError(null);
  }

  function toggleRecordPlan(id: string) {
    const next = recordPlans.map((plan) => (plan.id === id ? { ...plan, enabled: !plan.enabled } : plan));
    setRecordPlans(next);
    writeRecordPlans(next);
  }

  function removeRecordPlan(id: string) {
    const next = recordPlans.filter((plan) => plan.id !== id);
    setRecordPlans(next);
    writeRecordPlans(next);
    if (planStopRef.current?.planId === id) planStopRef.current = null;
    delete planLastRunRef.current[id];
  }

  async function runPlanRecording(plan: RecordPlan) {
    if (!proEdition) {
      pushPlanLog(plan.name, "未执行：录制是专业版功能，激活后计划才会开始。", true);
      return;
    }
    // start_recording 在途时直接忽略重复点击，避免产生重复录制。
    if (planStartingId) return;
    setPlanStartingId(plan.id);
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    try {
      const started = await invoke<Recording>("start_recording", { fileName: `mirrordock-record-${stamp}.mp4` });
      setRecording(started);
      planStopRef.current = { at: Date.now() + plan.durationMin * 60000, planId: plan.id };
      pushPlanLog(plan.name, `已按计划开始录制，${plan.durationMin} 分钟后自动结束。`, false);
    } catch (error) {
      pushPlanLog(plan.name, errorMessage(error, "计划录制未能开始（到点时设备需要有运行中的镜像会话）。"), true);
    } finally {
      setPlanStartingId(null);
    }
  }

  async function stopPlanRecording(planId: string) {
    const plan = recordPlans.find((item) => item.id === planId);
    const planName = plan?.name ?? "定时计划";
    try {
      const stopped = await invoke<Recording | null>("stop_recording", {});
      setRecording(stopped);
      pushPlanLog(planName, "计划时长已到，录制已结束。", false);
    } catch (error) {
      // 结束失败时后端状态已清（与手动结束同一语义），本地同步复位。
      setRecording(null);
      pushPlanLog(planName, errorMessage(error, "计划结束录制时出现问题。"), true);
    }
  }

  // 调度循环：每 20 秒检查一次到点计划与到期停止。ref 存放「当天已触发」与
  // 「计划停止时刻」，避免依赖抖动导致重复触发。
  useEffect(() => {
    const timer = setInterval(() => {
      const now = new Date();
      const pending = planStopRef.current;
      if (pending && Date.now() >= pending.at) {
        planStopRef.current = null;
        void stopPlanRecording(pending.planId);
        return;
      }
      if (pending || recording?.active) return;
      for (const plan of recordPlans) {
        const lastRun = planLastRunRef.current[plan.id];
        if (!isRecordPlanDue(plan, now, lastRun)) continue;
        planLastRunRef.current[plan.id] = dateKey(now);
        void runPlanRecording(plan);
        break;
      }
    }, 20000);
    return () => clearInterval(timer);
    // recordPlans / recording 变化时重建循环；其余依赖经 ref 读取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordPlans, recording?.active]);

  // 发送文件：由用户通过系统文件选择器明确挑选，MirrorDock 不替用户选。
  // 文件内容直接经 adb 传到手机，不经过前端、不入日志。
  async function previewDiagnostics() {
    setDiagnosticsBusy(true);
    setDiagnosticsError(null);
    setDiagnosticsMessage(null);
    try {
      setDiagnostics(await invoke<DiagnosticsPreviewData>("diagnostics_preview"));
    } catch (error) {
      setDiagnosticsError(errorMessage(error, "无法生成诊断预览。"));
    } finally {
      setDiagnosticsBusy(false);
    }
  }

  async function exportDiagnostics() {
    if (!diagnostics) return;
    setDiagnosticsBusy(true);
    setDiagnosticsError(null);
    setDiagnosticsMessage(null);
    try {
      // 系统保存对话框：取消选择不算错误。
      const path = await saveFilePicker({
        defaultPath: `MirrorDock-诊断-${localTimestamp(new Date())}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      const receipt = await invoke<DiagnosticsReceipt>("export_diagnostics", { path });
      setDiagnosticsMessage(`诊断包已保存：${receipt.path}（${receipt.events} 条事件，${formatBytes(receipt.bytes)}）`);
    } catch (error) {
      setDiagnosticsError(errorMessage(error, "诊断包导出失败。"));
    } finally {
      setDiagnosticsBusy(false);
    }
  }

  // 伴侣 App 配对：开始后每 2 秒轮询状态展示事件流；二维码只在前端内存生成。
  async function beginPairing() {
    setPairingBusy(true);
    setPairingError(null);
    setPairingQr(null);
    try {
      const offer = await invoke<PairingOffer>("companion_begin_pairing");
      setPairingOffer(offer);
      void loadPairedDevices();
      setPairingStatus({ phase: "listening", resident: false, events: [], offer });
      try {
        const { default: QRCode } = await import("qrcode");
        setPairingQr(await QRCode.toDataURL(pairingPayload(offer), { width: 220, margin: 1 }));
      } catch {
        // 渲染环境不支持 canvas 时退化为只显示配对码，可手动输入。
      }
    } catch (error) {
      setPairingError(errorMessage(error, "无法开始配对。"));
    } finally {
      setPairingBusy(false);
    }
  }

  async function stopPairing() {
    setPairingBusy(true);
    try {
      await invoke("companion_end_pairing");
      setPairingOffer(null);
      setPairingStatus(null);
      setPairingQr(null);
    } catch (error) {
      setPairingError(errorMessage(error, "结束配对失败。"));
    } finally {
      setPairingBusy(false);
    }
  }

  // 已配对设备列表：进页面加载一次；配对/移除后手动刷新。
  async function loadPairedDevices() {
    try {
      // 后端返回 null/异常形态时兜底为空数组，避免渲染期 pairedDevices.length 崩溃白屏。
      const devices = await invoke<PairedCompanion[]>("companion_paired_devices");
      setPairedDevices(devices ?? []);
    } catch { /* 台账读不到就保持现有显示，不挡主流程。 */ }
  }

  // M4-2 常驻通道开关。开启后伴侣 App 里「连接上次配对的电脑」可免扫码直连。
  async function startResident() {
    setResidentBusy(true);
    setResidentMessage(null);
    setResidentNotice(null);
    try {
      const port = await invoke<number>("companion_begin_resident");
      setResidentActive(true);
      setResidentPort(port);
      // 如实告知边界（X10-64）：端口只在扫码配对的那一刻交给手机，桌面端无法
      // 主动通知已经断开的手机。此前在关闭状态下配对过的设备必须重新扫一次码，
      // 否则「连接上次配对的电脑」会一直显示没有可直连的电脑。
      setResidentNotice(
        `常驻通道已开启（端口 ${port}）。端口在扫码配对时才会交给手机：手机上若提示「没有可直连的电脑」，请在手机上重新扫一次码。`
      );
    } catch (error) {
      setResidentMessage(errorMessage(error, "常驻通道开启失败。"));
    } finally {
      setResidentBusy(false);
    }
  }

  async function stopResident() {
    setResidentBusy(true);
    setResidentMessage(null);
    setResidentNotice(null);
    try {
      await invoke("companion_end_resident");
      setResidentActive(false);
      setResidentPort(null);
    } catch (error) {
      setResidentMessage(errorMessage(error, "常驻通道关闭失败。"));
    } finally {
      setResidentBusy(false);
    }
  }

  // 挂载时同步一次常驻状态（应用重启后仍显示真实的监听状态）。
  useEffect(() => {
    invoke<PairingStatus>("companion_pairing_status")
      .then((status) => setResidentActive(status.resident === true))
      .catch(() => { /* 状态读不到保持默认，不打断页面。 */ });
    return () => {};
  }, []);

  async function unpairDevice(pairingId: string) {
    try {
      setPairedDevices(await invoke<PairedCompanion[]>("companion_unpair_device", { pairingId }));
    } catch (error) {
      setPairingError(errorMessage(error, "移除配对设备失败。"));
    }
  }

  useEffect(() => {
    void loadPairedDevices();
    return () => {};
  }, []);

  useEffect(() => {
    if (!pairingOffer && !residentActive) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await invoke<PairingStatus>("companion_pairing_status");
        if (!disposed) setPairingStatus(status);
      } catch { /* 配对状态是附加信息，读不到保持上次结果。 */ }
      if (!disposed) timer = setTimeout(() => void poll(), 2000);
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [pairingOffer, residentActive]);

  async function sendFileTo(serial: string) {
    setTransferMessage(null);
    setTransferError(null);
    let picked: string | string[] | null;
    try {
      picked = await openFilePicker({ multiple: false, title: "选择要发送到手机的文件" });
    } catch (error) {
      setTransferError(errorMessage(error, "无法打开文件选择器。"));
      return;
    }
    // 用户取消选择不算错误，界面回到原样即可。
    if (typeof picked !== "string" || picked.length === 0) return;
    setTransferBusy(true);
    try {
      const receipt = await invoke<TransferReceipt>("send_file_to_device", { serial, localPath: picked });
      // X10-75：说清是**哪个文件**发到了哪里，不写"已发送"这种含糊的话。
      setTransferMessage(`已把「${receipt.file_name}」发送到手机（手机「下载 / MirrorDock」）。`);
      // 发送成功后设备目录内容已变化，让下一次列表请求重新拉取。
      setDeviceFiles(null);
    } catch (error) {
      setTransferError(errorMessage(error, "文件没有传到手机上。"));
    } finally {
      setTransferBusy(false);
    }
  }

  async function refreshDeviceFiles(serial: string) {
    const generation = ++filesGenerationRef.current;
    setTransferBusy(true);
    setTransferError(null);
    try {
      const files = await invoke<string[]>("list_device_files", { serial });
      if (generation !== filesGenerationRef.current) return;
      setDeviceFiles(files);
    } catch (error) {
      if (generation !== filesGenerationRef.current) return;
      setTransferError(errorMessage(error, "无法读取手机上的文件列表。"));
      // 读取失败时不要留下"上次的结果"冒充当前状态——那会让用户以为
      // 手机上的文件还在。置空让它回到"尚未读取"的诚实状态。
      setDeviceFiles(null);
    } finally {
      if (generation === filesGenerationRef.current) setTransferBusy(false);
    }
  }

  // X10-129 批量安装：一次挑多个 APK，逐个交给后端安装。
  async function pickApksBatch() {
    setApkError(null);
    setApkMessage(null);
    let picked: string | string[] | null;
    try {
      picked = await openFilePicker({
        multiple: true,
        title: "选择要安装到手机的 APK（可多选）",
        filters: [{ name: "Android 安装包", extensions: ["apk"] }],
      });
    } catch (error) {
      setApkError(errorMessage(error, "无法打开文件选择器。"));
      return;
    }
    // 用户取消选择不算错误，界面回到原样即可。
    const paths = Array.isArray(picked) ? picked.filter((path) => path.length > 0) : [];
    if (paths.length === 0) return;
    const added = mergeBatchApks(paths);
    if (added === 0) {
      setApkMessage("所选 APK 都已在安装队列中，未重复添加。");
    } else {
      setApkMessage(
        `已加入 ${added} 个 APK 到安装队列${added < paths.length ? `，${paths.length - added} 个重复已跳过` : ""}。`,
      );
    }
  }

  // 文件选择器与拖放共用的入队逻辑：按路径去重追加，绝不整队覆盖已挑选内容。
  // 计数用当前渲染闭包，落库仍走函数式更新再对最新 prev 去重一次。
  function mergeBatchApks(paths: string[]): number {
    const known = new Set(batchApks.map((item) => item.path));
    const fresh = paths.filter((path) => !known.has(path));
    if (fresh.length === 0) return 0;
    setBatchApks((prev) => {
      const prevKnown = new Set(prev.map((item) => item.path));
      return [
        ...prev,
        ...fresh
          .filter((path) => !prevKnown.has(path))
          .map((path) => ({ name: path.split(/[\\/]/).pop() ?? path, path, status: "pending" as const })),
      ];
    });
    return fresh.length;
  }

  // 批量安装执行：逐个调用后端，单个失败不阻断后续；「停止」在每步之间生效。
  // mode="failed" 时只重跑状态为 failed 的条目（失败项重试）。
  async function installBatch(serial: string, mode: "all" | "failed" = "all") {
    const targets = mode === "failed" ? batchApks.filter((item) => item.status === "failed") : batchApks;
    if (targets.length === 0) return;
    if (mode === "failed") {
      const targetPaths = new Set(targets.map((item) => item.path));
      setBatchApks((prev) => prev.map((entry) =>
        targetPaths.has(entry.path) ? { ...entry, status: "pending", message: undefined } : entry));
    }
    setBatchBusy(true);
    batchCancelRef.current = false;
    setApkError(null);
    setApkMessage(null);
    let done = 0;
    let failed = 0;
    try {
      for (const item of targets) {
        if (batchCancelRef.current) break;
        const index = batchApks.indexOf(item);
        setBatchApks((prev) => prev.map((entry, i) => (i === index ? { ...entry, status: "installing", message: undefined } : entry)));
        try {
          const receipt = await invoke<ApkInstallReceipt>("install_apk_to_device", { serial, apkPath: item.path });
          setBatchApks((prev) => prev.map((entry, i) => (i === index ? { ...entry, status: "done", message: receipt.summary } : entry)));
          done += 1;
        } catch (error) {
          setBatchApks((prev) => prev.map((entry, i) => (i === index ? { ...entry, status: "failed", message: errorMessage(error, "安装失败。") } : entry)));
          failed += 1;
        }
      }
      const skipped = targets.length - done - failed;
      if (mode === "failed") {
        setApkMessage(
          `失败项重试结束：${done} 个成功${failed > 0 ? `，${failed} 个仍失败` : ""}${skipped > 0 ? `，${skipped} 个未执行` : ""}。`,
        );
      } else {
        setApkMessage(
          `批量安装结束：${done} 个成功${failed > 0 ? `，${failed} 个失败` : ""}${skipped > 0 ? `，${skipped} 个未执行` : ""}。` +
            "安装过程手机上可能逐个出现确认，需要你本人同意。",
        );
      }
      pushRecentTask(
        mode === "failed"
          ? `失败项重试：${done} 个成功${failed > 0 ? ` · ${failed} 个仍失败` : ""}`
          : `批量安装：${done} 个成功${failed > 0 ? ` · ${failed} 个失败` : ""}`,
        failed > 0 ? "failed" : "done",
      );
    } finally {
      setBatchBusy(false);
    }
  }

  // X10-137 拖入多个 APK → 全部加入批量安装队列并切到安装页；不再像以前那样
  // 只装第一个、其余静默丢弃。队列按路径去重追加，不覆盖已挑选的内容。
  function enqueueDroppedApks(apks: string[]) {
    const added = mergeBatchApks(apks);
    openView("install");
    setDropInstallNotice({
      kind: "info",
      text: added === 0
        ? "拖入的 APK 都已在安装队列中，未重复添加。"
        : `已把 ${added} 个 APK 加入批量安装队列${added < apks.length ? `，${apks.length - added} 个重复已跳过` : ""}；到「批量安装」页选择手机后点「开始批量安装」。`,
    });
  }

  // X10-212：对齐原型 removeApk——从安装队列移除单项；安装进行中锁定，避免状态机索引错位。
  function removeBatchApk(index: number) {
    if (batchBusy) return;
    setBatchApks((prev) => prev.filter((_, current) => current !== index));
  }

  // -- X10-161 相册媒体库 --

  async function refreshGallery() {
    if (!transferDeviceSerial) return;
    const requestSerial = transferDeviceSerial;
    const deviceChanged = galleryRequestSerialRef.current !== requestSerial;
    const generation = galleryGenerationRef.current + 1;
    galleryGenerationRef.current = generation;
    if (deviceChanged) {
      setGalleryItems(null);
      setGallerySelected(new Set());
      setGalleryFetched({});
      setGalleryErrors({});
      setGalleryPreviewPaths({});
      setGalleryPreviewFailed({});
    }
    // 旧请求已因代次变化失效，不能依赖其 finally 清理加载标记。
    setGalleryPreviewLoading({});
    galleryRequestSerialRef.current = requestSerial;
    galleryLoadedSerialRef.current = null;
    galleryPreviewQueueRef.current = [];
    galleryPreviewQueuedRef.current.clear();
    galleryPreviewInflightRef.current = 0;
    setGalleryBusy(true);
    setGalleryError(null);
    setGalleryMessage(null);
    setGalleryLightbox(null);
    const t0 = performance.now();
    galleryPerfT0Ref.current = t0;
    try {
      const items = await invoke<GalleryMedia[]>("list_gallery_media", { serial: requestSerial });
      if (generation !== galleryGenerationRef.current || requestSerial !== galleryRequestSerialRef.current) return;
      setGalleryItems(items);
      galleryLoadedSerialRef.current = requestSerial;
      const ms = Math.round(performance.now() - t0);
      setGalleryPerf((prev) => ({ ...prev, listMs: ms, firstThumbMs: null }));
      console.info(`[perf] list_gallery_media ${ms}ms (${items.length} 条)`);
    } catch (error) {
      if (generation !== galleryGenerationRef.current || requestSerial !== galleryRequestSerialRef.current) return;
      // 读取失败置空并如实报错，不伪装成「相册是空的」。
      setGalleryItems(null);
      setGalleryError(errorMessage(error, "无法读取相册媒体库。"));
    } finally {
      if (generation === galleryGenerationRef.current) setGalleryBusy(false);
    }
  }

  async function fetchGalleryFile(item: GalleryMedia): Promise<boolean> {
    if (!transferDeviceSerial) return false;
    setGalleryMessage(null);
    setGalleryError(null);
    setFetchingGalleryPath(item.path);
    setGalleryErrors((prev) => {
      if (!(item.path in prev)) return prev;
      const next = { ...prev };
      delete next[item.path];
      return next;
    });
    try {
      const receipt = await invoke<TransferReceipt>("fetch_gallery_media", {
        serial: transferDeviceSerial,
        path: item.path,
        name: item.name,
      });
      setGalleryFetched((prev) => ({ ...prev, [item.path]: receipt }));
      setGalleryMessage(`已取回「${item.name}」，保存在「下载 / MirrorDock / 相册」。`);
      return true;
    } catch (error) {
      setGalleryErrors((prev) => ({ ...prev, [item.path]: errorMessage(error, "没有取回成功。") }));
      return false;
    } finally {
      setFetchingGalleryPath(null);
    }
  }

  // 一键取回当前筛选结果里未成功过的媒体；单个失败不阻断后续，不重复下载。
  async function fetchAllGalleryFiles() {
    if (!transferDeviceSerial || galleryItems === null || fetchingGalleryPath !== null) return;
    const pending = visibleGalleryItems.filter((item) => !galleryFetched[item.path]);
    if (pending.length === 0) {
      setGalleryMessage("当前筛选里的文件都已取回过，没有需要重复下载的。");
      return;
    }
    let done = 0;
    for (const item of pending) {
      if (await fetchGalleryFile(item)) done += 1;
    }
    setGalleryMessage(`一键取回结束：${done}/${pending.length} 个成功，保存在「下载 / MirrorDock / 相册」。`);
  }

  function toggleGallerySelected(path: string) {
    setGallerySelected((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  }

  async function fetchSelectedGalleryFiles() {
    if (!transferDeviceSerial || galleryItems === null || fetchingGalleryPath !== null) return;
    const selected = galleryItems.filter((item) => gallerySelected.has(item.path) && !galleryFetched[item.path]);
    if (selected.length === 0) {
      setGalleryMessage(gallerySelected.size === 0 ? "请先勾选要取回的照片或视频。" : "所选文件都已取回过，没有需要重复下载的。");
      return;
    }
    let done = 0;
    for (const item of selected) if (await fetchGalleryFile(item)) done += 1;
    setGalleryMessage(`取回所选结束：${done}/${selected.length} 个成功，保存在「下载 / MirrorDock / 相册」。`);
  }

  const visibleGalleryItems = useMemo(() => {
    const query = galleryQuery.trim().toLowerCase();
    return (galleryItems ?? []).filter((item) => {
      if (galleryFilter !== "all" && item.kind !== galleryFilter) return false;
      return !query || item.name.toLowerCase().includes(query) || item.path.toLowerCase().includes(query);
    });
  }, [galleryItems, galleryFilter, galleryQuery]);
  // X10-166 懒加载：只渲染首屏 galleryLimit 条（缩略图 grid 与表格同批），其余点「加载更多」。
  const galleryVisible = useMemo(() => visibleGalleryItems.slice(0, galleryLimit), [visibleGalleryItems, galleryLimit]);
  const galleryImageCount = (galleryItems ?? []).filter((item) => item.kind === "image").length;
  const galleryVideoCount = (galleryItems ?? []).filter((item) => item.kind === "video").length;

  // X10-162：缩略图只懒加载进入视口的图片，写应用缓存；失败保留占位，不反复重试。
  // X10-178：加载改由并发池调度（enqueue→pump→run），一次渲染最多 4 个 adb pull 在飞，
  // 其余 FIFO 排队，避免打开相册时首屏几十个缩略图并发拉取卡顿。
  function enqueueGalleryPreview(path: string) {
    const item = galleryItems?.find((candidate) => candidate.path === path);
    const preview = galleryPreviewStateRef.current;
    if (!item || item.kind !== "image" || !transferDeviceSerial) return;
    if (galleryLoadedSerialRef.current !== transferDeviceSerial) return;
    if (preview.paths[path] || preview.loading[path] || preview.failed[path]) return;
    if (galleryPreviewQueuedRef.current.has(path)) return;
    galleryPreviewQueuedRef.current.add(path);
    galleryPreviewQueueRef.current.push(path);
    pumpGalleryPreview();
  }

  function pumpGalleryPreview() {
    while (
      galleryPreviewInflightRef.current < GALLERY_PREVIEW_CONCURRENCY &&
      galleryPreviewQueueRef.current.length > 0
    ) {
      const path = galleryPreviewQueueRef.current.shift();
      if (!path) break;
      galleryPreviewInflightRef.current += 1;
      void runGalleryPreview(path, galleryGenerationRef.current, galleryRequestSerialRef.current);
    }
  }

  async function runGalleryPreview(path: string, generation: number, requestSerial: string | null) {
    const isCurrent = () => generation === galleryGenerationRef.current && requestSerial === galleryRequestSerialRef.current;
    const finish = () => {
      if (!isCurrent()) return;
      galleryPreviewQueuedRef.current.delete(path);
      galleryPreviewInflightRef.current = Math.max(0, galleryPreviewInflightRef.current - 1);
      pumpGalleryPreview();
    };
    const item = galleryItems?.find((candidate) => candidate.path === path);
    if (!item || item.kind !== "image" || !requestSerial) {
      finish();
      return;
    }
    setGalleryPreviewLoading((previous) => ({ ...previous, [path]: true }));
    try {
      const preview = await invoke<GalleryPreview>("fetch_gallery_preview", {
        serial: requestSerial,
        path: item.path,
        name: item.name,
        mediaId: item.id,
        kind: item.kind,
      });
      if (!isCurrent()) return;
      if (!preview?.path) throw new Error("缩略图响应缺少本地路径");
      setGalleryPreviewPaths((previous) => ({ ...previous, [path]: preview.path }));
      // X10-185：首个缩略图完成即记耗时（仅一次），页头 badge 展示媒体库+缩略图两段。
      setGalleryPerf((prev) =>
        prev.firstThumbMs == null
          ? { ...prev, firstThumbMs: Math.round(performance.now() - galleryPerfT0Ref.current) }
          : prev
      );
    } catch {
      if (isCurrent()) setGalleryPreviewFailed((previous) => ({ ...previous, [path]: true }));
    } finally {
      if (isCurrent()) {
        setGalleryPreviewLoading((previous) => {
          const next = { ...previous };
          delete next[path];
          return next;
        });
      }
      finish();
    }
  }

  // X10-184：图片解码失败（0 字节 / 损坏文件）时移出预览路径并标记失败，
  // 避免浏览器默认的 broken 图标（用户真机 x7/vd7/win-d7 为 0 字节空文件）。
  // 点卡片仍会重新取回；占位显示「无法预览」而不是假象的「加载中」。
  function markGalleryPreviewFailed(path: string) {
    setGalleryPreviewPaths((previous) => {
      const next = { ...previous };
      delete next[path];
      return next;
    });
    setGalleryPreviewFailed((previous) => ({ ...previous, [path]: true }));
  }

  // X10-162：图片在应用内灯箱查看；视频先取回到本机再用系统播放器打开。
  async function openGalleryMedia(item: GalleryMedia) {
    if (!transferDeviceSerial) return;
    // X10-218：在任何 await 之前记录触发卡片，灯箱关闭后焦点还原到它。
    lightboxLastActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (item.kind === "image") {
      let local = galleryPreviewPaths[item.path];
      if (!local) {
        try {
          const preview = await invoke<GalleryPreview>("fetch_gallery_preview", {
            serial: transferDeviceSerial,
            path: item.path,
            name: item.name,
            mediaId: item.id,
            kind: item.kind,
          });
          if (!preview?.path) throw new Error("预览响应缺少本地路径");
          local = preview.path;
          setGalleryPreviewPaths((previous) => ({ ...previous, [item.path]: preview.path }));
        } catch (error) {
          setGalleryError(errorMessage(error, "无法载入这张图片。"));
          return;
        }
      }
      setGalleryLightbox({ src: convertFileSrc(local), name: item.name });
      return;
    }
    try {
      const receipt = await invoke<TransferReceipt>("fetch_gallery_media", {
        serial: transferDeviceSerial,
        path: item.path,
        name: item.name,
      });
      setGalleryFetched((previous) => ({ ...previous, [item.path]: receipt }));
      await openPath(receipt.path);
      setGalleryMessage(`已用系统播放器打开「${item.name}」，文件在本机「下载 / MirrorDock / 相册」。`);
    } catch (error) {
      setGalleryError(errorMessage(error, "无法用系统播放器打开这个视频。"));
    }
  }

  useEffect(() => {
    if (view !== "album" || galleryItems === null) return;
    const nodes = Array.from(document.querySelectorAll<HTMLElement>("[data-gallery-preview-path]"));
    if (nodes.length === 0) return;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const path = (entry.target as HTMLElement).dataset.galleryPreviewPath;
        if (path) enqueueGalleryPreview(path);
        observer.unobserve(entry.target);
      }
    }, { rootMargin: "160px" });
    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
    // 缩略图完成会频繁更新 paths/loading；这些状态由 ref 读取，不应重建观察器。
    // X10-221：依赖补上 galleryVisible——galleryLimit 增长后新挂载的卡片也要观察，
    // 否则自动/手动追加出的图片永远停在占位符（旧实现手动「加载更多」即有此隐患）。
  }, [view, galleryItems, visibleGalleryItems, galleryVisible]);

  // X10-221：相册滚动自动追加——哨兵进入视口附近（提前 240px）就扩一屏，
  // 免手动点「加载更多」；哨兵仅在还有未渲染条目时挂载，全部渲染后 effect 自动断开。
  useEffect(() => {
    if (view !== "album") return;
    const sentinel = galleryLoadMoreRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setGalleryLimit((limit) => limit + GALLERY_PAGE);
      }
    }, { rootMargin: "240px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [view, galleryLimit, visibleGalleryItems.length]);

  // -- X10-130 按键映射 --

  const activeKeymapProfile = keymaps.activeId
    ? keymaps.profiles.find((profile) => profile.id === keymaps.activeId) ?? null
    : null;

  function persistKeymaps(next: { profiles: KeymapProfile[]; activeId: string | null }) {
    setKeymaps(next);
    writeKeymaps(next.profiles, next.activeId);
  }

  // X10-140 映射方案导出 / 导入：备份成 .json 文件、在机器之间迁移。
  // 导入内容逐条校验，坏条目丢弃；导入成功立即写 localStorage。
  // X10-204：「我的方案」表支持行内单方案导出；不传参时保持导出全部方案的原行为。
  async function exportKeymaps(target?: KeymapProfile) {
    setKeymapError(null);
    setKeymapNotice(null);
    if (!keymaps.profiles.length) {
      setKeymapError("当前没有可导出的映射方案。");
      return;
    }
    try {
      const path = await saveFilePicker({
        title: "导出键位映射方案",
        defaultPath: "mirrordock-keymaps.json",
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (!path) return;
      const payload = target ? { profiles: [target], activeId: target.id } : keymaps;
      await invoke("write_export_file", { path, contents: keymapsToJson(payload) });
      setKeymapNotice(target ? `方案「${target.name}」已导出。` : "映射方案已导出，可以在其他电脑上用「导入方案」恢复。");
    } catch (error) {
      setKeymapError(errorMessage(error, "导出没有完成。"));
    }
  }

  async function importKeymaps() {
    setKeymapError(null);
    setKeymapNotice(null);
    try {
      const path = await openFilePicker({
        title: "导入键位映射方案",
        multiple: false,
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (typeof path !== "string" || path.length === 0) return;
      const rawText = await invoke<string>("read_import_file", { path });
      const parsed = parseImportedKeymaps(JSON.parse(rawText));
      if (!parsed) {
        setKeymapError("这个文件不是 MirrorDock 导出的映射方案；没有做任何改动。");
        return;
      }
      persistKeymaps(parsed);
      setKeymapNotice(`已导入 ${parsed.profiles.length} 个映射方案；坏条目已自动跳过。`);
    } catch {
      setKeymapError("读取或解析导入文件没有成功；没有做任何改动。");
    }
  }

  function createKeymapProfile() {
    const profile: KeymapProfile = {
      id: newLocalId(),
      name: `方案 ${keymaps.profiles.length + 1}`,
      bindings: [],
    };
    persistKeymaps({ profiles: [...keymaps.profiles, profile], activeId: profile.id });
    setKeymapError(null);
    setKeymapNotice(null);
  }

  function deleteKeymapProfile(id: string) {
    const profiles = keymaps.profiles.filter((profile) => profile.id !== id);
    persistKeymaps({ profiles, activeId: keymaps.activeId === id ? null : keymaps.activeId });
  }

  function updateActiveProfile(mutate: (profile: KeymapProfile) => KeymapProfile) {
    persistKeymaps({
      ...keymaps,
      profiles: keymaps.profiles.map((profile) => (profile.id === keymaps.activeId ? mutate(profile) : profile)),
    });
  }

  /** 注入一个动作到已授权设备（映射测试与回放共用）。 */
  async function injectAction(action: KeymapAction): Promise<void> {
    const serial = readyDevice?.serial;
    if (!serial) throw new Error("需要一台已授权设备。");
    if (action.kind === "key") {
      await invoke("inject_device_key", { serial, keycode: action.keycode });
    } else if (action.kind === "tap") {
      await invoke("inject_device_tap", { serial, x: action.x, y: action.y });
    } else {
      await invoke("inject_device_swipe", {
        serial,
        x1: action.x1,
        y1: action.y1,
        x2: action.x2,
        y2: action.y2,
        durationMs: action.duration,
      });
    }
  }

  async function testBinding(binding: { physicalKey: string; label: string; action: KeymapAction }) {
    setKeymapError(null);
    setKeymapNotice(null);
    try {
      await injectAction(binding.action);
      setLastInjected(`${binding.label} -> ${describeAction(binding.action)}：已发送。`);
    } catch (error) {
      setKeymapError(errorMessage(error, "注入没有成功。"));
    }
  }

  function handleTestPanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const physicalKey = normalizePhysicalKey(event);
    if (!physicalKey) return;
    event.preventDefault();
    const binding = activeKeymapProfile?.bindings.find((item) => item.physicalKey === physicalKey);
    if (!binding) {
      setLastInjected(`${physicalKeyLabel(physicalKey)}：未映射，没有发送。`);
      return;
    }
    void testBinding(binding);
  }

  // 捕获映射用的物理键：全局捕获阶段监听，拿到第一个可识别的键位就停。
  useEffect(() => {
    if (!capturingKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const physicalKey = normalizePhysicalKey(event);
      if (!physicalKey) return;
      event.preventDefault();
      setCapturedKey({ physicalKey, label: physicalKeyLabel(physicalKey) });
      setCapturingKey(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [capturingKey]);

  function addKeymapBinding() {
    if (!activeKeymapProfile) {
      setKeymapError("先新建或选择一个映射方案。");
      return;
    }
    if (!capturedKey) {
      setKeymapError("先点「捕获按键」并按下一个物理键。");
      return;
    }
    let action: KeymapAction;
    if (newActionKind === "key") {
      if (!isValidKeycode(newKeycode)) {
        setKeymapError("这个按键码不在可注入范围内。");
        return;
      }
      action = { kind: "key", keycode: newKeycode };
    } else if (newActionKind === "tap") {
      const x = Number.parseInt(draftTap.x, 10);
      const y = Number.parseInt(draftTap.y, 10);
      if (!isValidCoord(x) || !isValidCoord(y)) {
        setKeymapError("点击坐标必须是 0..=9999 的整数。");
        return;
      }
      action = { kind: "tap", x, y };
    } else {
      const x1 = Number.parseInt(draftSwipe.x1, 10);
      const y1 = Number.parseInt(draftSwipe.y1, 10);
      const x2 = Number.parseInt(draftSwipe.x2, 10);
      const y2 = Number.parseInt(draftSwipe.y2, 10);
      const duration = Number.parseInt(draftSwipe.duration, 10);
      if (![x1, y1, x2, y2].every(isValidCoord) || !isValidDuration(duration)) {
        setKeymapError("滑动坐标（0..=9999）或时长（50..=60000ms）超出范围。");
        return;
      }
      action = { kind: "swipe", x1, y1, x2, y2, duration };
    }
    // 同一个物理键只保留一条映射：后加的替换旧的，避免隐式双发。
    updateActiveProfile((profile) => ({
      ...profile,
      bindings: [
        ...profile.bindings.filter((binding) => binding.physicalKey !== capturedKey.physicalKey),
        { physicalKey: capturedKey.physicalKey, label: capturedKey.label, action },
      ],
    }));
    setCapturedKey(null);
    setKeymapError(null);
    setKeymapNotice(`已把 ${capturedKey.label} 映射到「${describeAction(action)}」（同键旧映射已替换）。`);
  }

  function removeKeymapBinding(physicalKey: string) {
    updateActiveProfile((profile) => ({
      ...profile,
      bindings: profile.bindings.filter((binding) => binding.physicalKey !== physicalKey),
    }));
  }

  // -- X10-130 操作回放 --

  const activeReplay = activeReplayId ? replays.find((script) => script.id === activeReplayId) ?? null : null;

  function persistReplays(next: ReplayScript[]) {
    setReplays(next);
    writeReplays(next);
  }

  // -- X10-187 投屏演示文稿 --

  function persistDeck(next: DeckSlide[]) {
    setDeckSlides(next);
    writeDeckSlides(next);
  }

  async function addDeckSlides() {
    setDeckNotice(null);
    setDeckError(null);
    let picked: string | string[] | null;
    try {
      picked = await openFilePicker({
        multiple: true,
        title: "选择演示文件（图片或 PDF，可多选）",
        filters: [{ name: "演示文件", extensions: DECK_EXTENSIONS }],
      });
    } catch (error) {
      setDeckError(errorMessage(error, "无法打开文件选择器。"));
      return;
    }
    const paths = Array.isArray(picked) ? picked.filter((path) => path.length > 0) : [];
    if (paths.length === 0) return;
    const existing = new Set(deckSlides.map((slide) => slide.path));
    const fresh = paths
      .filter((path) => !existing.has(path) && isDeckSlidePath(path))
      .map((path) => ({ path, name: path.split(/[\\/]/).pop() ?? path }));
    const skipped = paths.length - fresh.length;
    persistDeck([...deckSlides, ...fresh]);
    setDeckNotice(fresh.length > 0 ? `已加入 ${fresh.length} 张${skipped > 0 ? `（${skipped} 张已存在或类型不支持）` : ""}` : "未加入新文件（已在列表或类型不支持）");
  }

  function removeDeckSlide(index: number) {
    persistDeck(deckSlides.filter((_, i) => i !== index));
  }

  function moveDeckSlide(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= deckSlides.length) return;
    const next = [...deckSlides];
    [next[index], next[target]] = [next[target], next[index]];
    persistDeck(next);
  }

  function previewDeckSlide(slide: DeckSlide) {
    void openPath(slide.path).catch((error) => {
      setDeckError(errorMessage(error, "无法打开预览。"));
    });
  }

  async function presentDeckSlide(slide: DeckSlide) {
    setDeckNotice(null);
    setDeckError(null);
    const serial = transferDeviceSerial ?? readySerial ?? sessionSerial;
    if (!serial) {
      setDeckError("请先连接并授权一台手机再投屏。");
      return;
    }
    setDeckPresenting(slide.path);
    try {
      const receipt = await invoke<{ file_name: string; path: string; bytes: number }>("present_slide_on_phone", { serial, localPath: slide.path });
      setDeckNotice(`已投屏到手机：${receipt.file_name}（镜像窗口应已显示）`);
    } catch (error) {
      setDeckError(errorMessage(error, "投屏失败。"));
    } finally {
      setDeckPresenting(null);
    }
  }

  // -- X10-189 阶段2：镜像窗口 overlay（激光笔/白板）+ 多屏排版 --

  function currentMirrorSerial(): string | null {
    return overlaySerial ?? transferDeviceSerial ?? readySerial ?? sessionSerial;
  }

  function stopOverlayTracking() {
    if (overlayPollRef.current !== null) {
      window.clearInterval(overlayPollRef.current);
      overlayPollRef.current = null;
    }
  }

  function startOverlayTracking(label: string, serial: string) {
    stopOverlayTracking();
    // X10-219：窗口静止时每 300ms 的 update_bounds + emit 都是无效写 IPC。
    // 记住上次已同步的几何签名，只在拖动/缩放/全屏真正改了几何时才写，
    // 稳态下每轮只剩一个只读 get（写 IPC 从 2 个降到 0）。
    let lastBoundsSignature = "";
    // 轮询 scrcpy 窗口几何：拖动/缩放/全屏时 overlay 实时跟随 + 内容同步。
    overlayPollRef.current = window.setInterval(() => {
      void (async () => {
        try {
          const win = await invoke<MirrorWindowView | null>("get_mirror_window_geometry", { serial });
          if (!win) return;
          const signature = `${win.bounds.x},${win.bounds.y},${win.bounds.width},${win.bounds.height}`;
          if (signature === lastBoundsSignature) return;
          lastBoundsSignature = signature;
          await invoke("update_mirror_overlay_bounds", { label, bounds: win.bounds });
          // overlay 页用自身局部坐标（原点在窗口左上），只发尺寸用于坐标映射。
          await emitTo(
            label,
            "overlay-geometry",
            { width: win.bounds.width, height: win.bounds.height },
          );
        } catch {
          // 会话结束即停；下轮 get 返回 None，不再更新。
        }
      })();
    }, 300);
  }

  async function openMirrorOverlay(mode: "laser" | "whiteboard") {
    setOverlayError(null);
    setOverlayNotice(null);
    const serial = currentMirrorSerial();
    if (!serial) {
      setOverlayError("请先连接并授权一台手机。");
      return;
    }
    // 设备分辨率（坐标映射用）：读不到则退化为「仅指示、不注入」并如实提示。
    let deviceW = 0;
    let deviceH = 0;
    try {
      const res = await invoke<[number, number] | null>("device_display_resolution", { serial });
      if (res && res[0] > 0 && res[1] > 0) {
        deviceW = res[0];
        deviceH = res[1];
      }
    } catch {
      /* 读不到分辨率：仅指示 */
    }
    let windows: MirrorWindowView[];
    try {
      windows = await invoke<MirrorWindowView[]>("list_mirror_windows");
    } catch (error) {
      setOverlayError(errorMessage(error, "无法读取镜像窗口。"));
      return;
    }
    const target = windows.find((w) => w.serial === serial) ?? windows[0];
    if (!target) {
      setOverlayError("没有找到镜像窗口；请先开始镜像再开启标注。");
      return;
    }
    const label = sanitizeWindowLabel(`mirror-overlay-${serial}`);
    try {
      await invoke("open_mirror_overlay", { label, kind: mode, bounds: target.bounds });
      setOverlayActive(mode);
      setOverlaySerial(serial);
      overlayWindowRef.current = { label, serial };
      if (deviceW > 0) {
        await emitTo(
          label,
          "overlay-device-size",
          { width: deviceW, height: deviceH },
        );
      }
      startOverlayTracking(label, serial);
      setOverlayNotice(
        deviceW > 0
          ? mode === "laser"
            ? "激光笔已开启：移动显示指示点，点击转发到手机。"
            : "白板标注已开启：按住拖动画笔。"
          : mode === "laser"
            ? "激光笔已开启（未读到设备分辨率，仅指示、不转发点击）。"
            : "白板标注已开启（未读到设备分辨率）。",
      );
    } catch (error) {
      setOverlayError(errorMessage(error, "无法打开叠加层。"));
    }
  }

  async function closeMirrorOverlay() {
    if (overlayWindowRef.current) {
      try {
        await invoke("close_mirror_overlay", { label: overlayWindowRef.current.label });
      } catch {
        /* 窗口可能已关 */
      }
    }
    stopOverlayTracking();
    overlayWindowRef.current = null;
    setOverlayActive(null);
    setOverlaySerial(null);
  }

  async function arrangeMirrorWindows() {
    setArrangeBusy(true);
    setArrangeMessage(null);
    setOverlayError(null);
    try {
      const res = await invoke<{ moved: number; total: number; note: string | null }>("arrange_mirror_windows");
      if (res.note) {
        setOverlayError(res.note);
      } else {
        setOverlayNotice(`已按网格排列 ${res.moved} / ${res.total} 个镜像窗口。`);
      }
      setArrangeMessage(`${res.moved} / ${res.total}`);
    } catch (error) {
      setOverlayError(errorMessage(error, "排列失败。"));
    } finally {
      setArrangeBusy(false);
    }
  }

  // 组件卸载时清理几何轮询（避免离开演示页后后台空转）。
  useEffect(() => stopOverlayTracking, []);

  // X10-140 回放脚本导出 / 导入：与映射方案同一套文件读写与校验策略。
  async function exportReplays() {
    setReplayError(null);
    setReplayNotice(null);
    try {
      const path = await saveFilePicker({
        title: "导出回放脚本",
        defaultPath: "mirrordock-replays.json",
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("write_export_file", { path, contents: replaysToJson(replays) });
      setReplayNotice("回放脚本已导出，可以在其他电脑上用「导入脚本」恢复。");
    } catch (error) {
      setReplayError(errorMessage(error, "导出没有完成。"));
    }
  }

  async function importReplays() {
    setReplayError(null);
    setReplayNotice(null);
    try {
      const path = await openFilePicker({
        title: "导入回放脚本",
        multiple: false,
        filters: [{ name: "JSON 文件", extensions: ["json"] }],
      });
      if (typeof path !== "string" || path.length === 0) return;
      const rawText = await invoke<string>("read_import_file", { path });
      const parsed = parseImportedReplays(JSON.parse(rawText));
      if (!parsed) {
        setReplayError("这个文件不是 MirrorDock 导出的回放脚本；没有做任何改动。");
        return;
      }
      // 与本地脚本去重（按 id 覆盖同名脚本，其余追加）。
      const merged = [...replays];
      for (const script of parsed) {
        // 旧版导出文件没有 updatedAt，导入时刻作为初始更新时间。
        const withTime = { ...script, updatedAt: script.updatedAt ?? Date.now() };
        const index = merged.findIndex((item) => item.id === script.id);
        if (index >= 0) merged[index] = withTime;
        else merged.push(withTime);
      }
      persistReplays(merged);
      setReplayNotice(`已导入 ${parsed.length} 个回放脚本；坏步已自动跳过。`);
    } catch {
      setReplayError("读取或解析导入文件没有成功；没有做任何改动。");
    }
  }

  function createReplayScript() {
    const script: ReplayScript = {
      id: newLocalId(),
      name: `脚本 ${replays.length + 1}`,
      steps: [],
      updatedAt: Date.now(),
    };
    persistReplays([...replays, script]);
    setActiveReplayId(script.id);
    setReplayError(null);
    setReplayNotice(null);
    setReplayStatus(null);
  }

  function deleteReplayScript(id: string) {
    persistReplays(replays.filter((script) => script.id !== id));
    if (activeReplayId === id) setActiveReplayId(null);
  }

  // 步骤的增删改都收口到这里，统一维护更新时间（X10-206「更新时间」列）。
  function updateActiveScript(mutate: (script: ReplayScript) => ReplayScript) {
    persistReplays(
      replays.map((script) =>
        script.id === activeReplayId ? { ...mutate(script), updatedAt: Date.now() } : script
      )
    );
  }

  function addReplayStep() {
    if (!activeReplay) {
      setReplayError("先新建或选择一个回放脚本。");
      return;
    }
    const waitMs = clampWaitMs(Number.parseInt(draftStepWait, 10) || 0);
    let step: ReplayStep;
    if (draftStepKind === "key") {
      if (!isValidKeycode(newKeycode)) {
        setReplayError("这个按键码不在可注入范围内。");
        return;
      }
      step = { kind: "key", keycode: newKeycode, waitMs };
    } else if (draftStepKind === "tap") {
      const x = Number.parseInt(draftTap.x, 10);
      const y = Number.parseInt(draftTap.y, 10);
      if (!isValidCoord(x) || !isValidCoord(y)) {
        setReplayError("点击坐标必须是 0..=9999 的整数。");
        return;
      }
      step = { kind: "tap", x, y, waitMs };
    } else {
      const x1 = Number.parseInt(draftSwipe.x1, 10);
      const y1 = Number.parseInt(draftSwipe.y1, 10);
      const x2 = Number.parseInt(draftSwipe.x2, 10);
      const y2 = Number.parseInt(draftSwipe.y2, 10);
      const duration = Number.parseInt(draftSwipe.duration, 10);
      if (![x1, y1, x2, y2].every(isValidCoord) || !isValidDuration(duration)) {
        setReplayError("滑动坐标（0..=9999）或时长（50..=60000ms）超出范围。");
        return;
      }
      step = { kind: "swipe", x1, y1, x2, y2, duration, waitMs };
    }
    updateActiveScript((script) => ({ ...script, steps: [...script.steps, step] }));
    setReplayError(null);
  }

  function moveReplayStep(index: number, delta: number) {
    updateActiveScript((script) => {
      const steps = [...script.steps];
      const target = index + delta;
      if (target < 0 || target >= steps.length) return script;
      [steps[index], steps[target]] = [steps[target], steps[index]];
      return { ...script, steps };
    });
  }

  function removeReplayStep(index: number) {
    updateActiveScript((script) => ({ ...script, steps: script.steps.filter((_, i) => i !== index) }));
  }

  async function runReplayScript(script: ReplayScript) {
    const serial = readyDevice?.serial;
    if (!serial) {
      setReplayError("需要一台已授权设备才能回放。");
      return;
    }
    const problem = validateReplayScript(script.steps);
    if (problem) {
      setReplayError(problem);
      return;
    }
    setReplayError(null);
    setReplayNotice(null);
    setReplayStatus(script.steps.map(() => "待执行"));
    setReplayRunning(true);
    replayCancelRef.current = false;
    const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
    try {
      for (let index = 0; index < script.steps.length; index += 1) {
        if (replayCancelRef.current) {
          setReplayNotice(`已停止：前 ${index} 步已执行，第 ${index + 1} 步及之后未执行。`);
          return;
        }
        const step = script.steps[index];
        if (step.waitMs > 0) await sleep(step.waitMs);
        if (replayCancelRef.current) {
          setReplayNotice(`已停止：前 ${index} 步已执行，第 ${index + 1} 步及之后未执行。`);
          return;
        }
        setReplayStatus((prev) => (prev ? prev.map((value, i) => (i === index ? "执行中…" : value)) : prev));
        try {
          await injectAction(step);
          setReplayStatus((prev) => (prev ? prev.map((value, i) => (i === index ? "已执行" : value)) : prev));
        } catch (error) {
          setReplayStatus((prev) => (prev ? prev.map((value, i) => (i === index ? "失败" : value)) : prev));
          setReplayError(`第 ${index + 1} 步执行失败：${errorMessage(error, "注入没有成功。")}`);
          return;
        }
      }
      setReplayNotice(`回放完成：共 ${script.steps.length} 步。`);
    } finally {
      setReplayRunning(false);
    }
  }

  // 取回文件：保存到本机「下载 / MirrorDock」，同名时后端自动顺延序号。
  // X10-75：状态记到**该文件**上（fetchedFiles）；提示语也只说这一个文件，
  // 不写"已保存到…文件夹"（会被读成全部都存好了）。失败记在 fetchErrors，
  // 由该行显示原因并提供「重试」，而不是只在面板底部留一行红字。
  async function fetchDeviceFile(serial: string, fileName: string) {
    setTransferMessage(null);
    setTransferError(null);
    setFetchingName(fileName);
    setFetchErrors((prev) => {
      if (!(fileName in prev)) return prev;
      const next = { ...prev };
      delete next[fileName];
      return next;
    });
    try {
      const receipt = await invoke<TransferReceipt>("fetch_file_from_device", { serial, fileName });
      setFetchedFiles((prev) => ({ ...prev, [fileName]: receipt }));
      setTransferMessage(`已取回「${fileName}」，保存在这台电脑的「下载 / MirrorDock」。`);
      // 文件已安全落在本机，刷新列表以便看到最新状态。
      setDeviceFiles(await invoke<string[]>("list_device_files", { serial }));
    } catch (error) {
      setFetchErrors((prev) => ({ ...prev, [fileName]: errorMessage(error, "没有取回成功。") }));
    } finally {
      setFetchingName(null);
    }
  }

  // 删除前确认（X10-75）：「删除」在已取回态下有两种可能含义（删手机原件？删电脑副本？），
  // 用户点之前无从判断。确认必须点名文件并说清只删哪一份。X10-218 起改用主题化
  // askConfirm 对话框（替代 window.confirm），文案契约保持不变。
  async function confirmDeleteDeviceFile(fileName: string) {
    const ok = await askConfirm({
      title: "删除手机文件",
      message: `删除「${fileName}」？\n\n会删掉手机上的这个文件。电脑里已取回的副本不受影响。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (ok) void deleteDeviceFile(transferDeviceSerial ?? "", fileName);
  }

  // 打开取回目录（列表级工具条用）。目录由后端约定，这里用最近一次取回的路径定位；
  // 一个都没取回过时退回到该目录本身。
  async function openFetchedFolder() {
    const entries = Object.values(fetchedFiles);
    if (entries.length > 0) {
      const latest = entries[entries.length - 1];
      try {
        await revealItemInDir(latest.path);
        return;
      } catch (error) {
        setTransferError(errorMessage(error, "无法打开文件夹。"));
        return;
      }
    }
    setTransferMessage("还没有取回过文件。取回后就能从这里直接打开了。");
  }

  // 删除手机发送区里的一个文件（X10-60）：只删「下载 / MirrorDock」内的这个文件。
  async function deleteDeviceFile(serial: string, fileName: string) {
    setTransferMessage(null);
    setTransferError(null);
    try {
      await invoke("delete_device_file", { serial, fileName });
      setDeviceFiles(await invoke<string[]>("list_device_files", { serial }));
      // 删掉了就撤掉它的"已取回"标记——文件已不在手机上。
      setFetchedFiles((prev) => {
        if (!(fileName in prev)) return prev;
        const next = { ...prev };
        delete next[fileName];
        return next;
      });
      setTransferMessage(`已从手机删除「${fileName}」。`);
    } catch (error) {
      setTransferError(errorMessage(error, "文件没有从手机上删除。"));
    }
  }

  // -------------------------------------------------------------------------
  // X10-166 文件管理：浏览手机公共存储（完整读写）。
  // 路径统一以 `/storage/emulated/0` 为根；`/sdcard` 是其符号链接，走规范根避免歧义。
  // -------------------------------------------------------------------------

  // 拼接手机路径：父目录与条目名之间恰好一个 `/`。
  function fmJoin(parent: string, name: string): string {
    return `${parent.replace(/\/+$/, "")}/${name}`;
  }

  // 取父目录（根目录时返回自身，即「向上」在根上是空操作）。
  function fmParentOf(path: string): string {
    if (path === PHONE_FM_ROOT || path === "/sdcard") return path;
    const index = path.lastIndexOf("/");
    if (index <= 0) return PHONE_FM_ROOT;
    return path.slice(0, index);
  }

  async function loadFmDir(serial: string, path: string) {
    const generation = ++fmGenerationRef.current;
    fmRequestSerialRef.current = serial;
    setFmBusy(true);
    setFmError(null);
    try {
      const entries = await invoke<PhoneDirEntry[]>("list_phone_dir", { serial, path });
      if (generation !== fmGenerationRef.current) return;
      setFmEntries(entries);
      setFmPath(path);
    } catch (error) {
      if (generation !== fmGenerationRef.current) return;
      setFmError(errorMessage(error, "无法读取这个目录。"));
      // 读取失败不要留下「上一个目录的内容」冒充当前目录 —— 置空回到诚实状态。
      setFmEntries(null);
    } finally {
      if (generation === fmGenerationRef.current) setFmBusy(false);
    }
  }

  // 进入目录 / 打开文件：目录则导航，文件则下载到本机。
  async function fmOpenEntry(serial: string, entry: PhoneDirEntry) {
    if (entry.kind === "dir") {
      await loadFmDir(serial, fmJoin(fmPath, entry.name));
    } else {
      await fmDownload(serial, entry);
    }
  }

  async function fmGoUp(serial: string) {
    await loadFmDir(serial, fmParentOf(fmPath));
  }

  async function fmGoRoot(serial: string) {
    await loadFmDir(serial, PHONE_FM_ROOT);
  }

  // 把本机文件上传到「当前目录」。
  async function fmUpload(serial: string) {
    setFmMessage(null);
    setFmError(null);
    let picked: string | string[] | null;
    try {
      picked = await openFilePicker({ multiple: true, title: `选择要上传到手机「${fmPath}」的文件` });
    } catch (error) {
      setFmError(errorMessage(error, "无法打开文件选择器。"));
      return;
    }
    if (!Array.isArray(picked) || picked.length === 0) return;
    setFmBusy(true);
    try {
      const results: string[] = [];
      for (const localPath of picked) {
        const receipt = await invoke<TransferReceipt>("push_to_phone_dir", { serial, localPath, remoteDir: fmPath });
        results.push(receipt.file_name);
      }
      setFmMessage(`已上传 ${results.length} 个文件到「${fmPath}」。`);
      await loadFmDir(serial, fmPath);
    } catch (error) {
      setFmError(errorMessage(error, "文件没有传到手机上。"));
    } finally {
      setFmBusy(false);
    }
  }

  // 在手机当前目录新建文件夹。
  async function fmMkdir(serial: string) {
    const name = window.prompt("新建文件夹名称：");
    if (!name) return;
    setFmMessage(null);
    setFmError(null);
    setFmBusy(true);
    try {
      const created = await invoke<string>("mkdir_phone_dir", { serial, parent: fmPath, name });
      setFmMessage(`已创建文件夹「${created}」。`);
      await loadFmDir(serial, fmPath);
    } catch (error) {
      setFmError(errorMessage(error, "没有创建文件夹。"));
    } finally {
      setFmBusy(false);
    }
  }

  // 把手机上的文件下载到本机「下载 / MirrorDock / 文件管理」并定位。
  async function fmDownload(serial: string, entry: PhoneDirEntry) {
    setFmMessage(null);
    setFmError(null);
    setFmBusyEntry(entry.name);
    try {
      const receipt = await invoke<TransferReceipt>("pull_from_phone_dir", { serial, remotePath: fmJoin(fmPath, entry.name) });
      setFmMessage(`已下载「${entry.name}」，保存在「下载 / MirrorDock / 文件管理」。`);
      try { await revealItemInDir(receipt.path); } catch { /* 定位失败不影响下载成功提示。 */ }
    } catch (error) {
      setFmError(errorMessage(error, "没有下载成功。"));
    } finally {
      setFmBusyEntry(null);
    }
  }

  // 重命名文件 / 文件夹（同一目录内）。目录也允许改名，后端校验名称。
  async function fmRename(serial: string, entry: PhoneDirEntry) {
    const name = window.prompt(`重命名「${entry.name}」为：`, entry.name);
    if (!name || name === entry.name) return;
    setFmMessage(null);
    setFmError(null);
    setFmBusyEntry(entry.name);
    try {
      await invoke<string>("rename_phone_entry", { serial, oldPath: fmJoin(fmPath, entry.name), newName: name });
      setFmMessage(`已重命名「${entry.name}」为「${name}」。`);
      await loadFmDir(serial, fmPath);
    } catch (error) {
      setFmError(errorMessage(error, "没有重命名。"));
    } finally {
      setFmBusyEntry(null);
    }
  }

  // 删除文件 / 文件夹。目录必须显式确认（recursive=true 后端才执行 `rm -rf` 语义）。
  // X10-218：window.confirm 换成主题化 askConfirm，文案与危险动作语义保持不变。
  async function fmDelete(serial: string, entry: PhoneDirEntry) {
    const target = fmJoin(fmPath, entry.name);
    const isDir = entry.kind === "dir";
    const ok = await askConfirm({
      title: isDir ? "删除文件夹" : "删除文件",
      message: isDir
        ? `删除文件夹「${entry.name}」？\n\n会连同里面的所有内容一起从手机删除，无法恢复。`
        : `删除文件「${entry.name}」？\n\n会从手机删除这个文件，无法恢复。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    void (async () => {
      setFmMessage(null);
      setFmError(null);
      setFmBusyEntry(entry.name);
      try {
        await invoke("delete_phone_entry", { serial, path: target, recursive: isDir });
        setFmMessage(`已从手机删除「${entry.name}」。`);
        await loadFmDir(serial, fmPath);
      } catch (error) {
        setFmError(errorMessage(error, "没有从手机上删除。"));
      } finally {
        setFmBusyEntry(null);
      }
    })();
  }


  // 修改快捷键组合：立即持久化；会话进行中会按新组合重新注册（见注册 effect）。
  function updateShortcuts(next: ShortcutSettings) {
    setShortcuts(next);
    try { localStorage.setItem("mirrordock.shortcuts", JSON.stringify(next)); } catch { /* 保存失败只影响下次启动的默认值。 */ }
  }

  // 扫码配对：桌面出码，手机「使用二维码配对设备」扫码后由后端自动 pair + connect。
  async function beginQrPairing() {
    setQrBusy(true);
    setQrError(null);
    setQrProgress(null);
    setQrImage(null);
    try {
      const offer = await invoke<QrPairingOffer>("begin_qr_pairing");
      setQrOffer(offer);
      try {
        const { default: QRCode } = await import("qrcode");
        setQrImage(await QRCode.toDataURL(offer.payload, { width: 220, margin: 1 }));
      } catch { /* 渲染环境不支持 canvas 时退化为文字提示。 */ }
    } catch (error) {
      setQrError(errorMessage(error, "无法生成配对二维码。"));
    } finally {
      setQrBusy(false);
    }
  }

  async function stopQrPairing() {
    if (!qrOffer) return;
    try {
      await invoke("end_qr_pairing", { serviceName: qrOffer.service_name });
    } catch { /* 状态清理失败不影响界面复位。 */ }
    setQrOffer(null);
    setQrImage(null);
    setQrProgress(null);
  }

  useEffect(() => {
    if (!qrOffer) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const startedAt = Date.now();
    async function poll() {
      if (!qrOffer || disposed) return;
      try {
        const progress = await invoke<QrPairingProgress>("qr_pairing_progress", {
          serviceName: qrOffer.service_name,
          pairingCode: qrOffer.pairing_code,
        });
        if (disposed) return;
        setQrProgress(progress);
        if (progress.stage === "done") {
          void Promise.all([refreshDevices(), refreshTrustedDevices()]);
          setQrOffer(null);
          setQrImage(null);
          return;
        }
        if (progress.stage === "ended" || Date.now() - startedAt > 150_000) {
          void invoke("end_qr_pairing", { serviceName: qrOffer.service_name }).catch(() => undefined);
          setQrOffer(null);
          setQrImage(null);
          setQrError(progress.stage === "ended" ? null : "等待超时：手机没有扫码或网络阻止了 mDNS（公共 Wi-Fi 常见）。请改用配对码配对。");
          return;
        }
      } catch { /* 单次轮询失败不终止等待。 */ }
      if (!disposed) timer = setTimeout(() => void poll(), 1500);
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qrOffer]);

  async function pairAndConnect() {
    setWirelessBusy(true);
    setWirelessMessage(null);
    try {
      await invoke("pair_wireless_device", { endpoint: pairEndpoint, pairingCode });
      setPairingCode("");
      await invoke("connect_wireless_device", { endpoint: connectEndpoint });
      setPairingCode("");
      setWirelessMessage("配对并连接完成。正在更新设备列表。");
      await Promise.all([refreshDevices(), refreshTrustedDevices()]);
    } catch (error) {
      setWirelessMessage(errorMessage(error, "无线连接未完成。请重新检查手机上的无线调试页面。"));
    } finally {
      setPairingCode("");
      setWirelessBusy(false);
    }
  }

  async function reconnect(endpoint: string) {
    setWirelessBusy(true);
    setWirelessMessage(null);
    try {
      await invoke("connect_wireless_device", { endpoint });
      setWirelessMessage("已发送连接请求，正在更新设备列表。");
      await refreshDevices();
    } catch (error) {
      setWirelessMessage(errorMessage(error, "无法重新连接该设备。"));
    } finally {
      setWirelessBusy(false);
    }
  }

  async function forgetDevice(endpoint: string) {
    setWirelessBusy(true);
    setWirelessMessage(null);
    try {
      await invoke("forget_trusted_wireless_device", { endpoint });
      setWirelessMessage("已从 MirrorDock 的本机列表移除，并断开当前连接。");
      await Promise.all([refreshDevices(), refreshTrustedDevices()]);
    } catch (error) {
      setWirelessMessage(errorMessage(error, "无法移除该设备。"));
    } finally {
      setWirelessBusy(false);
    }
  }

  const readyDevices = check?.devices.filter((device) => device.state === "ready") ?? [];
  const readyDevice = readyDevices.find((device) => device.serial === selectedSerial) ?? readyDevices[0];
  // 同型号多台设备重名时追加 -1、-2 后缀，便于区分（基于全部设备统一编号）。
  const baseLabels = buildDisplayLabels(check?.devices ?? []);
  // X10-88：自定义备注覆盖型号标签——有备注的设备全端显示备注名。
  const displayLabels = (() => {
    const merged: Record<string, string> = { ...baseLabels };
    for (const device of check?.devices ?? []) {
      const key = device.physical_serial ?? device.serial;
      if (deviceNicknames[key]) merged[device.serial] = deviceNicknames[key];
    }
    return merged;
  })();
  const scrcpyReady = check?.scrcpy_available ?? false;
  const readySerial = readyDevice?.serial ?? null;
  // 快捷键处理器读取的最新 serial。
  shortcutsRef.current.readySerial = readySerial;

  // X10-74 文件传输的目标设备：**不依赖镜像会话**。
  // 优先已就绪设备；没有就绪设备但有会话设备（正在镜像/连接）也可用 ——
  // 两者都拿不到才为空，此时面板如实提示去连接页。
  // 取回/发送走 adb 通道，与 scrcpy 会话无关，所以不该被会话状态门禁挡住。
  const transferDeviceSerial = readyDevice?.serial ?? sessionSerial;
  // X10-75：按用途分组展示。分组是纯函数结果，列表为空时自然为空数组。
  const transferGroups = useMemo(() => groupTransferFiles(deviceFiles ?? []), [deviceFiles]);

  // 目标设备换了就丢弃旧列表：否则会出现"这是上一台手机的文件"这种误导。
  // 同时世代号 +1 作废旧设备的在途 list_device_files，晚到响应不得回填旧数据。
  useEffect(() => {
    filesGenerationRef.current += 1;
    setDeviceFiles(null);
    setTransferMessage(null);
    setTransferError(null);
    // 取回记录也属于"那台设备的状态"，换设备后一并清掉。
    setFetchedFiles({});
    // 旧请求的 finally 因世代不符不会再复位 busy；这里显式复位，否则新设备的
    // 自动加载会被 transferBusy 守卫挡住，出现「转圈不停、列表永不加载」。
    setTransferBusy(false);
  }, [transferDeviceSerial]);

  // 进入文件传输视图时自动加载手机文件列表（首次也加载）。
  // 旧实现只在用户点按钮后才有列表，导致"手机发了文件但客户端一直看不到"——
  // 用户不点按钮就永远看不到。现在让"进入页面"本身就完成读取。
  useEffect(() => {
    if (view !== "files") return;
    if (deviceFiles !== null || transferBusy) return;
    if (!transferDeviceSerial) return;
    void refreshDeviceFiles(transferDeviceSerial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, transferDeviceSerial]);

  // X10-72（修 X10-71 的可见性缺陷）：桌面模式设置的归属设备现在**始终**是一个
  // 真实设备 —— 显式选择 > 会话设备 > 当前就绪设备 > 唯一已配对设备。旧逻辑在
  // 「单设备 / 未镜像」时把它留空，于是读写落到全局 options，用户看到的就像全局
  // 开关。现在模块内明确显示归属设备，无设备时才回落全局默认并如实说明。
  const desktopPrefDevices = buildDesktopPrefDevices({
    adbDevices: check?.devices ?? [],
    labels: displayLabels,
    sessionSerials: sessions.map((item) => item.serial).filter((s): s is string => Boolean(s)),
    prefs: desktopPrefs,
  });
  const settingsDesktopTarget = desktopTargetSerial ?? sessionSerial ?? readySerial ?? null;
  // X10-84：读取这台设备的 pref 时统一换算成稳定 physical_serial 键。
  const settingsDesktopPrefKey = desktopPrefKeyFor(check?.devices, settingsDesktopTarget);
  const targetDesktopPref = settingsDesktopPrefKey ? desktopPrefs[settingsDesktopPrefKey] ?? null : null;
  // 有设备归属时，缺省值取全局 options（首次进入该设备的编辑态），此后一律以
  // 该设备自己的 pref 为准 —— 打开这台设备的桌面模式不会连带改到别的设备。
  const shownDesktopMode = targetDesktopPref ? targetDesktopPref.desktop_mode : options.desktop_mode;
  const shownDesktopApp = targetDesktopPref ? targetDesktopPref.desktop_app : options.desktop_app;
  // 当前编辑归属设备的展示名：让「这几项属于哪台设备」在界面上直接可读。
  const settingsDesktopTargetLabel = settingsDesktopTarget
    ? displayLabels[settingsDesktopTarget] ?? settingsDesktopTarget
    : null;
  useEffect(() => {
    if (shownDesktopMode) void ensureDeviceApps(settingsDesktopTarget ?? readySerial);
  }, [shownDesktopMode, settingsDesktopTarget, readySerial]);
  // 已填包名能对上候选列表时，把应用名展示在说明文字里（小白用户看得懂名字）。
  const desktopAppsForTarget = deviceApps[settingsDesktopTarget ?? readySerial ?? ""] ?? [];
  const currentDesktopAppName = shownDesktopApp
    ? desktopAppsForTarget.find((app) => app.package === shownDesktopApp)?.name ?? null
    : null;
  // 拖拽安装的目标设备：拖放回调是长生命周期闭包，读 ref 拿最新就绪设备，
  // 避免注册后设备插拔导致指向过期。
  const dragTargetRef = useRef<{ serial: string; label: string } | null>(null);
  dragTargetRef.current = readyDevice
    ? { serial: readyDevice.serial, label: displayLabels[readyDevice.serial] ?? readyDevice.label }
    : null;
  // 拖拽路由（X10-63）：APK → 安装到当前就绪手机；其他文件 → 发送到该手机的
  // 发送区（下载/MirrorDock）。混拖时各走各路，分别如实汇报。
  function handleDroppedFiles(paths: string[]) {
    const apks = paths.filter((path) => path.toLowerCase().endsWith(".apk"));
    const others = paths.filter((path) => !path.toLowerCase().endsWith(".apk"));
    // X10-137：拖入 1 个 APK 保持原「直接安装」；拖入多个则全部进批量安装队列，
    // 不再只装第一个、其余静默丢弃。
    if (apks.length === 1) void installDroppedApk(apks);
    else if (apks.length > 1) enqueueDroppedApks(apks);
    if (others.length > 0) void sendDroppedFiles(others);
  }
  // 拖入非 APK 文件 → 逐个发送到手机发送区；结果走右下角浮层反馈（拖拽可发生在任何页签）。
  async function sendDroppedFiles(paths: string[]) {
    const target = dragTargetRef.current;
    if (!target) {
      setDropInstallNotice({ kind: "error", text: "请先在「连接」页连接手机，再拖拽发送文件。" });
      return;
    }
    const names = paths.map((path) => path.split(/[\\/]/).pop() ?? path);
    setDropInstallNotice({ kind: "info", text: `正在把 ${names[0]}${paths.length > 1 ? ` 等 ${paths.length} 个文件` : ""} 发送到 ${target.label} 的发送区…` });
    let sent = 0;
    const failures: string[] = [];
    for (let i = 0; i < paths.length; i++) {
      try {
        await invoke("send_file_to_device", { serial: target.serial, localPath: paths[i] });
        sent += 1;
      } catch (error) {
        failures.push(`${names[i]}：${errorMessage(error, "发送失败")}`);
      }
    }
    if (failures.length > 0) {
      setDropInstallNotice({ kind: "error", text: `发送到手机发送区：${sent}/${paths.length} 成功。${failures.join(" ")}` });
    } else {
      setDropInstallNotice({
        kind: "info",
        text: `已把 ${sent} 个文件发送到 ${target.label} 的发送区（手机「下载 / MirrorDock」）。`,
      });
    }
  }
  // 拖入的文件里挑出 APK 安装包安装到当前就绪手机；多个时只装第一个并说明，
  // 不静默批量安装。结果走右下角浮层反馈（拖拽可发生在任何页签）。
  async function installDroppedApk(apks: string[]) {
    const target = dragTargetRef.current;
    if (!target) {
      setDropInstallNotice({ kind: "error", text: "请先在「连接」页连接手机，再拖拽安装 APK。" });
      return;
    }
    const fileName = apks[0].split(/[\\/]/).pop() ?? apks[0];
    setDropInstallNotice({ kind: "info", text: `正在把 ${fileName} 安装到 ${target.label}…` });
    try {
      const receipt = await invoke<ApkInstallReceipt>("install_apk_to_device", { serial: target.serial, apkPath: apks[0] });
      setDropInstallNotice({
        kind: "info",
        text: `${receipt.summary}已交给 ${target.label} 安装。手机上可能出现「安装未知应用」等确认，需要你本人同意。${apks.length > 1 ? `（拖入了 ${apks.length} 个 APK，只安装了第一个）` : ""}`,
      });
    } catch (error) {
      setDropInstallNotice({ kind: "error", text: errorMessage(error, "安装没有完成。") });
    }
  }
  // 拖拽安装监听：仅真实 Tauri 环境有拖放事件；浏览器/测试环境直接跳过。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setApkDragOver(true);
        } else if (event.payload.type === "leave") {
          setApkDragOver(false);
        } else if (event.payload.type === "drop") {
          setApkDragOver(false);
          void handleDroppedFiles(event.payload.paths);
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 宿主输入源托管提示（X10-39）：仅真实 Tauri 环境有事件通道。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen("host-input-source-switched", () => {
      setHostImNotice(
        "当前输入法会导致镜像窗口打字无效。已临时切换到 ABC 布局，镜像结束后会自动恢复你原来的输入法。",
      );
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // 断线自动重连进度（X10-45 无线 / X10-59 USB）：中断 → 等待 → 成功恢复 / 放弃。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ status: "waiting" | "succeeded" | "gave_up"; endpoint: string; kind?: "wireless" | "usb" }>(
      "wireless-reconnect-status",
      (event) => {
        const status = event.payload?.status;
        const usb = event.payload?.kind === "usb";
        if (status === "waiting") {
          setReconnectNotice(usb
            ? "数据线已断开，正在等待重新插入，插回后会自动恢复镜像（最多等 15 分钟）。"
            : "无线连接已断开，正在等待手机重新上线，回网后会自动恢复镜像（最多等 15 分钟）。");
        } else if (status === "succeeded") {
          setReconnectNotice(usb ? "数据线已重新连接，镜像会话已自动恢复。" : "手机已回网，镜像会话已自动恢复。");
        } else {
          setReconnectNotice(usb
            ? "等待重新插回数据线超时，已停止自动重连。需要时请手动重新连接。"
            : "等待手机回网超时，已停止自动重连。需要时请手动重新连接。");
        }
      },
    )
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // 镜像会话意外中断（X10-59）：镜像窗口是独立进程，掉线时窗口消失但应用还在，
  // 这里给用户一句明确解释；若自动重连接管，后续 waiting 事件会覆盖本提示。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ serial: string; unexpected: boolean }>("mirror-session-ended", (event) => {
      if (event.payload?.unexpected) {
        setReconnectNotice("镜像连接已中断（设备连接断开）。");
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // X10-105：录制进程在镜像仍存活时闪退——后端已自清状态并推本事件，前端把录制
  // 按钮从「录制中」复位回「开始录制」，并提示用户（区别于手动结束的「已定型可播放」，
  // 闪退的 MP4 可能缺 moov 索引无法播放）。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ serial: string; unexpected: boolean }>("recording-ended", (event) => {
      if (event.payload?.unexpected) {
        setRecording(null);
        setRecordingError("录制意外中断（可能因手机性能不足或网络波动），镜像未受影响。中断的录像文件可能无法播放。");
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // X10-80：桌面模式下虚拟屏启动的应用没有真正落地（常见于部分游戏的投屏
  // 兼容性限制，真机实证见 lib.rs X10-80 注释）→ 白屏的根因提示与替代路径，
  // 不让用户对着一面白屏自己猜。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ serial: string; package: string }>("desktop-app-missing", (event) => {
      const pkg = event.payload?.package ?? "";
      setReconnectNotice(
        `应用（${pkg}）未能在虚拟屏上启动，桌面模式窗口可能保持空白。建议关闭该设备的「桌面模式」改用普通镜像，或换用兼容的应用（部分游戏/应用有虚拟屏限制）。`,
      );
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // X10-60：伴侣端发送区有新文件 → 提示 + 已打开的列表自动刷新。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    // P0-3：手机前台点「发送剪贴板到电脑」后上行的文字。只进内存，
    // 用户点「复制」才写入系统剪贴板——不自动替换用户剪贴板（可见可撤销）。
    let unlistenClipboard: (() => void) | null = null;
    void listen<{ text: string }>("companion-clipboard", (event) => {
      if (!disposed && event.payload && typeof event.payload.text === "string") {
        setIncomingClipboard(event.payload.text);
        setClipboardNotice(null);
      }
    }).then((dispose) => {
      if (disposed) dispose();
      else unlistenClipboard = dispose;
    });
    void listen("companion-files-changed", () => {
      if (!disposed) setFilesChangedHint(Date.now());
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
      if (unlistenClipboard) unlistenClipboard();
    };
  }, []);
  // 收到新文件事件后的实际动作：**无条件加载列表**，不再要求用户先点过一次按钮。
  // 旧实现要求 `deviceFiles !== null` 才刷新，而 deviceFiles 只在手动点按钮后
  // 才赋值 —— 于是形成死锁：不点按钮就永远看不到新文件（用户实际报的现象）。
  // 文件传输不依赖镜像会话，所以这里也不看 sessionActive。
  useEffect(() => {
    if (filesChangedHint === null) return;
    setTransferMessage("手机发送区有新文件到达。");
    // 切到文件传输页并自动刷新：新文件是用户等着要看的东西，不该要求他先点按钮。
    openView("files");
    if (transferDeviceSerial && !transferBusy) {
      void refreshDeviceFiles(transferDeviceSerial);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesChangedHint]);
  // X10-161 相册视图打开 / 换设备时自动读取媒体库：与文件传输同策略，不要求先点按钮。
  useEffect(() => {
    if (view !== "album") return;
    if (!transferDeviceSerial) return;
    // 首次进入或切换设备都读取当前设备；手动刷新后的同设备列表不被重复请求覆盖。
    if (galleryRequestSerialRef.current === transferDeviceSerial && (galleryItems !== null || galleryBusy)) return;
    void refreshGallery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, transferDeviceSerial]);

  useEffect(() => {
    const nextSerial = transferDeviceSerial ?? null;
    if (galleryRequestSerialRef.current === nextSerial) return;
    // 非相册页换设备时也要作废旧请求；若相册 effect 已发起新请求，此处会直接跳过。
    galleryGenerationRef.current += 1;
    galleryRequestSerialRef.current = null;
    galleryLoadedSerialRef.current = null;
    galleryPreviewQueueRef.current = [];
    galleryPreviewQueuedRef.current.clear();
    galleryPreviewInflightRef.current = 0;
    setGalleryItems(null);
    setGalleryPreviewPaths({});
    setGalleryPreviewLoading({});
    setGalleryPreviewFailed({});
  }, [transferDeviceSerial]);
  // 换设备立即作废在途目录请求并清空旧设备内容：否则 A 设备的晚到响应会带着 A 的
  // 目录覆盖 B 设备视图，且 fmEntries 非空会让下面的自动加载 effect 跳过 B 的根目录读取。
  useEffect(() => {
    fmGenerationRef.current += 1;
    fmRequestSerialRef.current = null;
    setFmEntries(null);
    setFmPath(PHONE_FM_ROOT);
    setFmError(null);
    setFmMessage(null);
    setFmBusy(false);
  }, [transferDeviceSerial]);
  // X10-166 文件管理：进入视图 / 换设备时自动读取根目录（不要求先点「刷新」）。
  useEffect(() => {
    if (view !== "fileman") return;
    if (fmEntries !== null || fmBusy) return;
    if (!transferDeviceSerial) return;
    void loadFmDir(transferDeviceSerial, PHONE_FM_ROOT);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, transferDeviceSerial]);
  // X10-166 懒加载：筛选 / 搜索变化时回到首屏，避免分页停在深处。
  useEffect(() => {
    setGalleryLimit(GALLERY_INITIAL);
  }, [galleryFilter, galleryQuery]);
  // X10-166 懒加载：应用清单搜索 / 排序变化时回到首屏。
  useEffect(() => {
    setAppsLimit(APPS_INITIAL);
  }, [viewFilter, appsSort]);
  // X10-60：伴侣端崩溃堆栈上报（本地点对点，仅界面展示）。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<{ stack: string }>("companion-crash-report", (event) => {
      if (!disposed && event.payload?.stack) setCompanionCrash(event.payload.stack);
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // X10-66 通知镜像一期：手机新通知实时进面板。只在内存展示（最近 50 条），
  // 不落盘；转发开关与隐私边界都在手机端（默认关、可随时关）。
  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<PhoneNotification>("companion-notification", (event) => {
      const item = event.payload;
      if (!disposed && item && typeof item.pkg === "string") {
        setPhoneNotifications((prev) => {
          const incomingId = notificationIdentity(item);
          return [item, ...prev.filter((n) => notificationIdentity(n) !== incomingId)].slice(0, 50);
        });
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);
  // 选中设备变化时重新探测能力信息。只读取设备信息，不启动镜像。
  // 探测结果用于设置页「转发手机声音」开关的一致性；能力说明文案在帮助中心。
  useEffect(() => {
    if (!readySerial) {
      setCapabilities(null);
      return;
    }
    let disposed = false;
    setCapabilities(null);
    invoke<DeviceCapabilities>("probe_device_capabilities", { serial: readySerial })
      .then((value) => { if (!disposed) setCapabilities(value); })
      .catch(() => { /* 读不到就按未知处理，不阻塞连接 */ });
    return () => { disposed = true; };
  }, [readySerial]);
  // 锁屏便签只在会展示它的设备页面更新。其他页面（文件、相册、设置等）不再
  // 每 8 秒为每台设备启动一次 adb 探测；窗口隐藏时也完全暂停。
  const readySerialsKey = readyDevices.map((device) => device.serial).join(",");
  const lockReportVisible = view === "home" || view === "multi" || view === "info";
  useEffect(() => {
    const serials = readySerialsKey ? readySerialsKey.split(",") : [];
    if (!lockReportVisible || serials.length === 0) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      if (document.visibilityState === "visible") {
        await Promise.all(serials.map(async (serial) => {
          try {
            const value = await invoke<DeviceLockReport>("device_lock_report", { serial });
            if (!disposed) {
              setLockReports((prev) => JSON.stringify(prev[serial]) === JSON.stringify(value)
                ? prev
                : { ...prev, [serial]: value });
            }
          } catch { /* 保持上一次结果，不影响其它设备。 */ }
        }));
      }
      if (!disposed) timer = setTimeout(() => void poll(), 8000);
    }
    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        if (timer) clearTimeout(timer);
        void poll();
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [readySerialsKey, lockReportVisible]);
  // 探测确认这台手机不支持系统音频转发（Android < 11）时，把「转发手机声音」
  // 如实关掉并禁用：scrcpy 在这类设备上会自动禁用音频，界面必须与之一致，
  // 而不是留一个开了也不生效的开关。
  const audioUnsupported = capabilities?.audio_forwarding_supported === false;
  useEffect(() => {
    if (audioUnsupported && options.audio) {
      updateOptions({ ...options, audio: false });
    }
    // 只在探测结论变化时介入；options 变化由开关本身处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioUnsupported]);
  const statusMessage = session ? sessionStatus(session) : null;
  const statusRole = session && ["unauthorized", "offline", "failed"].includes(session.phase) ? "alert" : "status";
  // 按当前可见设备的 label 猜品牌；猜不出就是 null，界面如实显示「未检测到」。
  const detectedGuide = detectBrand((check?.devices ?? []).map((device) => device.label));
  const shownGuide: BrandGuide | null =
    brandGuides.find((guide) => guide.key === (guideKey ?? detectedGuide?.key)) ?? null;
  // 会话当前属于哪台设备（含显示名），用于顶栏与按钮文案说清「镜像运行中」的主语。
  const sessionDevice = sessionSerial
    ? (check?.devices ?? []).find((device) => device.serial === sessionSerial)
    : undefined;
  const sessionDeviceLabel = sessionDevice
    ? (displayLabels[sessionDevice.serial] ?? sessionDevice.label)
    : sessionSerial ?? null;
  // 顶栏状态：一句话说清“现在这台电脑能不能用手机”。
  const topbarStatus = isChecking
    ? "正在检查连接…"
    : sessionActive
      ? activeSessionCount > 1
        ? `${activeSessionCount} 台设备镜像中`
        : sessionDeviceLabel
          ? `镜像运行中：${sessionDeviceLabel}`
          : "镜像运行中"
      : readyDevice
        ? readyDevice.label
        : check?.devices.length
          ? "手机需要授权"
          : "未连接手机";

  const isLegacyView = LEGACY_VIEWS.has(view);
  const currentDeviceLabel = readyDevice
    ? displayLabels[readyDevice.serial] ?? readyDevice.label
    : null;
  const appsTargetSerial = transferDeviceSerial ?? readySerial ?? sessionSerial;
  const visibleDeviceApps = useMemo(() => [...(deviceApps[appsTargetSerial ?? ""] ?? [])].sort((a, b) =>
    appsSort === "package"
      ? a.package.localeCompare(b.package)
      : (a.name || a.package).localeCompare(b.name || b.package),
  ), [deviceApps, appsTargetSerial, appsSort]);
  const filteredDeviceApps = useMemo(() => {
    const query = viewFilter.trim().toLowerCase();
    return query
      ? visibleDeviceApps.filter((app) => `${app.name} ${app.package}`.toLowerCase().includes(query))
      : visibleDeviceApps;
  }, [visibleDeviceApps, viewFilter]);
  const appsVisible = useMemo(() => filteredDeviceApps.slice(0, appsLimit), [filteredDeviceApps, appsLimit]);
  // X10-221：应用清单滚动自动追加（与相册同构），哨兵进入视口附近即扩一屏。
  useEffect(() => {
    if (view !== "apps") return;
    const sentinel = appsLoadMoreRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setAppsLimit((limit) => limit + APPS_PAGE);
      }
    }, { rootMargin: "240px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [view, appsLimit, filteredDeviceApps.length]);
  const helpSearch = helpQuery.trim().toLocaleLowerCase();
  const visibleHelpArticles = useMemo(() => helpArticles.filter((article) =>
    !helpSearch || `${article.title} ${article.paragraphs.join(" ")}`.toLocaleLowerCase().includes(helpSearch),
  ), [helpSearch]);
  const visibleKnowledgeEntries = useMemo(() => knowledgeEntries.filter((entry) =>
    entry.id !== "kb-keymap" && (!helpSearch || `${entry.title} ${entry.text} ${entry.view}`.toLocaleLowerCase().includes(helpSearch)),
  ), [helpSearch]);

  useEffect(() => {
    if (view !== "apps" || !appsTargetSerial) return;
    void ensureDeviceApps(appsTargetSerial);
  }, [view, appsTargetSerial, ensureDeviceApps]);

  // X10-136：进入设备信息视图自动读取一次电池与存储；换设备即重读。
  // X10-150：设备中心 Hero 卡需要真实电量，进入设备中心也自动读取。
  // X10-181：进入「设备信息」视图只发**一条** device_info_snapshot（一次 adb 子进程）
  // 读齐电源/存储、亮度/音量、性能；「首页」仍只读电池/存储（Hero 卡）。
  // X10-183：存储分析（du）改为独立异步拉取，不阻塞快照渲染。
  // 换设备先作废三条读链路的在途请求：旧设备的晚到响应（尤其失败响应）不得清空新设备
  // 的快照或冒名报错。必须声明在下面的触发 effect 之前——同一次提交先作废旧世代，
  // 再由触发 effect 发起属于新设备的新世代请求。
  useEffect(() => {
    infoGenerationRef.current += 1;
    storageGenerationRef.current += 1;
    powerGenerationRef.current += 1;
  }, [readySerial]);
  useEffect(() => {
    if (!readySerial) return;
    if (view === "info") {
      if (infoSerial === readySerial && infoSnapshot) return;
      void loadInfoSnapshot(readySerial);
      if (storageSerial !== readySerial || !storageAnalysis) {
        void loadStorageAnalysis(readySerial);
      }
    } else if (view === "home") {
      if (powerSerial === readySerial && (powerStorage || powerBusy)) return;
      void loadPowerStorage(readySerial);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, readySerial]);


  // X10-157：页头动作对齐预览 headerActions——按视图给出「样式 + 行为」，无动作的视图
  // 不渲染按钮（预览非 demo 态这些页头本来就没有按钮；对应功能都在卡头/卡脚/卡内保留）。
  function viewActionConfig(): { label: string; className: string; onClick: () => void; disabled?: boolean; secondary?: { label: string; onClick: () => void; size?: "sm" | "md"; icon?: string }; secondaryFirst?: boolean } | null {
    if (["shot", "record"].includes(view)) {
      return {
        label: "输出目录", className: "btn btn-secondary",
        onClick: () => void (view === "record" ? revealRecording() : revealCapture()),
        disabled: view === "record" ? !recording : !screenshot,
      };
    }
    if (view === "files" && fileTab !== "activity") {
      return {
        label: "发送文件到手机", className: "btn btn-primary",
        onClick: () => { if (transferDeviceSerial) void sendFileTo(transferDeviceSerial); else openView("connect"); },
        disabled: transferBusy,
        secondary: {
          label: "刷新", onClick: () => { if (transferDeviceSerial) void refreshDeviceFiles(transferDeviceSerial); },
        },
        secondaryFirst: false,
      };
    }
    if (view === "apps") {
      return {
        label: "选择 APK", className: "btn btn-primary",
        onClick: () => void pickApksBatch(), disabled: batchBusy,
        secondary: { label: "重新读取清单", onClick: () => void refreshDeviceApps() },
        secondaryFirst: false,
      };
    }
    switch (view) {
      case "home":
        return {
          label: "添加设备", className: "btn btn-primary",
          onClick: () => openView("connect"),
        };
      case "connect":
        return { label: "重新检查", className: "btn btn-secondary", onClick: () => void refreshDevices() };
      case "settings":
        return { label: "恢复默认", className: "btn btn-secondary", onClick: resetAllOptions };
      case "info":
        return { label: "复制诊断摘要", className: "btn btn-primary", onClick: () => void previewDiagnostics() };
      case "help":
        return { label: "预览诊断内容", className: "btn btn-secondary", onClick: () => void previewDiagnostics(), disabled: diagnosticsBusy };
      case "mirror":
        return {
          label: "开始镜像", className: "btn btn-primary",
          onClick: () => { if (readyDevice) void startMirroring(readyDevice.serial); else openView("connect"); },
        };
      case "present":
        return {
          label: "开始演示", className: "btn btn-primary",
          onClick: () => { if (readyDevice) void startMirroring(readyDevice.serial); else openView("connect"); },
        };
      case "keymap":
        // X10-204：对齐 V4 原型 keymapPage 页头主按钮「新建方案」；
        // 「在手机上打开设置」移至右栏手机键盘设置 surface。
        return {
          label: "新建方案", className: "btn btn-primary",
          onClick: () => createKeymapProfile(),
        };
      case "schedule":
        return { label: "添加计划", className: "btn btn-primary", onClick: () => {
          const input = document.querySelector<HTMLInputElement>('[data-view="schedule"] input[aria-label="计划名称"]');
          input?.focus({ preventScroll: true });
          input?.scrollIntoView?.({ block: "center", behavior: "smooth" });
        } };
      case "replay":
        return {
          label: "开始回放", className: "btn btn-primary",
          onClick: () => { if (!readyDevice) openView("connect"); else if (activeReplay) void runReplayScript(activeReplay); },
          disabled: replayRunning || !activeReplay || activeReplay.steps.length === 0,
          // X10-206：对齐原型页头，「导入」为次级小按钮（编辑器卡脚保留同功能入口）。
          secondary: { label: "导入", onClick: () => void importReplays() },
        };
      case "shot":
        return {
          label: "立即截图", className: "btn btn-primary",
          onClick: () => { if (readyDevice) void captureScreen(readyDevice.serial); else openView("connect"); },
          disabled: screenshotBusy,
        };
      case "record":
        return {
          label: recording?.active ? "结束录制" : "开始录制",
          className: recording?.active ? "btn btn-danger" : "btn btn-primary",
          onClick: () => void toggleRecording(),
          disabled: recordingBusy,
        };
      case "install":
        // X10-212：对齐原型 installPage 页头主按钮「选择 APK」，行为与拖放区一致（接 pickApksBatch）。
        return {
          label: "选择 APK", className: "btn btn-primary",
          onClick: () => void pickApksBatch(),
          disabled: batchBusy,
        };
      case "notify":
        // X10-213：对齐原型 notifyPage 页头 danger 按钮「清空通知」；无通知时禁用。
        return {
          label: "清空通知", className: "btn btn-danger",
          onClick: () => void clearNotifications(),
          disabled: phoneNotifications.length === 0,
        };
      case "files":
        // X10-208：对齐原型 filesPage 页头「刷新文件」（原卡脚按钮归位页头）。
        return {
          label: "刷新文件", className: "btn btn-secondary",
          onClick: () => { if (transferDeviceSerial) void refreshDeviceFiles(transferDeviceSerial); },
          disabled: transferBusy || !transferDeviceSerial,
        };
      case "fileman":
        // X10-209：对齐原型 filemanPage 页头——主按钮「上传到当前目录」+ 次级「刷新」。
        return {
          label: "上传到当前目录",
          className: "btn btn-primary",
          onClick: () => { if (transferDeviceSerial) void fmUpload(transferDeviceSerial); },
          disabled: !transferDeviceSerial || fmBusy,
          secondary: {
            label: "刷新",
            onClick: () => { if (transferDeviceSerial) void loadFmDir(transferDeviceSerial, fmPath); },
            // 原型刷新按钮是全尺寸 .btn（34px）+ refresh 图标，不是 .btn-sm。
            size: "md",
            icon: "M20 7v5h-5M4 17v-5h5M6.1 8a7 7 0 0 1 11.5-1L20 12M4 12l2.4 5a7 7 0 0 0 11.5-1",
          },
          // 原型 fileman 页头顺序为主按钮在前、刷新在后（与 replay 相反）。
          secondaryFirst: false,
        };
      default:
        // home / multi / album / notify / pro：
        // 页头无主按钮，动作保留在卡头 / 卡脚 / 卡内原位。
        return null;
    }
  }

  // X10-150：设备卡动作簇抽取——连接卡设备列表与设备中心 Hero 卡共用同一份真实动作，
  // 保证「每个动作全页只出现一次」；文案、禁用条件与事件一字未改。
  function deviceActions(device: Device, owned: boolean, favorite: boolean, usbAlt: string | null, showFavorite = true) {
    return (
      <>
        {/* X10-68：收藏置顶开关（只影响最近设备列表排序）。
            X10-159：Hero 卡的星标移到设备名后面，此处用 showFavorite=false 隐藏。 */}
        {showFavorite && (
          <button
            className="text-button fav-toggle"
            type="button"
            aria-label={favorite ? `取消收藏 ${displayLabels[device.serial] ?? device.label}` : `收藏 ${displayLabels[device.serial] ?? device.label}`}
            title={favorite ? "取消收藏" : "收藏（最近列表置顶）"}
            onClick={() => toggleFavoriteDevice(device.serial)}
          >
            {favorite ? <Glyph name="star" /> : <Glyph name="star-outline" />}
          </button>
        )}
        {device.state === "ready" && (
          <>
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              disabled={lockBusy}
              onClick={() => { setSelectedSerial(device.serial); void wakeDevice(device.serial); }}
            >
              {lockBusy && selectedSerial === device.serial ? "正在唤醒…" : "屏幕唤醒"}
            </button>
            {owned ? (
              <button className="btn btn-danger btn-sm" type="button" disabled={isStopping} onClick={() => void stopMirroring(device.serial)}>
                {stoppingSerial === device.serial ? "正在结束…" : "结束镜像"}
              </button>
            ) : (
              <>
                <button className="btn btn-primary btn-sm" type="button" disabled={!scrcpyReady || isLaunching || isStopping} onClick={() => void startMirroring(device.serial)}>
                  {launchingSerial === device.serial ? "正在启动…" : scrcpyReady ? "开始镜像" : "镜像引擎准备中"}
                </button>
                {/* X10-111（B）：首选是无线但有 ready USB 时，给一键改用有线的入口。 */}
                {usbAlt && (
                  <button
                    className="btn btn-secondary btn-sm"
                    type="button"
                    disabled={!scrcpyReady || isLaunching || isStopping}
                    title="检测到你插着数据线——有线更稳、不易断连，点击改走 USB 启动镜像"
                    onClick={() => void startMirroring(usbAlt)}
                  >
                    {launchingSerial === usbAlt ? "正在启动…" : "改用有线"}
                  </button>
                )}
              </>
            )}
          </>
        )}
        {!owned && device.state !== "ready" && looksLikeWirelessEndpoint(device.serial) && device.state === "offline" && (
          <button className="btn btn-secondary btn-sm" type="button" disabled={wirelessBusy} onClick={() => void reconnectRecentDevice(device.serial)}>重新连接</button>
        )}
        {!owned && device.state !== "ready" && (
          <span className="status-label">{stateCopy[device.state].label}</span>
        )}
        {!owned && (revokeArmedSerial === device.serial ? (
          <>
            <button className="btn btn-danger btn-sm" type="button" disabled={revoking} onClick={() => void revokeDeviceAccess(device.serial)}>
              {revoking ? "正在执行…" : "确认取消"}
            </button>
            <button className="btn btn-secondary btn-sm" type="button" disabled={revoking} onClick={() => setRevokeArmedSerial(null)}>
              算了
            </button>
          </>
        ) : (
          <button
            className="btn btn-secondary btn-sm"
            type="button"
            title="关闭手机调试开关、断开本机连接并清理记录；最后一步需在手机上点「撤销 USB 调试授权」"
            onClick={() => setRevokeArmedSerial(device.serial)}
          >
            取消授权
          </button>
        ))}
      </>
    );
  }

  function assistantSections(current: AssistantViewKey): AssistantSection[] {
    switch (current) {
      case "info": {
        // X10-181：电池与存储摘要来自整页快照的 power 节——只在数据属于当前设备时显示，
        // 换设备即失效；进入「设备信息」页发一条命令读齐全部字段。
        const power = infoSerial === readySerial ? (infoSnapshot?.power ?? null) : null;
        const batteryText = power
          ? [
              power.battery_level !== null ? `电量 ${power.battery_level}%` : null,
              power.charging === true ? "充电中" : power.charging === false ? "未充电" : null,
              power.temperature != null ? `${power.temperature.toFixed(1)}°C` : null,
            ]
              .filter(Boolean)
              .join(" · ") || "字段缺失"
          : deviceControlError ?? (infoBusy ? "读取中…" : "尚未读取");
        const performance = infoSerial === readySerial ? infoSnapshot?.performance ?? null : null;
        return [
          {
            kind: "stats",
            label: "设备关键指标",
            items: [
              { label: "电量", value: power?.battery_level !== null && power?.battery_level !== undefined ? `${power.battery_level}%` : "—", hint: power?.charging === true ? "充电中" : power?.charging === false ? "未充电" : "读取真实电量" },
              { label: "可用存储", value: storageAnalysis?.free ?? power?.storage_free ?? "—", hint: storageAnalysis?.total ?? power?.storage_total ? `共 ${storageAnalysis?.total ?? power?.storage_total}` : "总容量待读取" },
              { label: "CPU 占用", value: performance?.cpu_percent != null ? `${performance.cpu_percent.toFixed(1)}%` : "—", hint: performance?.mem_total_mb != null ? `内存 ${performance.mem_avail_mb ?? "?"} / ${performance.mem_total_mb} MB` : "性能采样待读取" },
            ],
          },
          {
            kind: "custom",
            children: (
              <WorkspacePanel
                title="设备摘要"
                hint="只读硬件、系统、授权与显示状态；用于判断连接和排查问题。"
                actions={<span className="badge neutral">{readySerial ? "已连接" : "未连接"}</span>}
              >
                <dl className="device-info-grid">
                  <div><dt>设备名称</dt><dd>{currentDeviceLabel ?? topbarStatus}</dd></div>
                  <div><dt>Android 版本</dt><dd>{capabilities?.android_release ? `Android ${capabilities.android_release}` : "未知"}</dd></div>
                  <div><dt>连接通道</dt><dd>{readyDevice ? `${preferredChannelLabel(readyDevice)} · ${connectionLabel(readyDevice) ?? "—"}` : "—"}</dd></div>
                  <div><dt>锁屏 / 屏幕</dt><dd>{readyDevice && lockReports[readyDevice.serial] ? lockSummary(lockReports[readyDevice.serial]) : "尚未探测"}</dd></div>
                  <div><dt>电池 / 温度</dt><dd>{batteryText}</dd></div>
                  <div><dt>亮度 / 音量</dt><dd>{infoSnapshot?.display?.brightness != null ? `${Math.round(infoSnapshot.display.brightness / 255 * 100)}%` : "—"} · {infoSnapshot?.display?.volume != null ? `${Math.round(infoSnapshot.display.volume / 15 * 100)}%` : "—"}</dd></div>
                  <div><dt>总存储</dt><dd>{storageAnalysis?.total ?? power?.storage_total ?? "—"}</dd></div>
                  <div><dt>已用 / 可用</dt><dd>{storageAnalysis?.used ?? "—"} / {storageAnalysis?.free ?? power?.storage_free ?? "—"}</dd></div>
                  <div className="device-info-wide"><dt>镜像与音频能力</dt><dd>{capabilities ? (() => { const [label, system, mirror, audio] = capabilitySummaryParts(capabilities); return `${label}（${system}）：${mirror}，${audio}。`; })() : "尚未探测"}</dd></div>
                </dl>
              </WorkspacePanel>
            ),
          },
          {
            kind: "custom",
            children: (
              <WorkspacePanel
                title="亮度、音量与性能采样"
                hint="调节会立即提交到手机；CPU、内存和温度来自真实快照，不做实时曲线预测。"
                actions={<span className="badge neutral">{readySerial ? (infoBusy ? "读取中…" : infoPerf.snapMs != null ? `已读取 ${(infoPerf.snapMs / 1000).toFixed(1)}s` : "已读取") : "未连接"}</span>}
                footer={<><span>仅调节亮度/音量并读取性能，不修改其他设置。</span><span className="spacer" /><button type="button" className="btn btn-secondary btn-sm" onClick={() => readySerial && void loadInfoSnapshot(readySerial)} disabled={infoBusy || !readySerial}>刷新性能快照</button></>}
              >
                  {deviceControlError && <p className="setting-desc warn" role="alert">{deviceControlError}</p>}
                  <DeviceSlider
                    label="亮度"
                    icon={<BrightnessIcon />}
                    value={infoSnapshot?.display?.brightness ?? 0}
                    max={255}
                    disabled={!readySerial || infoBusy || deviceControlBusy}
                    ariaLabel="屏幕亮度"
                    onChange={onBrightnessInput}
                    displayValue={infoSnapshot?.display?.brightness != null ? `${Math.round((infoSnapshot.display.brightness / 255) * 100)}%` : "—"}
                  />
                  <DeviceSlider
                    label="音量"
                    icon={<VolumeIcon />}
                    value={infoSnapshot?.display?.volume ?? 0}
                    max={15}
                    disabled={!readySerial || infoBusy || deviceControlBusy}
                    ariaLabel="媒体音量"
                    onChange={onVolumeInput}
                    displayValue={infoSnapshot?.display?.volume != null ? `${Math.round((infoSnapshot.display.volume / 15) * 100)}%` : "—"}
                  />
                  <div className="kv-grid">
                    <div className="device-metric">
                      <span className="device-metric-label">CPU 占用</span>
                      <strong className="device-metric-value">{infoSnapshot?.performance?.cpu_percent != null ? `${infoSnapshot.performance.cpu_percent.toFixed(1)}%` : infoBusy ? <Skeleton width={52} height={14} /> : "未读取"}</strong>
                    </div>
                    <div className="device-metric">
                      <span className="device-metric-label">内存</span>
                      <strong className="device-metric-value">{infoSnapshot?.performance?.mem_total_mb != null ? `${infoSnapshot.performance.mem_avail_mb ?? "?"} / ${infoSnapshot.performance.mem_total_mb} MB` : infoBusy ? <Skeleton width={72} height={14} /> : "未读取"}</strong>
                    </div>
                    <div className="device-metric">
                      <span className="device-metric-label">电池温度</span>
                      <strong className="device-metric-value">{infoSnapshot?.performance?.temperature != null ? `${infoSnapshot.performance.temperature.toFixed(1)}°C` : infoBusy ? <Skeleton width={48} height={14} /> : "未读取"}</strong>
                    </div>
                  </div>
              </WorkspacePanel>
            ),
          },
          {
            kind: "custom",
            children: (
              <WorkspacePanel
                title="存储环形图与文件搜索"
                hint="仅分析可访问的公共目录；比例以已列出的目录总字节为基准。"
                actions={<button type="button" className="btn btn-secondary btn-sm" onClick={() => readySerial && void loadStorageAnalysis(readySerial)} disabled={storageBusy || !readySerial}>{storageBusy ? "分析中…" : "刷新分析"}</button>}
                footer={<><span>总容量 {storageAnalysis?.total ?? "—"} · 已用 {storageAnalysis?.used ?? "—"} · 可用 {storageAnalysis?.free ?? "—"}</span><span className="spacer" /><span>{infoPerf.storageMs != null ? `本次分析 ${(infoPerf.storageMs / 1000).toFixed(1)}s` : "目录按需读取"}</span></>}
              >
                  {/* X10-223：原独立的顶层目录占用条与环形图图例重复，已删除；目录大小/占比统一由环形图右侧图例承担。 */}
                  {storageAnalysis?.top_dirs?.length ? (
                    <StorageDonut analysis={storageAnalysis} />
                  ) : storageBusy ? (
                    <div role="status"><p className="setting-desc">正在统计公共存储顶层目录…</p><Skeleton height={232} /></div>
                  ) : (
                    <div className="inline-empty"><strong>{readySerial ? "暂无目录分析数据" : "连接设备后读取存储"}</strong><span>{deviceControlError ?? "只显示真实返回的目录与大小，不生成示例占用。"}</span></div>
                  )}
                  <div className="phone-search-row">
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) void runPhoneSearch(searchQuery);
                      }}
                      placeholder="搜索手机公共存储文件名…"
                      disabled={!readySerial || searchBusy}
                      aria-label="手机文件搜索"
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void runPhoneSearch(searchQuery)}
                      disabled={!readySerial || searchBusy || !searchQuery.trim()}
                    >
                      {searchBusy ? "搜索中…" : "搜索"}
                    </button>
                  </div>
                  {searchError && (
                    <p className="setting-desc" style={{ color: "var(--danger, #d33)" }}>{searchError}</p>
                  )}
                  {searchResults !== null && !searchError && (
                    <div className="phone-search-results">
                      {searchResults.length === 0 ? (
                        <p className="setting-desc">没有找到匹配的文件。</p>
                      ) : (
                        searchResults.slice(0, 50).map((result) => (
                          <div key={result.path} className="phone-search-item">
                            <span className="phone-search-name" title={result.path}>{result.name}</span>
                            <span className="phone-search-path" title={result.path}>{result.path}</span>
                          </div>
                        ))
                      )}
                      {searchResults.length > 50 && (
                        <p className="setting-desc">共 {searchResults.length} 个匹配，仅显示前 50 条。</p>
                      )}
                    </div>
                  )}
              </WorkspacePanel>
            ),
          },
          {
            kind: "actions",
            actions: [
              { label: "刷新设备信息", onClick: () => readySerial && void loadInfoSnapshot(readySerial), disabled: infoBusy || !readySerial },
              { label: "预览诊断内容", onClick: () => void previewDiagnostics(), disabled: diagnosticsBusy },
              { label: "导出诊断包", onClick: () => void exportDiagnostics(), disabled: diagnosticsBusy || !diagnostics },
            ],
          },
          ...(diagnostics ? [{ kind: "kv" as const, title: "诊断预览", tone: 6, items: [["版本", diagnostics.app_version], ["系统", diagnostics.system], ["镜像引擎", diagnostics.scrcpy_available ? "可用" : "不可用"], ["最近事件", `${diagnostics.events.length} 条`]] as [string, string][] }] : []),
          // X10-159：静态说明移入帮助中心知识库（kb-diagnostics），此处只保留动态错误。
          ...(diagnosticsError ? [{ kind: "note" as const, text: diagnosticsError, kind_of_alert: "warn" as const }] : []),
        ];
      }
      case "multi": {
        const multiDevices = check?.devices ?? [];
        const sessionOnly = activeSessionList.filter((item) => !multiDevices.some((device) => device.serial === item.serial));
        const multiRows = [
          ...multiDevices.map((device) => {
            const own = sessionFor(device.serial);
            const owned = own?.phase === "connecting" || own?.phase === "streaming";
            const label = displayLabels[device.serial] ?? device.label;
            return {
              key: device.serial,
              label,
              channel: connectionLabel(device) || "—",
              session: owned ? `${own?.phase === "connecting" ? "正在启动" : "镜像进行中"} · 首帧${own?.first_frame === "reached" ? "已到达" : "未确认"}` : device.state === "ready" ? "已连接 · 未开始" : stateCopy[device.state].label,
              state: device.state === "ready" ? (owned ? "进行中" : "就绪") : device.state === "unauthorized" ? "未授权" : device.state === "offline" ? "离线" : "未知",
              tone: device.state === "unauthorized" ? "warn" : device.state === "ready" ? "ok" : "neutral",
              ready: device.state === "ready",
              owned,
              serial: device.serial,
            };
          }),
          ...sessionOnly.map((item) => ({
            key: item.serial,
            label: displayLabels[item.serial] ?? item.serial,
            channel: "会话保留",
            session: `${item.phase} · 首帧${item.first_frame === "reached" ? "已到达" : "未确认"}`,
            state: "进行中",
            tone: "ok",
            ready: false,
            owned: true,
            serial: item.serial,
          })),
        ];
        const multiQuery = viewFilter.trim().toLocaleLowerCase();
        const visibleMultiRows = multiQuery
          ? multiRows.filter((row) => [row.label, row.serial, row.channel, row.session, row.state].join(" ").toLocaleLowerCase().includes(multiQuery))
          : multiRows;
        return [
          {
            kind: "stats",
            label: "多端概览",
            items: [
              { label: "在线设备", value: check?.devices.filter((device) => device.state === "ready").length ?? "—", hint: check ? `${check.devices.length} 台已发现` : "正在读取设备" },
              { label: "进行中会话", value: activeSessionCount, hint: "独立镜像窗口中的真实会话" },
              { label: "本机任务", value: recentTasks.length, hint: "本次运行 · 最近截图、录制与传输" },
            ],
          },
          ...(multiCaptureSummary
            ? [{ kind: "note" as const, text: `全部截图结论：${multiCaptureSummary}` }]
            : []),
          ...(check?.diagnostic ? [{ kind: "note" as const, text: check.diagnostic, kind_of_alert: "danger" as const }] : []),
          {
            kind: "custom",
            children: (
              <WorkspacePanel
                title="设备与镜像会话"
                hint="逐台启动、结束或截图；实时帧率未采集时显示「—」，不用帧率上限冒充实时数据。"
                actions={<><button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshDevices()} disabled={isChecking}>{isChecking ? "检查中…" : "刷新设备"}</button><button type="button" className="btn btn-secondary btn-sm" onClick={() => void captureAllScreens()} disabled={screenshotBusy}>全部截图</button><button type="button" className="btn btn-danger btn-sm" onClick={() => void stopMirroring()} disabled={isStopping || activeSessionCount === 0}>结束全部</button></>}
                footer={<><span>{multiQuery ? `显示 ${visibleMultiRows.length} / ${multiRows.length} 台` : `共 ${multiRows.length} 台设备 / 会话保留项`}</span><span className="spacer" /><button type="button" className="btn-ghost" onClick={() => openView("help")}>查看多端与故障说明</button></>}
              >
                {isChecking && check === null ? (
                  <div className="inline-empty" role="status"><strong>正在读取真实设备</strong><span>通过 ADB 检查连接与授权状态。</span></div>
                ) : multiRows.length === 0 ? (
                  <div className="empty state-empty">
                    <span className="empty-icon" aria-hidden="true">◫</span>
                    <h3>未检测到设备或镜像会话</h3>
                    <p>插上数据线并在手机上允许 USB 调试；无线设备需先在「连接与授权」中配对。已有会话但设备暂时离线时，会保留结束入口。</p>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void refreshDevices()} disabled={isChecking}>重新检查设备</button>
                  </div>
                ) : visibleMultiRows.length === 0 ? (
                  <div className="empty state-empty">
                    <span className="empty-icon" aria-hidden="true"><Glyph name="search" /></span>
                    <h3>没有匹配的设备或会话</h3>
                    <p>没有找到符合「{viewFilter.trim()}」的设备名、序列号、通道或状态，请更换关键词。</p>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setViewFilter("")}>清除筛选</button>
                  </div>
                ) : (
                  <div className="table-wrap" role="region" aria-label="设备与镜像会话" tabIndex={0}>
                    <table className="table multi-session-table">
                      <thead><tr><th>设备</th><th>通道</th><th>会话 / 首帧</th><th>实时帧率</th><th>状态</th><th data-col="ops">操作</th></tr></thead>
                      <tbody>
                        {visibleMultiRows.map((row) => (
                          <tr key={row.key}>
                            <td className="cell-main">{row.label}<span className="cell-sub mono">{row.serial}</span></td>
                            <td>{row.channel}</td>
                            <td>{row.session}</td>
                            <td className="mono">—</td>
                            <td><span className={`badge ${row.tone}`}>{row.owned && <span className="dot ok" aria-hidden="true" />}{row.state}</span></td>
                            <td data-col="ops">
                              <span className="ops">
                                {row.owned ? <button type="button" className="btn btn-danger btn-sm" disabled={isStopping} onClick={() => void stopMirroring(row.serial)}>{stoppingSerial === row.serial ? "结束中…" : "结束"}</button> : (
                                  <button type="button" className="btn btn-primary btn-sm" disabled={!row.ready || isLaunching || launchingSerial === row.serial} onClick={() => void startMirroring(row.serial)}>{launchingSerial === row.serial ? "启动中…" : "开始"}</button>
                                )}
                                <button type="button" className="btn btn-secondary btn-sm" disabled={!row.ready || screenshotBusy} onClick={() => void captureScreen(row.serial)}>截图</button>
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </WorkspacePanel>
            ),
          },
        ];
      }
      case "mirror": {
        const mirrorError = launchError ?? sessionError ?? (session?.error ? sessionErrorText(session, "") : null);
        const qualityLabel = options.quality === "smooth" ? "流畅 · 1024 / 2 Mbps" : options.quality === "sharp" ? "清晰 · 2560 / 16 Mbps" : "均衡 · 1920 / 8 Mbps";
        const mirrorPower = infoSerial === readySerial ? infoSnapshot?.power ?? null : null;
        const mirrorParams: [string, string][] = [
          ["画质", qualityLabel],
          ["帧率上限", options.max_fps ? `最高 ${options.max_fps} FPS` : "跟随设备（不限）"],
          ["显示方向", options.rotation === 0 ? "自动跟随手机" : `锁定 ${options.rotation}°`],
          ["音频", options.camera_source ? "摄像头模式不转发系统音频" : options.audio ? "Android 11+ · 已开启" : "已关闭"],
          ["输入", `${options.keyboard_uhid ? "键盘直输" : "注入键盘"} · 触摸点${options.show_touches ? "开启" : "关闭"} · 只读${options.read_only ? "开" : "关"}`],
          ["桌面模式", options.desktop_mode ? "开启" : "关闭"],
          ["目标 / 通道", `${currentDeviceLabel ?? "未选择设备"} · ${readyDevice ? preferredChannelLabel(readyDevice) : "—"}`],
          ["视频录制", options.record ? (proEdition ? "已启用" : "专业版未激活") : "未启用"],
        ];
        return [
          {
            kind: "custom",
            children: (
              <section className={`device-stage mirror-stage${sessionActive ? " is-live" : ""}`} aria-label="镜像会话概览">
                <div className="stage-copy">
                  <div className="stage-eyebrow"><span className={`dot ${sessionActive ? "busy" : "ok"}`} aria-hidden="true" />{sessionActive ? "MIRROR SESSION ACTIVE" : "SESSION READY"}<span>/</span>{readyDevice ? (connectionLabel(readyDevice) ?? "ADB") : "NO DEVICE"}</div>
                  <div className="stage-device-name">{currentDeviceLabel ?? "尚未连接手机"}</div>
                  <div className="stage-sub">{capabilities?.android_release ? `Android ${capabilities.android_release}` : "Android 版本待读取"} · 画面在独立镜像窗口中运行</div>
                  <div className="stage-status">
                    <span className={`badge ${sessionActive ? "ok" : "neutral"}`}>{sessionActive ? "镜像进行中" : "未开始"}</span>
                    {session && <span className="badge neutral">阶段 {session.phase} · 首帧{session.first_frame === "reached" ? "已到达" : "未确认"}</span>}
                  </div>
                  <div className="stage-metrics">
                    <div className="stage-metric"><b>{mirrorPower?.battery_level != null ? `${mirrorPower.battery_level}%` : "—"}</b><span>真实电量</span></div>
                    <div className="stage-metric"><b>{mirrorPower?.storage_free ?? "—"}</b><span>可用存储</span></div>
                    <div className="stage-metric"><b>{options.max_fps ?? "AUTO"}</b><span>帧率上限</span></div>
                  </div>
                  <div className="stage-actions">
                    <button type="button" className="btn btn-primary" onClick={() => readyDevice ? void startMirroring(readyDevice.serial) : openView("connect")} disabled={isLaunching}>{isLaunching ? "正在启动…" : sessionActive ? "重新启动镜像" : "开始镜像"}</button>
                    <button type="button" className="btn btn-secondary" onClick={() => void stopMirroring()} disabled={isStopping || activeSessionCount === 0}>结束镜像</button>
                    <button type="button" className="btn btn-secondary" onClick={() => openView("info")}>设备信息</button>
                  </div>
                </div>
                <div className="phone-wrap" aria-hidden="true"><div className="phone-glow" /><div className="phone"><div className="phone-screen"><div className="phone-island" /><div className="phone-clock"><b>{sessionActive ? "LIVE" : "ADB"}</b><span>MIRROR SESSION</span></div></div><div className="phone-nav" /></div></div>
                <div className="stage-footer"><span>{session ? `SESSION · ${session.phase.toUpperCase()}` : "SESSION · IDLE"}</span><span>LOCAL / NO CLOUD RELAY</span><span>{session?.first_frame === "reached" ? "FIRST FRAME REACHED" : "FIRST FRAME PENDING"}</span></div>
              </section>
            ),
          },
          ...(mirrorError ? [{ kind: "note" as const, text: mirrorError, kind_of_alert: "danger" as const }] : []),
          ...(!mirrorError && statusMessage ? [{ kind: "note" as const, text: statusMessage }] : []),
          {
            kind: "custom",
            children: (
              <div className="mirror-control-grid">
                <WorkspacePanel title="会话参数" hint="以下为当前真实设置；完整选项在“设置 / 镜像窗口”中修改。" actions={<button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSettingsGroup("mirror"); openView("settings"); }}>修改参数</button>}>
                  <dl className="mirror-params">{mirrorParams.map(([label, value]) => <div className="setting-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
                </WorkspacePanel>
                <div className="mirror-side-stack">
                  <WorkspacePanel title="会话操作" hint="截图与录制不重启镜像；旋转作用于镜像窗口。">
                    <div className="mirror-action-grid">
                      <button type="button" className="btn btn-secondary" disabled={!readyDevice || screenshotBusy} onClick={() => readyDevice && void captureScreen(readyDevice.serial)}>{screenshotBusy ? "截图处理中…" : "立即截图"}</button>
                      <button type="button" className="btn btn-secondary" disabled={recordingBusy} onClick={() => void toggleRecording()}>{recording?.active ? "结束录制" : "开始录制"}</button>
                      <button type="button" className="btn btn-secondary" onClick={() => { setSettingsGroup("shortcuts"); openView("settings"); }}>旋转快捷键 · {shortcuts.rotate.replace("CommandOrControl", isMac ? "Cmd" : "Ctrl").replace("Alt", isMac ? "Opt" : "Alt")}</button>
                    </div>
                  </WorkspacePanel>
                  <div className="notice alert-warn mirror-protected-note"><span aria-hidden="true">◇</span><span>支付、密码和受 FLAG_SECURE 保护的页面可能显示黑屏，这是 Android 的安全限制，不代表连接失败。</span></div>
                </div>
              </div>
            ),
          },
        ];
      }
      case "present":
        // X10-204：对齐 V4 原型 presentPage——permission-steps 横向三步带 +
        // home-grid 双栏（左「演示设置」2 个 switch 行 + 窗口排列行；右「演示材料」
        // 空态 surface，有文件时替换为真实文件表）。演示控制/演示增强等功能扩展收归网格下方。
        return [
          {
            kind: "custom",
            children: (
              <div className="permission-steps">
                {[
                  { title: "目标设备", desc: readyDevice ? (displayLabels[readyDevice.serial] ?? readyDevice.label) : "尚未连接", ok: !!readyDevice },
                  { title: "镜像引擎", desc: scrcpyReady ? "scrcpy 4.1 可用" : "镜像引擎不可用", ok: scrcpyReady },
                  { title: "窗口排列", desc: "单屏演示无需辅助功能权限", ok: true },
                ].map((step) => (
                  <div key={step.title} className={`permission-step${step.ok ? "" : " is-warn"}`}>
                    <b>{step.ok ? <Glyph name="check" /> : "!"} {step.title}</b>
                    <span>{step.desc}</span>
                  </div>
                ))}
              </div>
            ),
          },
          {
            kind: "custom",
            children: (
              <div className="home-grid present-grid">
                <section>
                  <div className="section-head">
                    <h2>演示设置</h2>
                  </div>
                  <div className="card present-settings-card">
                    <div className="setting-row">
                      <div className="setting-info">
                        <span className="setting-name">显示触摸点</span>
                        <span className="setting-desc">让观众看清你的点按位置。</span>
                      </div>
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-checked={options.show_touches}
                        aria-label="显示触摸点"
                        disabled={applyingOptions}
                        onClick={() => void applyOptionsUpdate({ ...options, show_touches: !options.show_touches })}
                      />
                    </div>
                    <div className="setting-row">
                      <div className="setting-info">
                        <span className="setting-name">演示时保持唤醒</span>
                        <span className="setting-desc">会话期间避免手机自动熄屏。</span>
                      </div>
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-checked={options.keep_awake}
                        aria-label="演示时保持唤醒"
                        disabled={applyingOptions}
                        onClick={() => void applyOptionsUpdate({ ...options, keep_awake: !options.keep_awake })}
                      />
                    </div>
                    <div className="setting-row">
                      <div className="setting-info">
                        <span className="setting-name">多设备窗口排列</span>
                        <span className="setting-desc">将多个镜像窗口按网格排列；macOS 需辅助功能权限。</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        onClick={() => void arrangeMirrorWindows()}
                        disabled={arrangeBusy || activeSessionCount === 0}
                      >
                        {arrangeBusy ? "排列中…" : "全部排列"}
                      </button>
                    </div>
                  </div>
                </section>
                <section>
                  <div className="section-head">
                    <h2>演示材料</h2>
                    {deckSlides.length > 0 ? (
                      <>
                        <span className="muted small">{deckSlides.length} 个本机文件</span>
                        <div className="actions">
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void addDeckSlides()}>添加文件</button>
                        </div>
                      </>
                    ) : null}
                  </div>
                  {deckSlides.length === 0 ? (
                    <div className="card empty present-material-empty">
                      <div className="empty-icon">
                        <NavIcon d="M4 5h16v14H4zM7 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM5 18l5-5 4 4 3-3 3 3" />
                      </div>
                      <h3>图片与 PDF 逐张投屏</h3>
                      <p>演示文件只在本机读取，不会上传；投屏时推送到手机并在镜像窗口展示。</p>
                      <button type="button" className="btn btn-secondary" onClick={() => void addDeckSlides()}>选择演示文件</button>
                    </div>
                  ) : (
                    <section className="card present-deck-card">
                      {deckNotice && <p className="notice ok" role="status">{deckNotice}</p>}
                      {deckError && <p className="notice bad" role="alert">{deckError}</p>}
                      <div className="table-wrap" role="region" aria-label="演示材料" tabIndex={0}>
                        <table className="table">
                          <thead>
                            <tr><th>#</th><th>文件</th><th>操作</th></tr>
                          </thead>
                          <tbody>
                            {deckSlides.map((slide, index) => (
                              <tr key={`${slide.path}-${index}`}>
                                <td className="muted">{index + 1}</td>
                                <td className="cell-name" title={slide.name}>{slide.name}</td>
                                <td className="cell-actions">
                                  <button type="button" className="btn-ghost" onClick={() => previewDeckSlide(slide)}>预览</button>
                                  <button type="button" className="btn-ghost" disabled={deckPresenting === slide.path} onClick={() => void presentDeckSlide(slide)}>
                                    {deckPresenting === slide.path ? "投屏中…" : "投屏到手机"}
                                  </button>
                                  <button type="button" className="btn-ghost" disabled={index === 0} onClick={() => moveDeckSlide(index, -1)} aria-label={`上移 ${slide.name}`}><Glyph name="arrow-up" /></button>
                                  <button type="button" className="btn-ghost" disabled={index === deckSlides.length - 1} onClick={() => moveDeckSlide(index, 1)} aria-label={`下移 ${slide.name}`}><Glyph name="arrow-down" /></button>
                                  <button type="button" className="btn-ghost danger" onClick={() => removeDeckSlide(index)}>移除</button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}
                </section>
              </div>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head">
                  <h3 className="card-title">演示控制</h3>
                  <span className="spacer" />
                </div>
                <div className="card-body">
                  <p className="hint">声音、桌面模式和窗口标注只作用于真实镜像会话。</p>
                  <div className="present-action-grid">
                    <button type="button" className="btn btn-danger" onClick={() => void stopMirroring()} disabled={isStopping || activeSessionCount === 0}>结束演示</button>
                    <button type="button" className="btn btn-secondary" onClick={() => void applyOptionsUpdate({ ...options, desktop_mode: !options.desktop_mode })} disabled={applyingOptions}>{options.desktop_mode ? "关闭桌面模式" : "开启桌面模式"}</button>
                    {/* X10-186：麦克风采集默认关闭，显式开启；开启时保留系统声音转发。 */}
                    <button type="button" className="btn btn-secondary" onClick={() => void applyOptionsUpdate({ ...options, mic_audio: !options.mic_audio, audio: options.mic_audio ? options.audio : true })} disabled={applyingOptions || options.camera_source}>{options.mic_audio ? "关闭手机麦克风" : "开启手机麦克风"}</button>
                    {/* X10-189：镜像窗口叠加层与多屏排版。 */}
                    <button type="button" className={`btn btn-secondary${overlayActive === "laser" ? " is-active" : ""}`} onClick={() => void (overlayActive === "laser" ? closeMirrorOverlay() : openMirrorOverlay("laser"))} disabled={activeSessionCount === 0}>{overlayActive === "laser" ? "关闭激光笔" : "激光笔"}</button>
                    <button type="button" className={`btn btn-secondary${overlayActive === "whiteboard" ? " is-active" : ""}`} onClick={() => void (overlayActive === "whiteboard" ? closeMirrorOverlay() : openMirrorOverlay("whiteboard"))} disabled={activeSessionCount === 0}>{overlayActive === "whiteboard" ? "关闭白板" : "白板标注"}</button>
                    <button type="button" className="btn btn-ghost" onClick={() => { setExpandedKbIds(new Set(["kb-demo"])); openView("help"); }}>查看演示指南</button>
                  </div>
                </div>
              </section>
            ),
          },
          // X10-189 阶段2：镜像窗口叠加层状态与多屏排版（真实状态原则，不写假数据）。
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head">
                  <h3 className="card-title">演示增强</h3>
                  <span className={`badge ${overlayActive ? "ok" : "neutral"}`}>{overlayActive ? `叠加层：${overlayActive === "laser" ? "激光笔" : "白板"}` : "未开启"}</span>
                  <span className="spacer" />
                </div>
                <div className="card-body">
                  <p className="hint">激光笔在镜像窗口上显示跟随指示点；白板可绘制箭头/矩形/圆并撤销清空（「注入」开关默认关闭，开启后笔画以触摸轨迹同步到手机）；「全部排列」把多台设备的镜像窗口按网格对齐到主屏。窗口移动权限：macOS 需「辅助功能」（系统设置 / 隐私与安全性 / 辅助功能 / 勾选 MirrorDock）；Windows 无需额外权限；Linux 需安装 xdotool（Wayland 下仅对 XWayland 窗口有效）。</p>
                  {overlayNotice && <p className="notice ok" role="status">{overlayNotice}</p>}
                  {overlayError && <p className="notice bad" role="alert">{overlayError}</p>}
                  {arrangeMessage && !overlayError && <p className="hint">最近一次排列：{arrangeMessage}</p>}
                  {overlayActive && (
                    <div className="chip-row" role="group" aria-label="叠加层操作">
                      <button type="button" className="chip" onClick={() => void closeMirrorOverlay()}>关闭叠加层</button>
                      <span className="muted">叠加层跟随镜像窗口移动（实时轮询）。</span>
                    </div>
                  )}
                </div>
              </section>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-demo）。
        ];
      case "keymap": {
        const profile = activeKeymapProfile;
        // X10-204：对齐 V4 原型 keymapPage——home-grid 双栏（左「我的方案」4 列表，
        // 右「手机键盘设置」surface）+「按键绑定预览」setting-row surface。
        // 方案编辑器、测试面板、全局快捷键等真实功能扩展收归下方卡片。
        const sceneSummary = (item: KeymapProfile) => {
          if (item.bindings.length === 0) return "尚未添加映射";
          const labels: Record<string, string> = { key: "按键", tap: "点击", swipe: "滑动" };
          const counts = new Map<string, number>();
          for (const binding of item.bindings) {
            counts.set(binding.action.kind, (counts.get(binding.action.kind) ?? 0) + 1);
          }
          return [...counts.entries()].map(([kind, count]) => `${labels[kind] ?? kind} ${count}`).join(" · ");
        };
        const focusKeymapEditor = () => {
          document.querySelector("[data-keymap-editor]")?.scrollIntoView({ behavior: "smooth", block: "start" });
        };
        return [
          {
            kind: "custom",
            children: (
              <div className="home-grid keymap-grid">
                <section>
                  <div className="section-head">
                    <h2>我的方案</h2>
                    <span className="muted small">{keymaps.profiles.length} 个本机方案</span>
                  </div>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr><th>方案</th><th>动作数</th><th>适用场景</th><th /></tr>
                      </thead>
                      <tbody>
                        {keymaps.profiles.length === 0 ? (
                          <tr><td colSpan={4} className="muted">还没有键位方案；点页头「新建方案」创建。</td></tr>
                        ) : keymaps.profiles.map((item) => (
                          <tr key={item.id}>
                            <td className="cell-title">
                              {item.name}
                              {keymaps.activeId === item.id ? <span className="badge ok">当前</span> : null}
                            </td>
                            <td>{item.bindings.length}</td>
                            <td className="muted">{sceneSummary(item)}</td>
                            <td>
                              <div className="ops">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-secondary"
                                  onClick={() => { persistKeymaps({ ...keymaps, activeId: item.id }); focusKeymapEditor(); }}
                                >
                                  编辑
                                </button>
                                <button type="button" className="btn btn-sm btn-secondary" onClick={() => void exportKeymaps(item)}>导出</button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
                <section>
                  <div className="section-head">
                    <h2>手机键盘设置</h2>
                  </div>
                  <div className="card keymap-keyboard-card">
                    <p className="small muted keymap-keyboard-hint">键盘直输无响应或字符错误时，请在手机上确认实体键盘布局为“英语（美国）”。</p>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={!readySerial || keyboardBusy}
                      onClick={() => void openKeyboardSettings()}
                    >
                      {keyboardBusy ? "正在处理…" : "在手机上打开设置"}
                    </button>
                  </div>
                </section>
              </div>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="keymap-preview-section">
                <div className="section-head">
                  <h2>按键绑定预览</h2>
                  <span className="muted small">选择方案后可编辑</span>
                </div>
                <div className="card keymap-preview">
                  {!profile || profile.bindings.length === 0 ? (
                    <p className="hint">选择一个方案并添加映射后，这里会列出物理键与注入动作的对应关系。</p>
                  ) : profile.bindings.map((binding) => (
                    <div className="setting-row" key={binding.physicalKey}>
                      <span className="grow">{binding.label}</span>
                      <span className="grow muted">{describeAction(binding.action)}</span>
                      <kbd className="mono">{physicalKeyLabel(binding.physicalKey)}</kbd>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={focusKeymapEditor}>修改</button>
                    </div>
                  ))}
                </div>
              </section>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="card" data-keymap-editor>
                <div className="card-head">
                  <h3 className="card-title">方案编辑器</h3>
                  {profile ? <span className="badge neutral">{profile.name} · {profile.bindings.length} 条映射</span> : null}
                  <span className="spacer" />
                </div>
                <div className="card-body">
                  <div className="assistant-chip-row" role="group" aria-label="映射方案">
                    {keymaps.profiles.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`chip${keymaps.activeId === item.id ? " active" : ""}`}
                        onClick={() => persistKeymaps({ ...keymaps, activeId: item.id })}
                      >
                        {item.name}
                      </button>
                    ))}
                    <button type="button" className="chip" onClick={createKeymapProfile}>＋ 新建方案</button>
                  </div>
                  {profile ? (
                    <div className="plan-grid" style={{ marginTop: 12 }}>
                      <article className="plan-card">
                        <h4>{profile.name}<span className="badge neutral">{profile.bindings.length} 步</span></h4>
                        {profile.bindings.length > 0 ? profile.bindings.map((binding) => (
                          <div className="step-row" key={binding.physicalKey}>
                            <span>{binding.label}</span>
                            <span className="mono"><kbd className="kbd">{physicalKeyLabel(binding.physicalKey)}</kbd></span>
                            <span className="mono">{describeAction(binding.action)}</span>
                            <span className="detail-ops">
                              <button type="button" className="btn-ghost" disabled={!readyDevice} onClick={() => void testBinding(binding)}>测试</button>
                              <button type="button" className="btn-ghost danger" onClick={() => removeKeymapBinding(binding.physicalKey)}>删除</button>
                            </span>
                          </div>
                        )) : <p className="hint">这个方案还没有映射条目；在下方添加。</p>}
                        <div className="detail-row">
                          <button
                            type="button"
                            className={`btn btn-sm${capturingKey ? " btn-primary" : " btn-secondary"}`}
                            onClick={() => setCapturingKey(true)}
                          >
                            {capturingKey ? "请按下任意键…" : capturedKey ? `物理键：${capturedKey.label}` : "捕获按键"}
                          </button>
                          <AppSelect value={newActionKind} onChange={(next) => setNewActionKind(next as typeof newActionKind)} ariaLabel="注入动作类型" options={[{ value: "key", label: "按键" }, { value: "tap", label: "点击" }, { value: "swipe", label: "滑动" }]} />
                          {newActionKind === "key" && (
                            <AppSelect value={newKeycode} onChange={setNewKeycode} ariaLabel="Android 按键码" options={INJECTABLE_KEYCODES.map((item) => ({ value: item.value, label: item.label }))} />
                          )}
                          {newActionKind === "tap" && (
                            <span className="detail-row">
                              X <input className="input mono" style={{ width: 64 }} value={draftTap.x} onChange={(event) => setDraftTap({ ...draftTap, x: event.target.value })} inputMode="numeric" aria-label="点击 X 坐标" />
                              Y <input className="input mono" style={{ width: 64 }} value={draftTap.y} onChange={(event) => setDraftTap({ ...draftTap, y: event.target.value })} inputMode="numeric" aria-label="点击 Y 坐标" />
                            </span>
                          )}
                          {newActionKind === "swipe" && (
                            <span className="detail-row">
                              起 X <input className="input mono" style={{ width: 58 }} value={draftSwipe.x1} onChange={(event) => setDraftSwipe({ ...draftSwipe, x1: event.target.value })} inputMode="numeric" aria-label="滑动起点 X" />
                              Y <input className="input mono" style={{ width: 58 }} value={draftSwipe.y1} onChange={(event) => setDraftSwipe({ ...draftSwipe, y1: event.target.value })} inputMode="numeric" aria-label="滑动起点 Y" />
                              终 X <input className="input mono" style={{ width: 58 }} value={draftSwipe.x2} onChange={(event) => setDraftSwipe({ ...draftSwipe, x2: event.target.value })} inputMode="numeric" aria-label="滑动终点 X" />
                              Y <input className="input mono" style={{ width: 58 }} value={draftSwipe.y2} onChange={(event) => setDraftSwipe({ ...draftSwipe, y2: event.target.value })} inputMode="numeric" aria-label="滑动终点 Y" />
                              时长 <input className="input mono" style={{ width: 72 }} value={draftSwipe.duration} onChange={(event) => setDraftSwipe({ ...draftSwipe, duration: event.target.value })} inputMode="numeric" aria-label="滑动时长毫秒" />
                            </span>
                          )}
                          <button type="button" className="btn btn-primary btn-sm" onClick={addKeymapBinding}>添加到方案</button>
                        </div>
                        {keymapError && <p className="field-error" role="alert">{keymapError}</p>}
                        {keymapNotice && <p className="hint" role="status">{keymapNotice}</p>}
                        <div className="plan-foot">
                          {/* X10-140：方案备份与迁移，走本机 .json 文件。 */}
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportKeymaps()}>导出全部</button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void importKeymaps()}>导入方案</button>
                          {options.desktop_mode ? (
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void restoreDesktopView()} disabled={keyboardBusy}>恢复桌面模式画面</button>
                          ) : null}
                          <button type="button" className="btn-ghost danger" style={{ marginInlineStart: "auto" }} onClick={() => deleteKeymapProfile(profile.id)}>删除方案</button>
                        </div>
                      </article>
                    </div>
                  ) : (
                    <>
                      {keymaps.profiles.length > 0 && (
                        <div className="alert alert-info" style={{ marginTop: 12 }}>
                          <div className="alert-text">本机已恢复 {keymaps.profiles.length} 个方案；点方案名选中后编辑。</div>
                        </div>
                      )}
                      <div className="assistant-action-row" style={{ marginTop: 8 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportKeymaps()} disabled={keymaps.profiles.length === 0}>导出方案</button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void importKeymaps()}>导入方案</button>
                      </div>
                    </>
                  )}
                </div>
              </section>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head"><h3 className="card-title">测试面板</h3><span className="spacer" /></div>
                <div className="card-body">
                  <div className="assistant-capture-zone" tabIndex={0} role="group" aria-label="按键测试面板" onKeyDown={handleTestPanelKeyDown}>
                    <p>点这里获得焦点，然后按已映射的物理键——动作会通过 adb 注入到「{currentDeviceLabel ?? "已授权设备"}」。未映射的键不会发送。</p>
                    {lastInjected && <p className="hint" role="status">{lastInjected}</p>}
                  </div>
                </div>
              </section>
            ),
          },
          // 功能扩展：本机全局快捷键（原型无此区块，属真实会话能力，保留在下方）。
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head"><h3 className="card-title">本机全局快捷键</h3><span className="spacer" /></div>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>动作</th><th>快捷键</th></tr></thead>
                    <tbody>
                      <tr><td>截图</td><td className="mono">{shortcuts.screenshot}</td></tr>
                      <tr><td>录制开关</td><td className="mono">{shortcuts.record}</td></tr>
                      <tr><td>旋转画面</td><td className="mono">{shortcuts.rotate}</td></tr>
                    </tbody>
                  </table>
                </div>
              </section>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-keymap）；这里是操作回执，属动态状态。
          ...(keyboardNotice ? [{ kind: "note" as const, text: keyboardNotice }] : []),
        ];
      }
      case "schedule":
        return [
          // X10-207：对齐原型 schedulePage——.notice.warn（时钟图标）直接接
          // table-wrap 5 列表，外层不套 section/section-head（原型无此骨架）。
          {
            kind: "custom",
            children: (
              <>
                <div className="connect-notice warn" role="status">
                  <span className="connect-notice-icon" aria-hidden="true"><NavIcon d="M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" /></span>
                  <span>定时录制依赖已有设备与镜像会话。电脑休眠、应用退出或设备断开时，计划会记录失败原因，不会假装录制成功。</span>
                </div>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr><th>计划时间</th><th>录制时长</th><th>网络限制</th><th>状态</th><th>操作</th></tr>
                    </thead>
                    <tbody>
                      {recordPlans.length === 0 ? (
                        <tr><td colSpan={5} className="muted">还没有录制计划；填写下方表单添加。</td></tr>
                      ) : recordPlans.map((plan) => (
                        <tr key={plan.id}>
                          <td className="cell-title">{plan.name} {plan.time}</td>
                          <td>{plan.durationMin} 分钟</td>
                          <td>{plan.network === "wifi" ? "仅 Wi-Fi" : "不限制"}</td>
                          <td><span className={`badge ${plan.enabled ? "ok" : "neutral"}`}>{plan.enabled ? "已启用" : "已暂停"}</span></td>
                          <td>
                            <div className="ops">
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={planStartingId !== null || recording?.active === true}
                                title={recording?.active ? "已有录制进行中" : undefined}
                                onClick={() => void runPlanRecording(plan)}
                              >
                                {planStartingId === plan.id ? "启动中…" : "立即录制"}
                              </button>
                              <button type="button" className="btn btn-sm btn-ghost" aria-pressed={plan.enabled} onClick={() => toggleRecordPlan(plan.id)}>{plan.enabled ? "暂停" : "启用"}</button>
                              <button type="button" className="btn btn-sm btn-ghost danger" aria-label={`删除计划：${plan.name}`} onClick={() => removeRecordPlan(plan.id)}>删除</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head"><h3 className="card-title">添加计划</h3><span className="spacer" /></div>
                <div className="card-body">
                  <form className="detail-row" aria-label="添加录制计划" onSubmit={(event) => { event.preventDefault(); addRecordPlan(); }}>
                    <input className="input grow" aria-label="计划名称" placeholder="计划名称" value={draftPlan.name} onChange={(e) => setDraftPlan({ ...draftPlan, name: e.target.value })} />
                    <input className="input" aria-label="开始时间" type="time" value={draftPlan.time} onChange={(e) => setDraftPlan({ ...draftPlan, time: e.target.value })} />
                    <input className="input" style={{ width: 88 }} aria-label="时长（分钟）" type="number" min={1} max={240} value={draftPlan.duration} onChange={(e) => setDraftPlan({ ...draftPlan, duration: e.target.value })} />
                    <AppSelect ariaLabel="网络限制" value={draftPlan.network} onChange={(next) => setDraftPlan({ ...draftPlan, network: next as "wifi" | "any" })} options={[{ value: "wifi", label: "仅 Wi-Fi" }, { value: "any", label: "不限制" }]} />
                    <button type="submit" className="btn btn-primary btn-sm">添加计划</button>
                  </form>
                  {planRunLog.length > 0 && (
                    <div className="card-section" style={{ marginTop: 12 }}>
                      <strong>计划运行日志</strong>
                      <ul className="assistant-note-list" aria-label="计划运行日志">
                        {planRunLog.map((entry, index) => (
                          <li key={`${entry.at}-${index}`}>
                            <span className="assistant-muted">{new Date(entry.at).toLocaleTimeString()} · {entry.planName}</span>
                            <span className={entry.error ? "assistant-error-text" : ""}>{entry.text}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </section>
            ),
          },
          // X10-207：以下为原型没有的真实功能扩展，归位到原型内容之下，不删除。
          { kind: "kv", title: "录制状态", tone: 4, items: [["录制", recording?.active ? "进行中" : recording ? "已结束" : "未开始"], ["文件", recording?.file_name ?? "—"], ["计划停止", planStopRef.current ? new Date(planStopRef.current.at).toLocaleTimeString() : "无"], ["设备授权", "录制经既有会话，不绕过授权"]] },
          { kind: "actions", actions: [{ label: "开始录制", primary: true, onClick: () => void toggleRecording(), disabled: recordingBusy }, { label: "结束录制", onClick: () => void toggleRecording(), disabled: recordingBusy || !recording?.active, danger: true }] },
          // X10-159：静态说明移入帮助中心知识库（kb-plans），此处只保留动态错误。
          ...(recordingError ? [{ kind: "note" as const, text: recordingError, kind_of_alert: "warn" as const }] : []),
        ];
      case "replay": {
        const script = activeReplay;
        // X10-206：对齐原型 replayPage「更新时间」列；旧本机数据无 updatedAt
        // 时诚实显示「—」，不伪造时间。
        const replayUpdatedText = (item: ReplayScript) => {
          if (!item.updatedAt) return "—";
          const date = new Date(item.updatedAt);
          const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
          const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
          const dayDiff = Math.round((startOf(new Date()) - startOf(date)) / 86400000);
          if (dayDiff === 0) return `今天 ${hhmm}`;
          if (dayDiff === 1) return `昨天 ${hhmm}`;
          return `${date.getMonth() + 1}月${date.getDate()}日 ${hhmm}`;
        };
        const focusReplayEditor = () => {
          document.querySelector("[data-replay-editor]")?.scrollIntoView({ behavior: "smooth", block: "start" });
        };
        return [
          {
            kind: "custom",
            children: (
              <div className="home-grid replay-grid">
                <section>
                  <div className="section-head">
                    <h2>回放脚本</h2>
                    <span className="grow" />
                    <span className="small muted">日常重复操作</span>
                  </div>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr><th>脚本</th><th>步骤</th><th>更新时间</th><th /></tr>
                      </thead>
                      <tbody>
                        {replays.length === 0 ? (
                          <tr><td colSpan={4} className="muted">还没有回放脚本；在下方步骤编辑器里新建。</td></tr>
                        ) : replays.map((item) => (
                          <tr key={item.id}>
                            <td className="cell-title">{item.name}</td>
                            <td className="mono">{item.steps.length}</td>
                            <td className="small muted">{replayUpdatedText(item)}</td>
                            <td>
                              <div className="ops">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => { setActiveReplayId(item.id); focusReplayEditor(); }}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={replayRunning || item.steps.length === 0}
                                  onClick={() => void runReplayScript(item)}
                                >
                                  运行
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
                <section>
                  <div className="section-head">
                    <h2>执行边界</h2>
                    <span className="grow" />
                  </div>
                  <div className="card replay-boundary">
                    <dl className="kv">
                      <dt>输入授权</dt><dd>需要已授权设备</dd>
                      <dt>取消方式</dt><dd>点击停止或移动鼠标</dd>
                      <dt>敏感输入</dt><dd>不记录密码与屏幕帧</dd>
                    </dl>
                    <button
                      type="button"
                      className="btn btn-danger replay-boundary-stop"
                      disabled={!replayRunning}
                      onClick={() => { replayCancelRef.current = true; }}
                    >
                      停止回放
                    </button>
                  </div>
                </section>
              </div>
            ),
          },
          {
            kind: "custom",
            children: (
              <section className="card" data-replay-editor>
                <div className="card-head">
                  <h3 className="card-title">步骤编辑器</h3>
                  <span className="spacer" />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={createReplayScript}>＋ 新建脚本</button>
                </div>
                <div className="card-body">
                  <div className="assistant-chip-row" role="group" aria-label="回放脚本">
                    {replays.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`chip${activeReplayId === item.id ? " active" : ""}`}
                        onClick={() => setActiveReplayId(item.id)}
                      >
                        {item.name}
                      </button>
                    ))}
                  </div>
                  {script ? (
                    <div className="plan-grid" style={{ marginTop: 12 }}>
                      <article className="plan-card">
                        <h4>{script.name}<span className="badge neutral">{script.steps.length} 步</span></h4>
                        {script.steps.length > 0 ? script.steps.map((step, index) => (
                          <div className="step-row" key={`${step.kind}-${index}`}>
                            <span>{index + 1} · {describeStep(step)}</span>
                            <span className="mono">{replayStatus?.[index] ?? "—"}</span>
                            <span className="mono" />
                            <span className="detail-ops">
                              <button type="button" className="btn-ghost" onClick={() => moveReplayStep(index, -1)} disabled={index === 0}>上移</button>
                              <button type="button" className="btn-ghost" onClick={() => moveReplayStep(index, 1)} disabled={index === script.steps.length - 1}>下移</button>
                              <button type="button" className="btn-ghost danger" onClick={() => removeReplayStep(index)} disabled={replayRunning}>删除</button>
                            </span>
                          </div>
                        )) : <p className="hint">脚本还没有步骤；在下方添加动作。</p>}
                        <div className="detail-row">
                          <AppSelect value={draftStepKind} onChange={(next) => setDraftStepKind(next as typeof draftStepKind)} ariaLabel="步骤类型" options={[{ value: "tap", label: "点击" }, { value: "swipe", label: "滑动" }, { value: "key", label: "按键" }]} />
                          {draftStepKind === "key" && (
                            <AppSelect value={newKeycode} onChange={setNewKeycode} ariaLabel="Android 按键码" options={INJECTABLE_KEYCODES.map((item) => ({ value: item.value, label: item.label }))} />
                          )}
                          {draftStepKind === "tap" && (
                            <span className="detail-row">
                              X <input className="input mono" style={{ width: 64 }} value={draftTap.x} onChange={(event) => setDraftTap({ ...draftTap, x: event.target.value })} inputMode="numeric" aria-label="点击 X 坐标" />
                              Y <input className="input mono" style={{ width: 64 }} value={draftTap.y} onChange={(event) => setDraftTap({ ...draftTap, y: event.target.value })} inputMode="numeric" aria-label="点击 Y 坐标" />
                            </span>
                          )}
                          {draftStepKind === "swipe" && (
                            <span className="detail-row">
                              起 X <input className="input mono" style={{ width: 58 }} value={draftSwipe.x1} onChange={(event) => setDraftSwipe({ ...draftSwipe, x1: event.target.value })} inputMode="numeric" aria-label="滑动起点 X" />
                              Y <input className="input mono" style={{ width: 58 }} value={draftSwipe.y1} onChange={(event) => setDraftSwipe({ ...draftSwipe, y1: event.target.value })} inputMode="numeric" aria-label="滑动起点 Y" />
                              终 X <input className="input mono" style={{ width: 58 }} value={draftSwipe.x2} onChange={(event) => setDraftSwipe({ ...draftSwipe, x2: event.target.value })} inputMode="numeric" aria-label="滑动终点 X" />
                              Y <input className="input mono" style={{ width: 58 }} value={draftSwipe.y2} onChange={(event) => setDraftSwipe({ ...draftSwipe, y2: event.target.value })} inputMode="numeric" aria-label="滑动终点 Y" />
                              时长 <input className="input mono" style={{ width: 72 }} value={draftSwipe.duration} onChange={(event) => setDraftSwipe({ ...draftSwipe, duration: event.target.value })} inputMode="numeric" aria-label="滑动时长毫秒" />
                            </span>
                          )}
                          <label className="detail-row">
                            等待(ms)
                            <input className="input mono" style={{ width: 76 }} value={draftStepWait} onChange={(event) => setDraftStepWait(event.target.value)} inputMode="numeric" aria-label="执行前等待毫秒" />
                          </label>
                          <button type="button" className="btn btn-primary btn-sm" onClick={addReplayStep}>添加步骤</button>
                        </div>
                        {replayError && <p className="field-error" role="alert">{replayError}</p>}
                        <div className="plan-foot">
                          {/* X10-140：脚本备份与迁移。 */}
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportReplays()}>导出脚本</button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void importReplays()}>导入脚本</button>
                          <button type="button" className="btn-ghost danger" style={{ marginInlineStart: "auto" }} onClick={() => deleteReplayScript(script.id)} disabled={replayRunning}>删除脚本</button>
                        </div>
                      </article>
                    </div>
                  ) : (
                    <>
                      {replays.length > 0 && (
                        <div className="alert alert-info" style={{ marginTop: 12 }}>
                          <div className="alert-text"><span>本机已恢复</span> {replays.length} <span>个脚本；点脚本名选中后编排或回放。</span></div>
                        </div>
                      )}
                      <p className="hint" style={{ marginTop: 12 }}>还没有选中脚本；点上方列表的「编辑」，或新建一个脚本。</p>
                      <div className="assistant-action-row" style={{ marginTop: 8 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportReplays()} disabled={replays.length === 0}>导出脚本</button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void importReplays()}>导入脚本</button>
                      </div>
                    </>
                  )}
                </div>
              </section>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-replay），此处只保留动态回放通知。
          ...(replayNotice ? [{ kind: "note" as const, text: replayNotice }] : []),
        ];
      }
      case "files":
        return [
          {
            kind: "custom",
            children: (
              <div className="transfer-layout">
                {/* X10-208：对齐原型 filesPage——左宽栏「手机 → 电脑」3 列表，
                    右窄栏「电脑 → 手机」dropzone + 手动剪贴板 surface（旧实现左右顺序反转）。 */}
                <section className="transfer-files-card">
                  <div className="section-head">
                    <h2>手机 / 电脑</h2>
                    <span className="grow" />
                    {deviceFiles !== null && <span className="small muted">{deviceFiles.length} 项</span>}
                  </div>
                  <div className="table-wrap" role="region" aria-label="手机发送区" tabIndex={0}>
                    <table className="table">
                      <thead>
                        <tr><th>文件</th><th>状态</th><th>操作</th></tr>
                      </thead>
                      <tbody>
                        {transferGroups.length === 0 ? (
                          <tr><td colSpan={3} className="muted">{deviceFiles === null ? "尚未读取手机文件，点页头「刷新文件」查看。" : "当前没有可显示文件。"}</td></tr>
                        ) : transferGroups.flatMap((group) => group.files.map((name) => (
                          <tr key={name}>
                            <td>
                              <div className="file-name">
                                <span className="file-icon" aria-hidden="true"><NavIcon d={fileTypeLabel(name) === "图片" ? "M3 5h18v14H3zM7 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM4 18l5-5 4 4 3-3 4 4" : fileTypeLabel(name) === "安装包" ? "M12 3v12m-4-4 4 4 4-4M5 20h14" : "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"} /></span>
                                <span className="truncate" title={name}>{name}</span>
                              </div>
                              <span className="cell-sub">{fileTypeLabel(name)} · 大小未读取</span>
                            </td>
                            <td>{fetchedFiles[name] ? <span className="badge ok">已取回</span> : fetchErrors[name] ?? <span className="badge neutral">可取回</span>}</td>
                            <td>
                              <div className="ops">
                                {fetchingName === name ? <span className="hint">正在取回…</span> : fetchedFiles[name] ? (
                                  // 状态列已有「已取回」徽标，这里不再渲染一个永远禁用的假按钮。
                                  <span className="hint" aria-hidden="true">已取回</span>
                                ) : fetchErrors[name] ? (
                                  <button type="button" className="btn btn-sm" aria-label="重试" disabled={fetchingName !== null} onClick={() => void fetchDeviceFile(transferDeviceSerial ?? "", name)}>重试</button>
                                ) : (
                                  <button type="button" className="btn btn-sm" aria-label="取回到电脑" disabled={fetchingName !== null} onClick={() => void fetchDeviceFile(transferDeviceSerial ?? "", name)}>取回</button>
                                )}
                                <button type="button" className="btn btn-sm btn-ghost danger" disabled={fetchingName !== null} onClick={() => void confirmDeleteDeviceFile(name)}>删除</button>
                              </div>
                            </td>
                          </tr>
                        )))}
                      </tbody>
                    </table>
                  </div>
                  <div className="row transfer-foot">
                    <span className="small muted">文件通道不依赖镜像会话；读取失败会明确显示，不会伪装成空目录。</span>
                    <span className="spacer" />
                    <button type="button" className="btn btn-sm" onClick={() => void openFetchedFolder()}>打开下载目录</button>
                  </div>
                </section>
                <aside className="transfer-side">
                  <div className="section-head"><h2>电脑 / 手机</h2></div>
                  <button
                    type="button"
                    className="dropzone"
                    disabled={!transferDeviceSerial || transferBusy}
                    onClick={() => transferDeviceSerial && void sendFileTo(transferDeviceSerial)}
                  >
                    <NavIcon d="M12 16V4m-4 4 4-4 4 4M5 20h14" />
                    <b>拖入文件，或点击选择</b>
                    <span>APK 会进入安装流程，其他文件发送到手机发送区</span>
                    <span className="badge neutral">{transferDeviceSerial ? `目标：${currentDeviceLabel ?? transferDeviceSerial}` : "连接设备后可用"}</span>
                  </button>
                  <div className="surface clipboard-surface">
                    <div className="section-head"><h2>手动剪贴板</h2></div>
                    {incomingClipboard && (
                      <div className="alert alert-info" role="status">
                        <div className="alert-text">
                          <b>手机发来一段剪贴板文字</b>
                          <p className="clipboard-preview">{incomingClipboard}</p>
                        </div>
                        <div className="alert-actions">
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => void acceptIncomingClipboard()}>复制到本机</button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setIncomingClipboard(null)}>忽略</button>
                        </div>
                      </div>
                    )}
                    <p className="small muted transfer-clip-note">仅在点击按钮时读写，不后台监听。</p>
                    <p className="small muted transfer-clip-note">文字在本机与已配对手机之间直传，不进日志。</p>
                    <button type="button" className="btn btn-sm" disabled={!transferDeviceSerial} aria-label="发送本机剪贴板到手机" onClick={() => void sendClipboardToPhone()}>发送本机剪贴板</button>
                    {clipboardNotice && <p className="hint" role="status">{clipboardNotice}</p>}
                  </div>
                </aside>
              </div>
            ),
          },
          {
            kind: "note",
            text: [transferError, transferMessage].filter(Boolean).join(" "),
          },
        ];
      case "fileman": {
        // X10-166 文件管理：浏览手机公共存储（完整读写）。目录按需加载，不随会话轮询。
        // 排序：文件夹在前、文件在后，各自按名称本地化排序（不依赖 ls 返回顺序）。
        const entries = (fmEntries ?? []).slice().sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
          return a.name.localeCompare(b.name, "zh-Hans-CN");
        });
        const query = fmSearch.trim().toLowerCase();
        const visible = query
          ? entries.filter((entry) => entry.name.toLowerCase().includes(query))
          : entries;
        // 面包屑：相对根的路径段（`/storage/emulated/0` 之上不展示）。
        const rel = fmPath === PHONE_FM_ROOT ? "" : fmPath.slice(PHONE_FM_ROOT.length).replace(/^\/+/, "");
        const crumbs = rel ? rel.split("/") : [];
        const fmSize = (entry: PhoneDirEntry) => {
          if (entry.kind === "dir") return "—";
          if (entry.size < 1024) return `${entry.size} 字节`;
          if (entry.size < 1024 * 1024) return `${Math.round(entry.size / 1024)} KB`;
          if (entry.size < 1024 * 1024 * 1024) return `${(entry.size / 1024 / 1024).toFixed(1)} MB`;
          return `${(entry.size / 1024 / 1024 / 1024).toFixed(2)} GB`;
        };
        const fmTime = (entry: PhoneDirEntry) => {
          if (!entry.modified) return "—";
          const date = new Date(entry.modified * 1000);
          const pad = (value: number) => String(value).padStart(2, "0");
          return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
        };
        const canFm = Boolean(transferDeviceSerial) && !fmBusy;
        return [
          {
            kind: "custom",
            children: (
              <>
                {/* X10-209：对齐原型 filemanPage 单行 filter-bar——面包屑 surface + 搜索框。 */}
                <div className="filter-bar">
                  <div className="row surface fm-crumb-bar" role="navigation" aria-label="当前目录" title={fmPath}>
                    {/* 原型为裸 17px svg（非 28px file-icon 底盒），NavIcon 尺寸正好一致。 */}
                    <NavIcon d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                    {/* 原型面包屑只有根入口可点，其后是 muted 当前目录名纯文本（state.path）。 */}
                    <button type="button" className="text-btn" disabled={!canFm} onClick={() => transferDeviceSerial && void fmGoRoot(transferDeviceSerial)}>
                      内部存储
                    </button>
                    <span className="fm-crumb-sep muted">/</span>
                    <span className="muted">{crumbs.length ? crumbs[crumbs.length - 1] : "内部存储"}</span>
                  </div>
                  <span className="spacer" />
                  <label className="search-field">
                    <NavIcon d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35" />
                    <input
                      type="search"
                      placeholder="搜索当前目录"
                      value={fmSearch}
                      onChange={(event) => setFmSearch(event.target.value)}
                      aria-label="搜索当前目录"
                    />
                  </label>
                </div>
                  {!transferDeviceSerial ? (
                    <div className="empty state-empty"><span className="empty-icon" aria-hidden="true">▤</span><h3>连接手机后浏览文件</h3><p>连接设备并授权后，这里会显示手机公共存储；不需要开启镜像会话。</p><button type="button" className="btn btn-secondary btn-sm" onClick={() => openView("connect")}>打开连接与授权</button></div>
                  ) : fmEntries === null ? (
                    <div className="empty state-empty" role={fmError ? "alert" : "status"}><span className={`empty-icon${fmBusy ? " state-spinner" : ""}`} aria-hidden="true">{fmBusy ? "" : "▤"}</span><h3>{fmBusy ? "正在读取目录" : fmError ? "目录读取失败" : "尚未读取目录"}</h3><p>{fmError ?? (fmBusy ? "正在通过 ADB 获取真实文件列表。" : "点“刷新”查看当前目录。")}</p>{!fmBusy && <button type="button" className="btn btn-secondary btn-sm" onClick={() => transferDeviceSerial && void loadFmDir(transferDeviceSerial, fmPath)}>重新读取</button>}</div>
                  ) : visible.length === 0 ? (
                    <div className="empty state-empty"><span className="empty-icon" aria-hidden="true"><Glyph name="search" /></span><h3>{query ? "没有匹配的条目" : "这个文件夹是空的。"}</h3><p>{query ? `当前目录中没有名称包含「${fmSearch}」的文件或文件夹。` : "可以上传文件，或在当前目录新建文件夹。"}</p>{query && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setFmSearch("")}>清除筛选</button>}</div>
                  ) : fmView === "grid" ? (
                    <div className="fm-grid" role="list" aria-label="手机存储目录（宫格视图）">
                      {visible.map((entry) => {
                        const isDir = entry.kind === "dir";
                        const busy = fmBusyEntry === entry.name;
                        return (
                          <div className="fm-tile" role="listitem" key={entry.name}>
                            <button
                              type="button"
                              className="fm-tile-main"
                              disabled={busy}
                              onClick={() => transferDeviceSerial && void fmOpenEntry(transferDeviceSerial, entry)}
                              title={isDir ? `打开文件夹 ${entry.name}` : `下载 ${entry.name}`}
                            >
                              <span className={`fm-tile-icon${isDir ? " dir" : ""}`} aria-hidden="true">
                                {isDir ? (
                                  <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
                                ) : (
                                  <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z" /><path d="M14 2v6h6" /></svg>
                                )}
                              </span>
                              <span className="fm-tile-name" title={entry.name}>{entry.name}</span>
                              <span className="fm-tile-meta">{isDir ? "文件夹" : fmSize(entry)}</span>
                            </button>
                            <span className="fm-tile-actions">
                              {busy ? (
                                <span className="hint">处理中…</span>
                              ) : (
                                <>
                                  {isDir ? (
                                    <button type="button" className="btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmOpenEntry(transferDeviceSerial, entry)}>打开</button>
                                  ) : (
                                    <button type="button" className="btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmDownload(transferDeviceSerial, entry)}>下载</button>
                                  )}
                                  <button type="button" className="btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmRename(transferDeviceSerial, entry)}>重命名</button>
                                  <button type="button" className="btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmDelete(transferDeviceSerial, entry)}>删除</button>
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="table-wrap fm-table-wrap" role="region" aria-label="手机存储目录" tabIndex={0}>
                      <table className="table">
                        <thead>
                          <tr><th>名称</th><th>大小</th><th>修改时间</th><th>操作</th></tr>
                        </thead>
                        <tbody>
                          {visible.map((entry) => {
                            const isDir = entry.kind === "dir";
                            const busy = fmBusyEntry === entry.name;
                            return (
                              <tr key={entry.name}>
                                <td>
                                  <button
                                    type="button"
                                    className="fm-name"
                                    disabled={busy}
                                    onClick={() => transferDeviceSerial && void fmOpenEntry(transferDeviceSerial, entry)}
                                    title={entry.name}
                                  >
                                    <span className="file-icon" aria-hidden="true">
                                      {/* 图标 path 逐项对齐原型 icon map：folder / fileman。 */}
                                      <NavIcon d={isDir
                                        ? "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"
                                        : "M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18"}
                                      />
                                    </span>
                                    <span className="truncate">{entry.name}</span>
                                  </button>
                                </td>
                                {/* 原型大小/时间列为裸文本（继承 table 11.5px），不用 cell-sub 包裹。 */}
                                <td>{isDir ? "文件夹" : fmSize(entry)}</td>
                                <td>{fmTime(entry)}</td>
                                <td>
                                  <div className="ops">
                                    {busy ? (
                                      <span className="hint">处理中…</span>
                                    ) : (
                                      <>
                                        {isDir ? (
                                          <button type="button" className="btn btn-sm" disabled={!canFm} onClick={() => transferDeviceSerial && void fmOpenEntry(transferDeviceSerial, entry)}>打开</button>
                                        ) : (
                                          <button type="button" className="btn btn-sm" disabled={!canFm} onClick={() => transferDeviceSerial && void fmDownload(transferDeviceSerial, entry)}>下载</button>
                                        )}
                                        <button type="button" className="btn btn-sm btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmRename(transferDeviceSerial, entry)}>重命名</button>
                                        <button type="button" className="btn btn-sm btn-ghost danger" disabled={!canFm} onClick={() => transferDeviceSerial && void fmDelete(transferDeviceSerial, entry)}>删除</button>
                                      </>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                {/* X10-209：原型 filemanPage 底部公共目录说明（逐字文案）。 */}
                <p className="small muted fm-foot-note">仅可访问 Android 允许的公共目录；系统目录和其他应用私有数据不会被读取。</p>
                {/* X10 扩展归位（原型无此工具行）：新建文件夹 / 上一级 / 列表·宫格切换，真实能力不删除。 */}
                <div className="fm-ext-row">
                  <button type="button" className="btn btn-sm btn-ghost" disabled={!canFm} onClick={() => transferDeviceSerial && void fmMkdir(transferDeviceSerial)}>
                    新建文件夹
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost" disabled={!canFm || fmPath === PHONE_FM_ROOT} onClick={() => transferDeviceSerial && void fmGoUp(transferDeviceSerial)}>
                    上一级
                  </button>
                  <span className="spacer" />
                  <div className="fm-view-seg" role="group" aria-label="视图切换">
                    <button
                      type="button"
                      className={`fm-view-btn${fmView === "list" ? " active" : ""}`}
                      onClick={() => changeFmView("list")}
                      aria-pressed={fmView === "list"}
                    >
                      列表
                    </button>
                    <button
                      type="button"
                      className={`fm-view-btn${fmView === "grid" ? " active" : ""}`}
                      onClick={() => changeFmView("grid")}
                      aria-pressed={fmView === "grid"}
                    >
                      宫格
                    </button>
                  </div>
                </div>
              </>
            ),
          },
          {
            kind: "note",
            text: [fmError, fmMessage].filter(Boolean).join(" "),
          },
        ];
      }
      case "shot":
        // X10-210：对齐原型 capturePage('screen')——section-head + gallery-grid 网格。
        // screenshot 仅持有本次运行最新一张（无历史列表、无时间戳），不伪造原型的 4 条示例。
        return [
          {
            kind: "custom",
            children: (
              <>
                <div className="section-head">
                  <h2>本机截图</h2>
                  <span className="muted small">{screenshot ? "1 个文件" : "0 个文件"}</span>
                  <div className="actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void revealCapture()} disabled={!screenshot}>打开文件夹</button>
                  </div>
                </div>
                {screenshot ? (
                  <div className="gallery-grid" aria-label="截图文件">
                    <button
                      type="button"
                      className="gallery-item"
                      onClick={() => void revealCapture()}
                      aria-label={`在文件夹中显示 ${screenshot.file_name}`}
                      title={screenshot.path}
                    >
                      <span className="gallery-art one" aria-hidden="true" />
                      <span className="gallery-meta">
                        <span className="truncate">{screenshot.file_name}</span>
                        <span>{formatBytes(screenshot.bytes)}</span>
                      </span>
                    </button>
                  </div>
                ) : (
                  <div className="empty state-empty capture-empty">
                    <span className="empty-icon" aria-hidden="true"><NavIcon d="M4 7h3l1.5-2h7L17 7h3v12H4zM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" /></span>
                    <h3>还没有截图文件</h3>
                    <p>连接并授权手机后，点页头「立即截图」保存第一张；截图保存在本机图片文件夹，不上传云端。</p>
                  </div>
                )}
                {screenshotError && <p className="field-error" role="alert">{screenshotError}</p>}
                {/* 功能扩展（A1-04 撤销）：删除本次最新截图。原型无此入口，收进网格下方扩展行。 */}
                {screenshot && (
                  <div className="capture-ext-row">
                    <button type="button" className="btn btn-danger btn-sm" aria-label="删除这张截图" onClick={() => void undoCapture()} disabled={screenshotBusy}>{screenshotBusy ? "处理中…" : "删除截图"}</button>
                    <span className="spacer" />
                    <span className="small muted">删除只影响本次最新截图，不清理历史文件。</span>
                  </div>
                )}
                <p className="small muted capture-foot-note">缩略图为抽象占位，不是手机画面；本页只列本次运行最新一张，历史截图保存在本机图片文件夹。</p>
              </>
            ),
          },
        ];
      case "record":
        // X10-211：对齐原型 capturePage('record')——录制中 danger notice + section-head + gallery-grid。
        // Recording 仅持本次运行最新一段（无时长/大小字段），不伪造原型写死的时长与 2 条示例。
        return [
          ...(recording?.active ? [{
            kind: "custom" as const,
            children: (
              <div className="notice danger" role="status">
                <i className="dot danger" aria-hidden="true" />
                <b>正在录制</b>
                <span className="mono">{appSettings.recording_dir ?? "本机视频 / MirrorDock"}</span>
                <span className="spacer" />
                <button type="button" className="btn btn-danger btn-sm" onClick={() => void toggleRecording()} disabled={recordingBusy}>{recordingBusy ? "处理中…" : "停止"}</button>
              </div>
            ),
          }] : []),
          {
            kind: "custom" as const,
            children: (
              <>
                <div className="section-head">
                  <h2>录制文件</h2>
                  <span className="muted small">{recording ? "1 个文件" : "0 个文件"}</span>
                  <div className="actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void revealRecording()} disabled={!recording}>打开文件夹</button>
                  </div>
                </div>
                {recording ? (
                  <div className="gallery-grid" aria-label="录像文件">
                    <button
                      type="button"
                      className="gallery-item"
                      onClick={() => void revealRecording()}
                      aria-label={`在文件夹中显示 ${recording.file_name}`}
                      title={recording.path}
                    >
                      <span className="gallery-art one" aria-hidden="true" />
                      <span className="video-mark">MP4</span>
                      <span className="gallery-meta">
                        <span className="truncate">{recording.file_name}</span>
                        <span>{recording.active ? "正在写入…" : "已结束"}</span>
                      </span>
                    </button>
                  </div>
                ) : (
                  <div className="empty state-empty capture-empty">
                    <span className="empty-icon" aria-hidden="true"><NavIcon d="M5 7h14v10H5zM9 10l5 2.5-5 2.5z" /></span>
                    <h3>还没有录像文件</h3>
                    <p>点页头「开始录制」手动开始，再次点「结束录制」完成并校验文件；录像保存在本机视频文件夹。免费版需先激活 Pro。</p>
                  </div>
                )}
                {/* 功能扩展（X10-170 GIF 转换 / A1-04 撤销删除）：原型无此入口，收进网格下方扩展行。 */}
                {recording && (
                  <div className="capture-ext-row">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void convertRecordingToGif()} disabled={gifBusy || recording.active}>{gifBusy ? "转换中…" : "转为 GIF"}</button>
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => void removeRecording()} disabled={recordingBusy || recording.active}>删除录像</button>
                    <span className="spacer" />
                    <span className="small muted">删除只影响本次最新录像，不清理历史文件。</span>
                  </div>
                )}
                <p className="small muted capture-foot-note">缩略图为抽象占位，不是手机画面；本页只列本次运行最新一段，历史录像保存在本机视频文件夹。</p>
              </>
            ),
          },
          ...(gifResult ? [{ kind: "note" as const, text: `已生成 GIF：${gifResult.file_name}（${formatBytes(gifResult.bytes)}）` }] : []),
          ...(recordingError ? [{ kind: "note" as const, text: recordingError, kind_of_alert: "warn" as const }] : []),
        ];
      case "album":
        return [
          {
            kind: "custom",
            children: (
              <WorkspacePanel
                className="gallery-card"
                title="相册媒体库"
                hint={galleryItems === null ? "正在读取真实媒体…" : `${galleryImageCount} 张图片 · ${galleryVideoCount} 段视频 · 缩略图仅在本机缓存`}
                actions={<div className="gallery-head-actions"><button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshGallery()} disabled={galleryBusy || !transferDeviceSerial}>{galleryBusy ? "读取中…" : "刷新"}</button><button type="button" className="btn btn-primary btn-sm" onClick={() => void fetchSelectedGalleryFiles()} disabled={galleryBusy || fetchingGalleryPath !== null || gallerySelected.size === 0 || !transferDeviceSerial}>取回所选{gallerySelected.size > 0 ? `（${gallerySelected.size}）` : ""}</button></div>}
              >
                <div className="gallery-toolbar">
                    <div className="assistant-chip-row" role="group" aria-label="媒体类型">
                      {([["all", "全部"], ["image", "图片"], ["video", "视频"]] as const).map(([kind, label]) => (
                        <button
                          key={kind}
                          type="button"
                          className={`assistant-chip${galleryFilter === kind ? " active" : ""}`}
                          onClick={() => setGalleryFilter(kind)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {/* X10-185 视图切换：宫格 / 列表二选一，去掉上下并列的功能重复 */}
                    <div className="assistant-chip-row" role="group" aria-label="视图模式">
                      {([["grid", "宫格"], ["list", "列表"]] as const).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          className={`assistant-chip${galleryView === mode ? " active" : ""}`}
                          onClick={() => setGalleryView(mode)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <input
                      className="input gallery-search"
                      aria-label="搜索相册文件"
                      placeholder="搜索文件名或目录"
                      value={galleryQuery}
                      onChange={(event) => setGalleryQuery(event.target.value)}
                    />
                </div>
                <div className="gallery-selection-bar">
                  <span>已选 <b>{gallerySelected.size}</b> 项{fetchingGalleryPath ? " · 正在逐文件取回，请勿重复操作" : " · 圆圈只用于选择，点击缩略图仍可预览"}</span>
                  <span className="spacer" />
                  {gallerySelected.size > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setGallerySelected(new Set())}>清除所选</button>}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void fetchAllGalleryFiles()} disabled={galleryBusy || fetchingGalleryPath !== null || !transferDeviceSerial || galleryItems === null || visibleGalleryItems.every((item) => galleryFetched[item.path])}>取回当前筛选</button>
                </div>
                {galleryItems !== null && visibleGalleryItems.length > 0 && galleryView === "grid" && (
                  <div className="gallery-grid-body">
                    <div className="gallery-preview-grid" aria-label="媒体缩略图">
                      {galleryVisible.map((item) => (
                        <div key={item.path} className={`gallery-card-item${gallerySelected.has(item.path) ? " selected" : ""}`}>
                        <button
                          type="button"
                          className={`gallery-select${gallerySelected.has(item.path) ? " checked" : ""}`}
                          aria-label={`${gallerySelected.has(item.path) ? "取消选择" : "选择"} ${item.name}`}
                          aria-pressed={gallerySelected.has(item.path)}
                          onClick={() => toggleGallerySelected(item.path)}
                        >{gallerySelected.has(item.path) ? <Glyph name="check" /> : null}</button>
                        <button
                          type="button"
                          className="gallery-thumb"
                          data-gallery-preview-path={item.path}
                          onClick={() => void openGalleryMedia(item)}
                          title={`${item.name} · ${formatBytes(item.size)}`}
                        >
                          {item.kind === "image" ? (
                            galleryPreviewPaths[item.path]
                              ? <img
                                  src={convertFileSrc(galleryPreviewPaths[item.path])}
                                  alt={item.name}
                                  onError={() => markGalleryPreviewFailed(item.path)}
                                />
                              : <span className="gallery-thumb-photo" aria-hidden="true">
                                  {galleryPreviewLoading[item.path] ? "…"
                                    : galleryPreviewFailed[item.path]
                                      ? <><b>无法预览</b><small>空或已损坏</small></>
                                      : "▣"}
                                </span>
                          ) : (
                            <span className="gallery-thumb-video" aria-hidden="true">▶<small>视频</small></span>
                          )}
                          {item.kind === "video" && <span className="gallery-duration-badge">视频</span>}
                          <span className="gallery-meta"><span className="gallery-meta-dir truncate">{galleryMediaDirectory(item)}</span><time className="gallery-meta-date">{galleryMediaDate(item) ?? "日期未知"}</time><span className="gallery-meta-size">{galleryFetched[item.path] ? "已取回" : formatBytes(item.size)}</span></span>
                        </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {galleryItems === null || visibleGalleryItems.length === 0 ? (
                  <div className="empty state-empty">
                    <span className={`empty-icon${galleryBusy ? " state-spinner" : ""}`} aria-hidden="true">{galleryBusy ? "" : "▧"}</span>
                    <h3>{!transferDeviceSerial ? "连接手机后浏览相册" : galleryItems === null ? (galleryBusy ? "正在读取相册媒体库" : "尚未读取相册媒体库") : "没有符合筛选的媒体"}</h3>
                    <p>{!transferDeviceSerial
                      ? "连接并授权手机后自动读取图片和视频；不会用示例照片填充。"
                      : galleryItems === null
                        ? "连接设备后会自动读取，也可以点“刷新”重新获取真实媒体清单。"
                        : "试试切换图片/视频类型、清除文件名或目录关键词。"}</p>
                    {!transferDeviceSerial ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => openView("connect")}>打开连接与授权</button> : galleryItems !== null && galleryQuery && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setGalleryQuery("")}>清除搜索</button>}
                  </div>
                ) : null}
                {galleryItems !== null && visibleGalleryItems.length > 0 && galleryView === "list" && (
                  <div className="table-wrap" role="region" aria-label="相册媒体库" tabIndex={0}>
                    <table className="table">
                      <thead>
                        <tr><th>选择</th><th>类型</th><th>文件</th><th>来源目录 / 日期</th><th>状态 / 大小</th><th data-col="ops">操作</th></tr>
                      </thead>
                      <tbody>
                        {galleryVisible.map((item) => (
                          <tr key={item.path}>
                            <td><input type="checkbox" aria-label={`选择 ${item.name}`} checked={gallerySelected.has(item.path)} onChange={() => toggleGallerySelected(item.path)} /></td>
                            <td><span className="badge neutral">{item.kind === "image" ? "图片" : "视频"}</span></td>
                            <td className="cell-main" title={item.name}>{item.name}</td>
                            <td title={item.path}>{galleryMediaSubtitle(item)}</td>
                            <td>{galleryFetched[item.path] ? <span className="badge ok">已取回</span> : galleryErrors[item.path] ?? <span className="badge neutral">{formatBytes(item.size)}</span>}</td>
                            <td data-col="ops">
                              <span className="detail-ops">
                                <button type="button" className="btn-ghost" disabled={!transferDeviceSerial} onClick={() => void openGalleryMedia(item)}>{item.kind === "image" ? "查看" : "播放"}</button>
                                {fetchingGalleryPath === item.path ? "正在取回…" : galleryFetched[item.path] ? "完成" : (
                                  <button type="button" className="btn-ghost" disabled={fetchingGalleryPath !== null || !transferDeviceSerial} onClick={() => void fetchGalleryFile(item)}>
                                    {galleryErrors[item.path] ? "重试" : "取回到电脑"}
                                  </button>
                                )}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {galleryLimit < visibleGalleryItems.length && (
                  <div className="load-more-row" ref={galleryLoadMoreRef}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setGalleryLimit((limit) => limit + GALLERY_PAGE)}>
                      加载更多（还有 {visibleGalleryItems.length - galleryLimit} 条）
                    </button>
                  </div>
                )}
                <div className="workspace-panel-footer">
                  <span>{galleryPerf.listMs != null ? `媒体库 ${(galleryPerf.listMs / 1000).toFixed(1)}s${galleryPerf.firstThumbMs != null ? ` · 首图 ${(galleryPerf.firstThumbMs / 1000).toFixed(1)}s` : ""}` : "文件保存到本机「下载 / MirrorDock / 相册」"}</span>
                  <span className="spacer" />
                  <span>视频时长未读取，因此不显示时长标记。</span>
                </div>
              </WorkspacePanel>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-gallery），此处只保留动态状态。
          ...([galleryError, galleryMessage].filter(Boolean).length
            ? [{ kind: "note" as const, text: [galleryError, galleryMessage].filter(Boolean).join(" ") }]
            : []),
        ];
      case "install": {
        // X10-212：对齐原型 installPage——裸 dropzone + section-head + 五列表（安装包/大小/进度/状态/操作）+ 底部 row。
        // dialog 只回路径、无 fs 插件 → APK 大小不可得，大小列统一「—」；install_apk_to_device 无进度回调，
        // 进度条按真实状态映射（pending 0% / installing 不定态滑动 / done·failed 100%），不伪造百分比。
        const apkQuery = viewFilter.trim().toLowerCase();
        const visibleBatchApks = batchApks.filter(
          (item) => !apkQuery
            || item.name.toLowerCase().includes(apkQuery)
            || (item.message ?? "").toLowerCase().includes(apkQuery),
        );
        return [
          {
            kind: "custom",
            children: (
              <>
                <button
                  type="button"
                  className="dropzone install-dropzone"
                  disabled={batchBusy}
                  onClick={() => void pickApksBatch()}
                >
                  <NavIcon d="M12 3v12m-4-4 4 4 4-4M5 20h14" />
                  <b>把 APK 拖到这里，或点击选择</b>
                  <span>支持逐个安装；不会绕过手机系统的安装确认</span>
                </button>
                <div className="section-head">
                  <h2>安装队列</h2>
                  <span className="muted small">{batchApks.length} 个 APK</span>
                </div>
                {batchApks.length === 0 ? (
                  <div className="empty state-empty install-empty">
                    <span className="empty-icon" aria-hidden="true"><NavIcon d="M12 3v12m-4-4 4 4 4-4M5 20h14" /></span>
                    <h3>队列为空</h3>
                    <p>还没有选择安装包；点上方拖放区或页头「选择 APK」一次挑多个，也可以把 APK 直接拖进窗口入队。</p>
                  </div>
                ) : visibleBatchApks.length === 0 ? (
                  <div className="empty hint install-empty">
                    <p>
                      没有匹配「{viewFilter.trim()}」的安装包，
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setViewFilter("")}>清除筛选</button>
                    </p>
                  </div>
                ) : (
                  <div className="table-wrap" role="region" aria-label="安装队列" tabIndex={0}>
                    <table className="table install-table">
                      <thead>
                        <tr>
                          <th scope="col">安装包</th>
                          <th scope="col">大小</th>
                          <th scope="col">进度</th>
                          <th scope="col">状态</th>
                          <th scope="col" data-col="ops">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleBatchApks.map((item) => {
                          const rowIndex = batchApks.indexOf(item);
                          return (
                            <tr key={item.path}>
                              <td className="cell-main">
                                <span className="cell-title">{item.name}</span>
                                {item.message ? <span className="cell-sub">{item.message}</span> : null}
                              </td>
                              <td data-label="大小" className="muted install-size">—</td>
                              <td data-label="进度">
                                <div className={`progress${item.status === "installing" ? " indeterminate" : ""}`}>
                                  <i style={{ width: item.status === "pending" ? "0%" : "100%" }} />
                                </div>
                              </td>
                              <td data-label="状态">
                                {item.status === "installing" ? (
                                  <span className="badge warn">安装中…</span>
                                ) : item.status === "done" ? (
                                  <span className="badge ok">已安装</span>
                                ) : item.status === "failed" ? (
                                  <span className="badge danger">失败</span>
                                ) : (
                                  <span className="badge neutral">待安装</span>
                                )}
                              </td>
                              <td data-col="ops">
                                <div className="ops">
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    disabled={batchBusy}
                                    onClick={() => removeBatchApk(rowIndex)}
                                  >
                                    移除
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="install-foot">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!readyDevice || batchBusy || batchApks.length === 0}
                    onClick={() => readyDevice && void installBatch(readyDevice.serial)}
                  >
                    全部安装
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={!batchBusy}
                    onClick={() => { batchCancelRef.current = true; }}
                  >
                    停止队列
                  </button>
                  {/* 失败项重试：只重跑 status=failed 的条目，成功项不动。 */}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!readyDevice || batchBusy || !batchApks.some((item) => item.status === "failed")}
                    onClick={() => readyDevice && void installBatch(readyDevice.serial, "failed")}
                  >
                    重试失败项
                  </button>
                  {/* 功能扩展：原型无「清空队列」，保留真实能力收进底部行并台账标注。 */}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={batchBusy || batchApks.length === 0}
                    onClick={() => setBatchApks([])}
                  >
                    清空队列
                  </button>
                  <span className="muted small">安装失败会保留原因，并允许从失败项重试。</span>
                </div>
                {apkError ? (
                  <p className="field-error" role="alert">{apkError}</p>
                ) : apkMessage ? (
                  <p className="apply-notice" role="status">{apkMessage}</p>
                ) : null}
              </>
            ),
          },
        ];
      }
      case "apps": {
        const filteredApps = filteredDeviceApps;
        // 首次读取在途：该 serial 还没有缓存键；失败原因按 serial 单独留痕。
        const appsLoadError = appsTargetSerial ? appsErrors[appsTargetSerial] : undefined;
        const appsLoading = Boolean(appsTargetSerial)
          && !Object.prototype.hasOwnProperty.call(deviceApps, appsTargetSerial);
        return [
          {
            kind: "custom",
            children: (
              <section className="card">
                <div className="card-head">
                  <h3 className="card-title">已安装应用</h3>
                  <span className="badge neutral">{filteredApps.length} 项</span>
                  <span className="spacer" />
                  <label className="search-box">
                    <span aria-hidden="true"><Glyph name="search" /></span>
                    <input
                      type="search"
                      value={viewFilter}
                      onChange={(event) => setViewFilter(event.target.value)}
                      placeholder="搜索应用名或包名"
                      aria-label="搜索应用名或包名"
                    />
                  </label>
                  <AppSelect value={appsSort} onChange={(next) => setAppsSort(next as "name" | "package")} ariaLabel="应用排序" options={[{ value: "name", label: "按名称" }, { value: "package", label: "按包名" }]} />
                </div>
                {appsLoadError && filteredApps.length === 0 ? (
                  <div className="empty" role="alert">
                    <p><b>应用清单读取失败</b></p>
                    <p className="hint">{appsLoadError}</p>
                    <div className="action-row">
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshDeviceApps()}>重新读取</button>
                    </div>
                  </div>
                ) : appsLoading ? (
                  <div className="empty hint"><p>正在读取应用清单…</p></div>
                ) : filteredApps.length > 0 ? (
                  <>
                  {appsLoadError && <p className="capability-pending" role="alert">应用清单刷新失败：{appsLoadError}，当前显示上次读取的结果。</p>}
                  <div className="table-wrap" role="region" aria-label="已安装应用" tabIndex={0}>
                    <table className="table apps-table">
                      <thead>
                        <tr><th>应用</th><th>包名</th><th data-col="ops">操作</th></tr>
                      </thead>
                      <tbody>
                        {appsVisible.map((app) => (
                          <tr key={app.package}>
                            <td className="cell-main">
                              <span className="app-row-name">
                                <span className="app-icon" aria-hidden="true">{appInitial(app.name, app.package)}</span>
                                <span className="grow"><span className="cell-title">{app.name || app.package}</span><span className="cell-sub app-package-inline mono">{app.package}</span></span>
                              </span>
                            </td>
                            <td className="mono app-package-cell">{app.package}</td>
                            <td data-col="ops">
                              <span className="detail-ops">
                                {/* X10-134：启动走系统默认入口；卸载先弹显式确认（不可恢复）。 */}
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={!readySerial || appActionBusy !== null}
                                  onClick={() => void launchDeviceApp(app.package)}
                                >
                                  打开
                                </button>
                                {/* X10-167：导出 APK（支持 split 拆分包），成功后定位到本机目录。 */}
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={!readySerial || appActionBusy !== null}
                                  onClick={() => void exportDeviceApp(app.package, app.name)}
                                >
                                  {appActionBusy === app.package ? "导出中…" : "导出 APK"}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  disabled={!readySerial || appActionBusy !== null}
                                  onClick={() => void uninstallDeviceApp(app.package, app.name)}
                                >
                                  卸载
                                </button>
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </>
                ) : (
                  <div className="empty hint"><p>{viewFilter.trim() ? `没有匹配「${viewFilter}」的应用` : "尚未读取应用清单；连接设备后点「刷新清单」。"}</p></div>
                )}
                {appsLimit < filteredApps.length && (
                  <div className="load-more-row" ref={appsLoadMoreRef}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAppsLimit((limit) => limit + APPS_PAGE)}>
                      加载更多（还有 {filteredApps.length - appsLimit} 项）
                    </button>
                  </div>
                )}
                <div className="card-foot">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => openView("install")}>安装 APK</button>
                  <span className="spacer" />
                  <span>仅读取应用名称与包名；不读取应用数据。卸载不可恢复，执行前会再次确认。</span>
                </div>
              </section>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-apps），此处只保留动态操作结果（设备/进度状态保留）。
          // X10-221：去掉 ⚠/✓ 字符前缀，失败改由告警框语义（kind_of_alert）表达，避免缺字 XPC。
          {
            kind: "note",
            text: appActionNotice ? appActionNotice.text : `目标设备：${currentDeviceLabel ?? "未选择设备"} · 进度：${batchBusy ? "正在逐个安装…" : "空闲"}`,
            ...(appActionNotice?.error ? { kind_of_alert: "warn" as const } : {}),
          },
        ];
      }
      case "notify": {
        // X10-213：对齐原型 notifyPage——双空态（未连接 / 已连接无通知）+ section.surface
        // 通知列表（notify-item / notify-app / notify-content）+ 底部 setting-row 保留开关。
        const notifConnected = pairingStatus?.phase === "connected";
        const notificationApps = Array.from(new Map(phoneNotifications.map((item) => [item.pkg || item.app, item.app || item.pkg])).entries());
        const visibleNotifications = phoneNotifications.filter((item) => {
          if (notifyAppFilter !== "all" && (item.pkg || item.app) !== notifyAppFilter) return false;
          if (notifyFilter === "code") return Boolean(verificationCode(`${item.title} ${item.text}`));
          if (notifyFilter === "reply") return Boolean(item.replyable && item.key);
          return true;
        });
        return [
          {
            kind: "custom",
            children: (
              <>
                {phoneNotifications.length > 0 && (
                  <div className="notify-filter-bar">
                    <div className="assistant-chip-row notify-filter" role="group" aria-label="通知类型筛选">
                      {([["all", "全部通知"], ["code", "验证码"], ["reply", "可回复"]] as const).map(([key, label]) => (
                        <button key={key} type="button" className={`assistant-chip${notifyFilter === key ? " active" : ""}`} aria-pressed={notifyFilter === key} onClick={() => setNotifyFilter(key)}>{label}</button>
                      ))}
                    </div>
                    <span className="spacer" />
                    <AppSelect
                      value={notifyAppFilter}
                      onChange={setNotifyAppFilter}
                      ariaLabel="按应用筛选通知"
                      options={[{ value: "all", label: "全部应用" }, ...notificationApps.map(([value, label]) => ({ value: value || "unknown", label: label || value || "未知应用" }))]}
                    />
                    <span className="notify-visible-count">显示 {visibleNotifications.length} / {phoneNotifications.length}</span>
                  </div>
                )}
                {phoneNotifications.length === 0 ? (
                  notifConnected ? (
                    <div className="empty state-empty notify-empty surface">
                      <div className="empty-icon" aria-hidden="true"><NavIcon d="M6 9a6 6 0 1 1 12 0c0 5 2 5 2 6H4c0-1 2-1 2-6zM10 19h4" /></div>
                      <h3>当前没有通知</h3>
                      <p>新通知到达时会显示在这里。是否保留最近记录由下方选项控制。</p>
                    </div>
                  ) : (
                    <div className="empty state-empty notify-empty surface">
                      <div className="empty-icon" aria-hidden="true"><NavIcon d="M6 9a6 6 0 1 1 12 0c0 5 2 5 2 6H4c0-1 2-1 2-6zM10 19h4" /></div>
                      <h3>连接手机并授权通知读取</h3>
                      <p>Android 只允许通过“通知使用权”读取其他应用通知。请在伴侣 App 中打开通知镜像并授权，电脑端不能代替。</p>
                      <button type="button" className="btn btn-primary" onClick={() => openView("connect")}>查看连接帮助</button>
                    </div>
                  )
                ) : visibleNotifications.length === 0 ? (
                  <div className="empty state-empty notify-empty surface">
                    <div className="empty-icon" aria-hidden="true"><NavIcon d="M6 9a6 6 0 1 1 12 0c0 5 2 5 2 6H4c0-1 2-1 2-6zM10 19h4" /></div>
                    <h3>当前筛选没有匹配的通知</h3>
                    <p>{notifyAppFilter !== "all" ? "当前应用与类型组合下没有通知，请清除应用筛选或切换类型。" : notifyFilter === "code" ? "当前通知中没有可安全识别的验证码。" : "当前没有支持快捷回复且带有效 key 的通知。"}</p>
                    <button type="button" className="btn btn-secondary" onClick={() => { setNotifyFilter("all"); setNotifyAppFilter("all"); }}>查看全部通知</button>
                  </div>
                ) : (
                  <section className="surface notify-surface" aria-live="polite">
                    {visibleNotifications.map((item) => {
                      const code = verificationCode(`${item.title} ${item.text}`);
                      return (
                        <article className="notify-item" key={notificationIdentity(item)}>
                          <span className="notify-app" aria-hidden="true">{(item.app || item.pkg || "?").slice(0, 1)}</span>
                          <div className="notify-content">
                            <div className="row">
                              <b>{item.app || item.pkg}</b>
                              <time>{notificationTime(item.posted)}</time>
                            </div>
                            <p><b>{item.title}</b>{item.text ? `：${item.text}` : ""}</p>
                            <div className="row notify-actions">
                              {code && (
                                <button type="button" className="btn btn-sm" onClick={() => void copyNotificationCode(code)}>
                                  复制验证码
                                </button>
                              )}
                              {item.replyable && item.key && (
                                <details className="notify-reply-details">
                                  <summary className="btn btn-sm">快捷回复</summary>
                                  <div className="notify-reply">
                                    <input
                                      value={notifReplyDrafts[item.key] ?? ""}
                                      placeholder={`回复 ${item.app || item.pkg}…`}
                                      aria-label={`回复 ${item.app || item.pkg}`}
                                      maxLength={500}
                                      disabled={notifReplyBusy === item.key}
                                      onChange={e => setNotifReplyDrafts(prev => ({ ...prev, [item.key as string]: e.target.value }))}
                                      onKeyDown={e => {
                                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                          void sendNotificationReply({ ...item, key: item.key as string });
                                        }
                                      }}
                                    />
                                    <button
                                      className="btn btn-sm btn-secondary"
                                      type="button"
                                      disabled={notifReplyBusy === item.key || !(notifReplyDrafts[item.key] ?? "").trim()}
                                      onClick={() => void sendNotificationReply({ ...item, key: item.key as string })}
                                    >
                                      {notifReplyBusy === item.key ? "发送中…" : "发送"}
                                    </button>
                                  </div>
                                </details>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={!readySerial || appActionBusy !== null}
                                onClick={() => void launchDeviceApp(item.pkg)}
                              >
                                {appActionBusy === item.pkg ? "打开中…" : "打开应用"}
                              </button>
                            </div>
                            {notifReplyNotice && notifReplyNotice.key === item.key && (
                              <p className={notifReplyNotice.error ? "capability-pending" : "apply-notice"} role="status">{notifReplyNotice.text}</p>
                            )}
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label="清除这条通知"
                            title="清除并同步到手机"
                            disabled={!item.key}
                            onClick={() => item.key && void clearNotifications(item.key)}
                          >
                            <NavIcon d="M6 6l12 12M18 6 6 18" />
                          </button>
                        </article>
                      );
                    })}
                  </section>
                )}
                {notifyNotice && <p className="hint notify-notice" role="status">{notifyNotice}</p>}
                <div className="setting-row notify-setting-row">
                  <div className="setting-info">
                    <span className="setting-name">本机保留通知记录</span>
                    <span className="setting-desc">最多保留 50 条；关闭后重启应用即清空。预览不持久化任何通知内容。</span>
                  </div>
                  <label className="setting-toggle">
                    <input type="checkbox" aria-label="本机保留通知" checked={notifyKeep} onChange={() => toggleNotifyKeep()} />
                  </label>
                </div>
                <p className="hint notify-capacity-note">按天清理与磁盘容量统计尚未启用；当前仅执行最多 50 条的本机保留策略，不显示估算占用。</p>
              </>
            ),
          },
          // X10-159：静态说明移入帮助中心知识库（kb-notify）。
        ];
      }
      case "pro":
        return [
          {
            kind: "custom",
            children: (
              <div className="pro-page">
                <section className="pro-banner" aria-labelledby="pro-banner-title">
                  <span className="pro-mark">PRO</span>
                  <div className="pro-banner-copy">
                    <h2 id="pro-banner-title">为长会话与录制准备</h2>
                    <p>一次激活，本机离线校验，不需要账号或订阅。</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      const input = document.querySelector<HTMLInputElement>('[data-view="pro"] input[aria-label="许可证密钥"]');
                      input?.focus({ preventScroll: true });
                      input?.scrollIntoView?.({ block: "center", behavior: "smooth" });
                    }}
                  >输入激活码</button>
                </section>
                <div className="pro-workspace">
                  <WorkspacePanel title="版本权益" hint="核心设备能力保持免费；Pro 只扩展实际已提供的录制能力。">
                    <div className="table-wrap" role="region" aria-label="版本权益" tabIndex={0}>
                      <table className="table pro-benefits-table" aria-label="版本权益对照">
                        <thead><tr><th scope="col">能力</th><th scope="col">免费版</th><th scope="col">Pro</th></tr></thead>
                        <tbody>
                          <tr><td>USB / 无线镜像</td><td data-label="免费版">包含</td><td data-label="Pro">包含</td></tr>
                          <tr><td>截图与文件传输</td><td data-label="免费版">包含</td><td data-label="Pro">包含</td></tr>
                          <tr><td>应用管理与通知</td><td data-label="免费版">包含</td><td data-label="Pro">包含</td></tr>
                          <tr><td>MP4 屏幕录制</td><td data-label="免费版">—</td><td data-label="Pro">包含</td></tr>
                          <tr><td>定时计划</td><td data-label="免费版">可创建与管理</td><td data-label="Pro">可创建与管理</td></tr>
                        </tbody>
                      </table>
                    </div>
                  </WorkspacePanel>
                  <section className="card pro-license-card" aria-labelledby="pro-license-title">
                    <div className="section-head"><h2 id="pro-license-title">本机授权状态</h2></div>
                    <div className="pro-license-body">
                      <span className={`badge ${proEdition ? "ok" : "neutral"}`}>{editionLabel(entitlement?.edition)}</span>
                      <p>{proEdition ? `MP4 录制已可用 · ${expiryText(entitlement?.expires_at)}` : "当前可使用核心镜像、截图、文件、应用与通知功能；授权结果只来自本机校验。"}</p>
                      <button className="text-button pro-settings-link" type="button" onClick={() => { setSettingsGroup("license"); openView("settings"); }}>前往版本与授权</button>
                      <form className="pro-activation-form" onSubmit={(event) => { event.preventDefault(); void activateLicense(); }}>
                        <label htmlFor="pro-license-input">输入激活码</label>
                        <input id="pro-license-input" className="input mono" value={licenseInput} onChange={(event) => setLicenseInput(event.target.value)} placeholder="MD1-XXXXXX-XXXXXX-…" aria-label="许可证密钥" autoComplete="off" spellCheck={false} />
                        <div className="pro-activation-actions">
                          <button type="submit" className="btn btn-primary btn-sm" disabled={licenseBusy || !licenseInput.trim()}>{licenseBusy ? "激活中…" : "激活"}</button>
                          <button type="button" className="btn btn-secondary btn-sm" disabled={licenseBusy || !proEdition} onClick={() => void deactivateLicense()}>撤销本机授权</button>
                        </div>
                      </form>
                      {licenseMessage && <p className="hint" role="status">{licenseMessage}</p>}
                      {licenseError && <p className="field-error" role="alert">{licenseError}</p>}
                    </div>
                  </section>
                </div>
              </div>
            ),
          },
        ];
      default:
        return [];
    }
  }

  // ⌘K 命令清单：19 个跳页 + 7 个真实动作（复用既有 invoke 函数，不新增假能力）。
  const cmdkCommands: { id: string; icon: ReactElement; label: string; hint: string; keywords: string; run: () => void }[] = [
    {
      id: "coverage-index",
      icon: <NavIcon d="M4 5h16M4 12h16M4 19h10" />,
      label: "功能覆盖索引",
      hint: "导航",
      keywords: "全部功能 页面 索引 桌面模式 镜像设置",
      run: () => setCoverageOpen(true),
    },
    {
      id: "session-controls",
      icon: assistantViewIcons.mirror,
      label: "会话控制",
      hint: "运行时",
      keywords: "镜像 开始 结束 截图 录制 手机控制 窗口",
      run: () => setSessionDialogOpen(true),
    },
    ...(Object.keys(ASSISTANT_VIEWS) as AssistantViewKey[]).filter((key) => key !== "mirror" && !HIDDEN_ASSISTANT_VIEWS.has(key)).map((key) => ({
      id: `view-${key}`,
      icon: assistantViewIcons[key],
      label: ASSISTANT_VIEWS[key].title,
      hint: "跳转",
      keywords: ASSISTANT_VIEWS[key].subtitle,
      run: () => openView(key),
    })),
    {
      id: "action-refresh",
      icon: assistantViewIcons.multi,
      label: "重新检查设备",
      hint: "动作",
      keywords: "刷新 adb devices 检查",
      run: () => void refreshDevices(),
    },
    {
      id: "action-shot",
      icon: assistantViewIcons.shot,
      label: "立即截图",
      hint: "动作",
      keywords: "截图 screenshot 保存",
      run: () => { if (readyDevice) void captureScreen(readyDevice.serial); else openView("connect"); },
    },
    {
      id: "action-record",
      icon: assistantViewIcons.record,
      label: recording?.active ? "停止录制" : "开始录制",
      hint: "动作",
      keywords: "录制 record 录屏",
      run: () => void toggleRecording(),
    },
    {
      id: "action-reveal",
      icon: assistantViewIcons.files,
      label: "打开截图文件夹",
      hint: "动作",
      keywords: "输出 文件夹 打开 图片",
      run: () => void revealCapture(),
    },
    {
      id: "action-diagnostic",
      icon: assistantViewIcons.info,
      label: "复制诊断摘要",
      hint: "动作",
      keywords: "诊断 复制 摘要 debug",
      run: () => void previewDiagnostics(),
    },
    {
      id: "action-collapse",
      icon: assistantViewIcons.settings,
      label: railCollapsed ? "展开侧栏" : "折叠侧栏",
      hint: "动作",
      keywords: "侧栏 折叠 展开 隐藏",
      run: () => {
        logEvent("info", `cmdk collapse action, current=${railCollapsed ? "collapsed" : "expanded"}`);
        setRailCollapsed((collapsed) => !collapsed);
      },
    },
    {
      id: "action-theme",
      icon: assistantViewIcons.settings,
      label: "切换下一套主题",
      hint: "动作",
      keywords: "主题 外观 换肤",
      run: () => {
        const order = UI_THEMES.map((theme) => theme.key);
        const next = order[(order.indexOf(uiTheme) + 1) % order.length];
        setUiTheme(next);
        writeUiTheme(next);
      },
    },
  ];
  const cmdkQueryLower = cmdkQuery.trim().toLowerCase();
  const cmdkResults = cmdkQueryLower
    ? cmdkCommands.filter((command) => `${command.label} ${command.keywords}`.toLowerCase().includes(cmdkQueryLower))
    : cmdkCommands;

  return (
    <div className={`app-shell ${railCollapsed ? "rail-collapsed" : ""}`} data-theme={uiTheme}>
      {/* X10-127 外观层：顶部一级导航 + 工具栏 + 设备树 + 工作区 + 右侧状态栏。
          只是外壳与视觉；设备选择、页签、镜像按钮仍走原有状态机。 */}
      <header className="titlebar">
        {/* X10-153：标题栏按重构预览 1:1——brand-mark「MD」+ MirrorDock，无副标题；右侧为 pill + 图标按钮。 */}
        <div className="title-brand">
          <span className="brand-mark" aria-hidden="true">M</span>
          <span className="brand-text"><strong>MirrorDock</strong><small>AURORA WORKSPACE</small></span>
        </div>
        <button
          type="button"
          className="cmdk-trigger"
          aria-label="打开命令面板"
          onClick={(event) => { cmdkLastActiveRef.current = event.currentTarget; setCmdkOpen(true); setCmdkQuery(""); setCmdkIndex(0); }}
        >
          <span aria-hidden="true"><Glyph name="search" /></span>
          搜索功能或执行命令
          <kbd aria-hidden="true"><Glyph name="command" />K</kbd>
        </button>
        <div className="title-right">
          <button type="button" className="btn btn-secondary btn-sm title-session-btn" onClick={() => openView("mirror")}>会话控制</button>
          <button type="button" className="icon-btn title-coverage-btn" aria-label="功能覆盖索引" title="功能覆盖索引" onClick={() => setCoverageOpen(true)}><NavIcon d="M4 5h16M4 12h16M4 19h10" /></button>
          <span className="title-device-pill" title={topbarStatus}>
            <span className={`status-dot ${readyDevice ? "ready" : sessionActive ? "ready" : "idle"}`} aria-hidden="true" />
            <span>{currentDeviceLabel ?? topbarStatus}</span>
          </span>
          <div className="theme-menu">
            <button
              type="button"
              className="icon-btn"
              aria-haspopup="menu"
              aria-expanded={themeMenuOpen}
              aria-label="切换外观主题"
              title={`主题 · ${themeMeta(uiTheme).label}`}
              onClick={() => setThemeMenuOpen((open) => !open)}
            >
              <NavIcon d="M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
            </button>
            {themeMenuOpen && (
              <div className="theme-menu-pop" role="menu" aria-label="外观主题">
                {UI_THEMES.map((theme) => (
                  <button
                    key={theme.key}
                    type="button"
                    role="menuitemradio"
                    aria-checked={uiTheme === theme.key}
                    className="theme-menu-item"
                    onClick={() => {
                      setUiTheme(theme.key);
                      writeUiTheme(theme.key);
                      setThemeMenuOpen(false);
                    }}
                  >
                    <span className="theme-dot" aria-hidden="true" style={{ background: THEME_DOT[theme.key] }} />
                    {theme.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button className="icon-btn" type="button" aria-label="打开帮助中心" title="帮助中心" onClick={() => openView("help")}>
            <NavIcon d="M12 17h.01M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
          </button>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar" aria-label="主导航">
          <div className="side-scroll">
            <button
              type="button"
              className={`nav-item aurora-all-tools-toggle${allToolsOpen ? " active" : ""}`}
              aria-expanded={allToolsOpen}
              onClick={() => setAllToolsOpen((open) => !open)}
              title="全部功能"
            >
              <span className="ic" aria-hidden="true"><NavIcon d="M4 6h16M4 12h16M4 18h16" /></span>
              <span className="nav-label">全部功能</span>
              <span className="nav-chevron" aria-hidden="true">{allToolsOpen ? "−" : "+"}</span>
            </button>
            {allToolsOpen && (
              <div className="aurora-all-tools">
                {ASSISTANT_GROUPS.map((group) => (
                  <nav className="nav-group" aria-label={group.name} key={group.name}>
                    <div className="nav-group-title">{group.name}</div>
                    {group.ids.filter((id) => id !== "mirror" && !HIDDEN_ASSISTANT_VIEWS.has(id)).map((id) => (
                      <button
                        key={id}
                        type="button"
                        className={view === id ? "nav-item active" : "nav-item"}
                        aria-current={view === id ? "page" : undefined}
                        onClick={() => openView(id)}
                        title={ASSISTANT_VIEWS[id].title}
                      >
                        <span className="ic" aria-hidden="true">{assistantViewIcons[id]}</span>
                        <span className="nav-label">{ASSISTANT_VIEWS[id].title}</span>
                        {id === "notify" && phoneNotifications.length > 0 && (
                          <span className="nav-count" aria-label={`${phoneNotifications.length} 条通知`}>
                            {phoneNotifications.length > 99 ? "99+" : phoneNotifications.length}
                          </span>
                        )}
                      </button>
                    ))}
                  </nav>
                ))}
              </div>
            )}
            {!allToolsOpen && AURORA_NAV_GROUPS.map((group) => (
              <nav className="nav-group aurora-primary-group" aria-label={group.name} key={group.name}>
                <div className="nav-group-title">{group.name}</div>
                {group.ids.map((id) => {
                  const active = auroraPrimaryView(view) === id;
                  const label = AURORA_NAV_LABELS[id] ?? ASSISTANT_VIEWS[id].title;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={`nav-item${active ? " active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => openView(id)}
                      title={label}
                      aria-label={id === "present" ? `${label}，${AURORA_TOOL_VIEWS.length} 个工具` : undefined}
                    >
                      <span className="ic" aria-hidden="true">{assistantViewIcons[id]}</span>
                      <span className="nav-label">{label}</span>
                      {id === "present" && (
                        <span className="nav-count" aria-hidden="true">{AURORA_TOOL_VIEWS.length}</span>
                      )}
                      {id === "notify" && phoneNotifications.length > 0 && (
                        <span className="nav-count" aria-label={`${phoneNotifications.length} 条通知`}>
                          {phoneNotifications.length > 99 ? "99+" : phoneNotifications.length}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            ))}
            {!allToolsOpen && (
              <nav className="nav-group aurora-index-group" aria-label="功能索引">
                <button type="button" className="nav-item" onClick={() => setCoverageOpen(true)} title="全功能索引">
                  <span className="ic" aria-hidden="true"><NavIcon d="M4 5h16M4 12h16M4 19h10" /></span>
                  <span className="nav-label">全功能索引</span>
                </button>
              </nav>
            )}
          </div>
          <div className="side-foot">
            {window.location.pathname.endsWith("legacy.html") && (
              <button
                className="icon-btn"
                type="button"
                aria-label="返回 Aurora 工作区"
                title="返回 Aurora 工作区"
                onClick={() => { window.location.href = `/aurora.html#${AURORA_TOOL_VIEWS.includes(view) ? "tools" : view}`; }}
              >
                <NavIcon d="M4 5h16v14H4zM9 5v14M13 9l3 3-3 3" />
              </button>
            )}
            <button
              className="icon-btn"
              type="button"
              aria-label={railCollapsed ? "展开侧栏" : "折叠侧栏"}
              aria-expanded={!railCollapsed}
              title={`${railCollapsed ? "展开侧栏" : "折叠侧栏"} Cmd+B`}
              onClick={() => {
                logEvent("info", `sidebar collapse button clicked, current=${railCollapsed ? "collapsed" : "expanded"}`);
                setRailCollapsed((collapsed) => !collapsed);
              }}
            >
              <NavIcon d="M4 5h16v14H4zM9.5 5v14" />
            </button>
            <span className="hint-line">本地版 · 无需账号</span>
            <span className="spacer" />
          </div>
        </aside>

        <div className="main-area" ref={mainScrollRef}>

        {/* 拖拽安装反馈浮层：右下角，任何页签都能看到结果。 */}
        {dropInstallNotice && (
          <div className={`drop-toast ${dropInstallNotice.kind === "error" ? "drop-toast-error" : ""}`} role="status">
            <span>{dropInstallNotice.text}</span>
            <button className="text-button" type="button" onClick={() => setDropInstallNotice(null)}>知道了</button>
          </div>
        )}
        {/* 拖入文件时的全屏提示：APK 装到手机，其他文件进发送区。 */}
        {apkDragOver && (
          <div className="drop-overlay" aria-hidden="true">
            <div className="drop-overlay-card">
              <strong>松开鼠标，传文件到手机</strong>
              <p>{dragTargetRef.current ? `目标：${dragTargetRef.current.label}（APK 安装，其他文件进入发送区）` : "请先连接一台手机"}</p>
            </div>
          </div>
        )}

        <div className="assistant-work-head">
          <div className="page-heading-copy">
            <h1>{view === "home" ? "设备中心" : ["files", "fileman", "album"].includes(view) ? "文件中心" : ["apps", "install"].includes(view) ? "应用与安装" : ["shot", "record", "present", "keymap", "schedule", "replay", "multi"].includes(view) ? "工具箱" : ASSISTANT_VIEWS[view].title}</h1>
            <p>{view === "home" ? "连接设备、查看状态，并从常用操作开始。" : ["fileman", "album", "files"].includes(view) ? "双向传输、浏览手机存储与取回相册媒体。" : view === "install" || view === "apps" ? "安装 APK、管理已安装应用与查看安装结果。" : ["shot", "record", "present", "keymap", "schedule", "replay", "multi"].includes(view) ? "截图录制、投屏演示、输入自动化与多设备协作。" : ASSISTANT_VIEWS[view].subtitle}</p>
          </div>
          <div className="assistant-work-spacer" />
          {FILTERABLE_VIEWS.has(view) && (
            <label className="assistant-work-search">
              <span aria-hidden="true"><Glyph name="search" /></span>
              <input
                type="search"
                aria-label="筛选本页内容"
                placeholder="筛选本页内容"
                value={viewFilter}
                onChange={(event) => setViewFilter(event.target.value)}
              />
            </label>
          )}
          {(() => {
            const action = viewActionConfig();
            if (!action) return null;
            // 原型两页页头顺序相反：replay 是「次级→主按钮」，fileman 是「主按钮→次级」。
            // 默认保持次级在前（兼容 replay）；fileman 显式 secondaryFirst:false。
            const secondaryBtn = action.secondary ? (
              <button
                className={action.secondary.size === "md" ? "btn" : "btn btn-sm"}
                type="button"
                aria-label={`页面操作：${action.secondary.label}`}
                onClick={action.secondary.onClick}
              >
                {action.secondary.icon ? <NavIcon d={action.secondary.icon} /> : null}
                {action.secondary.label}
              </button>
            ) : null;
            const primaryBtn = (
              <button className={action.className} type="button" aria-label={`页面操作：${action.label}`} disabled={action.disabled} onClick={action.onClick}>{action.label}</button>
            );
            return action.secondaryFirst === false ? (<>{primaryBtn}{secondaryBtn}</>) : (<>{secondaryBtn}{primaryBtn}</>);
          })()}
        </div>

        {view === "home" || view === "connect" || view === "info" ? (
          <WorkspaceTabBar
            label="设备工作区"
            active={view}
            onSelect={(id) => openView(id as AssistantViewKey)}
            items={[
              { id: "home", label: "我的设备" },
              { id: "connect", label: "连接与授权" },
              { id: "info", label: "设备详情 · 存储" },
            ]}
          />
        ) : ["files", "fileman", "album"].includes(view) ? (
          <WorkspaceTabBar
            label="文件工作区"
            active={fileTab === "activity" ? "activity" : view}
            onSelect={(id) => {
              if (id === "activity") { setFileTab("activity"); return; }
              if (id === "fileman") { setFileTab("files"); openView("fileman"); return; }
              setFileTab(id as "files" | "album");
              openView(id as "files" | "album");
            }}
            items={[
              { id: "files", label: "发送区与取回" },
              { id: "fileman", label: "手机存储" },
              { id: "album", label: "相册" },
              { id: "activity", label: "本次操作", count: recentTasks.length },
            ]}
          />
        ) : view === "apps" || view === "install" ? (
          <WorkspaceTabBar
            label="应用工作区"
            active={view}
            onSelect={(id) => openView(id as AssistantViewKey)}
            items={[
              { id: "apps", label: "已安装应用", count: filteredDeviceApps.length },
              { id: "install", label: "APK 安装队列", count: batchApks.length },
            ]}
          />
        ) : ["shot", "record", "present", "keymap", "schedule", "replay", "multi"].includes(view) ? (
          <>
            <WorkspaceTabBar
              label="工具工作区"
              active={["shot", "record"].includes(view) ? "capture" : ["keymap", "schedule", "replay"].includes(view) ? "automation" : view}
              onSelect={(id) => {
                if (id === "capture") openView(view === "record" ? "record" : "shot");
                else if (id === "automation") openView(view === "schedule" || view === "replay" ? view : "schedule");
                else openView(id as AssistantViewKey);
              }}
              items={[
                { id: "capture", label: "截图与录制" },
                { id: "present", label: "演示模式" },
                { id: "automation", label: "进阶自动化 · 观察" },
                { id: "multi", label: "多设备" },
              ]}
            />
            {["shot", "record"].includes(view) && (
              <WorkspaceTabBar
                label="截图录制类型"
                active={view}
                onSelect={(id) => openView(id as AssistantViewKey)}
                items={[{ id: "shot", label: "截图" }, { id: "record", label: "录像" }]}
              />
            )}
            {["keymap", "schedule", "replay"].includes(view) && (
              <WorkspaceTabBar
                label="自动化工具"
                active={view}
                onSelect={(id) => openView(id as AssistantViewKey)}
                items={[{ id: "schedule", label: "定时录制" }, { id: "replay", label: "操作回放" }]}
              />
            )}
          </>
        ) : null}

        <div className="content">
          {["shot", "record"].includes(view) && (
            <div className="capture-overview">
              <section className="capture-action-card">
                <span className="capture-action-icon"><NavIcon d="M4 7h3l1.5-2h7L17 7h3v12H4zM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" /></span>
                <h2>截图</h2>
                <p>通过 ADB 保存真实 PNG。这里只显示本次运行最新一张，历史文件请打开本机图片目录。</p>
                <div className="action-row">
                  <button type="button" className="btn btn-primary" onClick={() => { if (readyDevice) void captureScreen(readyDevice.serial); else openView("connect"); }} disabled={screenshotBusy}>{screenshotBusy ? "截图中…" : "立即截图"}</button>
                  <button type="button" className="btn btn-secondary" onClick={() => void revealCapture()} disabled={!screenshot}>打开文件夹</button>
                </div>
              </section>
              <section className="capture-action-card">
                <span className="capture-action-icon"><NavIcon d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" /></span>
                <h2>MP4 录制</h2>
                <p>独立 scrcpy 录制进程，只显示本次运行最新一段；不虚构时长、大小或历史缩略图。</p>
                <div className="action-row">
                  <button type="button" className={`btn ${recording?.active ? "btn-danger" : "btn-primary"}`} onClick={() => void toggleRecording()} disabled={recordingBusy}>{recordingBusy ? "处理中…" : recording?.active ? "结束录制" : "开始录制"}</button>
                  <button type="button" className="btn btn-secondary" onClick={() => void revealRecording()} disabled={!recording}>打开文件夹</button>
                </div>
              </section>
            </div>
          )}
          {fileTab === "activity" && ["files", "fileman", "album"].includes(view) ? (
            <section className="card aurora-activity-page" aria-label="本次文件与设备操作">
              <div className="section-head">
                <div><h2>本次操作</h2><p className="muted small">仅保留本次运行最近 8 条，不持久化；统一传输历史尚未上线。</p></div>
                <span className="spacer" />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => openView("files")}>返回传输</button>
              </div>
              {recentTasks.length === 0 ? <div className="empty state-empty"><h3>本次还没有操作记录</h3><p>完成截图、录制、安装或传输后，结果会显示在这里。</p></div> : (
                <div className="activity-list">{recentTasks.map((task) => (
                  <div className="activity" key={task.id}><span className={`activity-mark ${task.status === "active" ? "active" : task.status === "failed" ? "failed" : ""}`} aria-hidden="true" /><div><p>{task.title}</p><time>{task.time} · {task.status === "done" ? "已完成" : task.status === "failed" ? "失败" : "进行中"}</time></div></div>
                ))}</div>
              )}
            </section>
          ) : isLegacyView ? (
          <>
          {/* -- 连接（主页） ------------------------------------------------ */}
          {/* X10-221：四个连接页面板改为按当前 tab 条件挂载（原实现常驻 + panel-hidden），
              削减稳态 DOM 与隐藏面板的字体/layout 开销；输入均受控、<details> 均受控，切走不丢状态。 */}
          {tab === "home" && (
          <section className="tab-panel" aria-label="连接">
            {/* X10-150：按预览模板重构设备中心。有就绪设备时显示主设备 Hero 卡
                （身份/系统/连接/电量/镜像会话，全部真实数据），无设备时保留原引导页。 */}
            {readyDevice ? (() => {
              const primary = readyDevice;
              const primaryLabel = displayLabels[primary.serial] ?? primary.label;
              const ownSession = sessionFor(primary.serial);
              const primaryOwned = ownSession?.phase === "connecting" || ownSession?.phase === "streaming";
              const primaryFavorite = favoriteDevices.includes(primary.serial);
              const primaryUsbAlt = primary.state === "ready" && !primaryOwned ? suggestedUsbSerial(primary) : null;
              const heroPower = powerSerial && powerSerial === readySerial ? powerStorage : null;
              const heroBattery = heroPower && heroPower.battery_level !== null
                ? `${heroPower.battery_level}%${heroPower.charging ? " · 充电中" : ""}`
                : null;
              const heroAndroid = capabilities?.android_release ? `Android ${capabilities.android_release}` : "Android 版本待读取";
              const heroModel = primary.label || "Android 设备";
              const heroSub = `${heroModel} · ${heroAndroid}`;
              const heroChannel = connectionLabel(primary);
              const prefBadge = preferredChannelLabel(primary);
              const storageUsed = heroPower?.storage_total && heroPower.storage_free
                ? `${heroPower.storage_total} 总容量 · ${heroPower.storage_free} 可用`
                : "存储容量待读取";
              const heroFps = primaryOwned
                ? ownSession?.first_frame === "reached" ? "画面已出帧" : "等待首帧"
                : options.max_fps ? `最高 ${options.max_fps} FPS` : "帧率跟随设备";
              return (
                <>
                <section className="device-stage" aria-label="主设备概览">
                  <div className="stage-copy">
                    <div className="stage-eyebrow"><span className="dot ok" aria-hidden="true" />{primaryOwned ? "MIRROR SESSION ACTIVE" : "DEVICE READY"}<span>/</span>{heroChannel?.toUpperCase() ?? "ADB"}</div>
                    <div className="stage-device-name">
                      {primaryLabel}
                      <button
                        className="stage-favorite fav-toggle"
                        type="button"
                        aria-label={primaryFavorite ? `取消收藏 ${primaryLabel}` : `收藏 ${primaryLabel}`}
                        title={primaryFavorite ? "取消收藏" : "收藏（最近列表置顶）"}
                        onClick={() => toggleFavoriteDevice(primary.serial)}
                      >
                        {primaryFavorite ? <Glyph name="star" /> : <Glyph name="star-outline" />}
                      </button>
                    </div>
                    <div className="stage-sub">{heroSub}{prefBadge ? ` · ${prefBadge}` : ""}</div>
                    <div className="stage-status">
                      <span className="badge ok"><span className="dot ok" aria-hidden="true" />{primaryOwned ? "镜像中" : "已授权"}</span>
                      <span className="badge neutral">{heroChannel ?? "ADB 直连"}</span>
                      <span className="badge neutral">无云中继</span>
                    </div>
                    <div className="stage-metrics">
                      <div className="stage-metric"><b>{heroBattery ? heroBattery.split(" · ")[0] : "—"}</b><span>{heroBattery?.includes("充电中") ? "电量 · 充电中" : "电量 · 待读取"}</span></div>
                      <div className="stage-metric"><b>{heroPower?.storage_free ?? "—"}</b><span title={storageUsed}>{heroPower?.storage_total ? `可用 / ${heroPower.storage_total}` : "存储容量待读取"}</span></div>
                      <div className="stage-metric"><b>{primaryOwned ? (activeSessionCount > 1 ? `${activeSessionCount} 台` : "LIVE") : (options.max_fps ?? "AUTO")}</b><span>{heroFps}</span></div>
                    </div>
                    <div className="stage-actions">
                      <span className="device-card-actions">{deviceActions(primary, primaryOwned, primaryFavorite, primaryUsbAlt, false)}</span>
                      <button className="btn btn-secondary btn-sm" type="button" onClick={() => openView("files")}>传输文件</button>
                    </div>
                  </div>
                  <div className="phone-wrap" aria-hidden="true">
                    <div className="phone-glow" />
                    <div className="phone">
                      <div className="phone-screen">
                        <div className="phone-island" />
                        <div className="phone-clock"><b>{heroBattery?.split("%")[0] ? `${heroBattery.split("%")[0]}%` : "ADB"}</b><span>DEVICE CONNECTED</span></div>
                      </div>
                      <div className="phone-nav" />
                    </div>
                  </div>
                  <div className="stage-footer"><span>{primaryOwned ? "SESSION · ACTIVE" : "SESSION · READY"}</span><span>LOCAL / END-TO-END</span><span>SCRCPY 4.1</span></div>
                </section>
                {(check?.devices.length ?? 0) > 1 && (
                  <div className="device-switcher" aria-label="切换当前设备">
                    {check?.devices.map((device) => {
                      const label = displayLabels[device.serial] ?? device.label;
                      return (
                        <button key={device.serial} type="button" className={`device-chip-card ${device.serial === primary.serial ? "active" : ""}`} aria-pressed={device.serial === primary.serial} onClick={() => { setSelectedSerial(device.serial); try { localStorage.setItem("mirrordock.lastDeviceSerial", device.serial); } catch { /* 本次会话仍可切换 */ } }}>
                          <NavIcon d="M8 3.5h8a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1ZM10.5 17h3" />
                          <span><b>{label}</b><small>{connectionLabel(device) ?? device.serial} · {stateCopy[device.state].label}</small></span>
                          <span className={`dot ${device.state === "ready" ? "ok" : device.state === "unauthorized" ? "warn" : ""}`} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                )}
                </>
              );
            })() : null}

            {!readyDevice && !isChecking && (check?.devices.length ?? 0) === 0 && !check?.diagnostic && (
              <section className="home-empty-stage surface" aria-label="连接手机引导">
                <div className="empty-icon"><NavIcon d="M8 3.5h8a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1ZM10.5 17h3" /></div>
                <h2>连接你的 Android 手机</h2>
                <p>连接后，这里会显示真实设备状态、电量、存储和镜像入口。USB 与同一局域网无线调试均可使用。</p>
                <div className="home-empty-actions">
                  <button className="btn btn-primary" type="button" onClick={() => void refreshDevices()} disabled={isChecking}>重新检查</button>
                  <button className="btn btn-secondary" type="button" onClick={() => openView("connect")}>查看连接步骤</button>
                </div>
              </section>
            )}

            <section className={`connection-card ${readyDevice && !sessionActive ? "home-guide-ready" : "home-connection-details"}`} aria-live="polite">
              {/* X10-145：组件语言对齐预览——卡头用 card-head + badge，正文用 card-body，
                  状态提示用 alert。文案、状态分支与事件保持原样。 */}
              {/* X10-155：按预览 1:1 复刻——连接卡头不再因就绪设备而隐藏（预览 demo 在
                  Hero 卡下方仍显示「第一步：连接手机 / 手机已准备就绪」+ 重新检查）。
                  状态提示与设备卡列表（其余设备）保持原样。 */}
              <div className="card-head connection-heading">
                <div className="head-row">
                  <span className="badge neutral">
                    {sessionActive
                      ? activeSessionCount > 1
                        ? `镜像运行中：${activeSessionCount} 台设备`
                        : sessionDeviceLabel
                          ? `镜像运行中：${sessionDeviceLabel}`
                          : "镜像运行中"
                      : "第一步：连接手机"}
                  </span>
                  <span className="head-title">
                    {isChecking
                      ? "正在检查 USB 连接…"
                      : sessionActive
                        ? activeSessionCount > 1
                          ? "多台设备同时镜像中"
                          : "镜像进行中"
                        : readyDevice
                          ? "手机已准备就绪"
                          : "等待连接手机"}
                  </span>
                </div>
                <span className="spacer" aria-hidden="true" />
                <button className="btn btn-secondary btn-sm" type="button" onClick={() => void refreshDevices()} disabled={isChecking}>
                  {isChecking ? "检查中…" : "重新检查"}
                </button>
              </div>

              {/* 状态/错误提示集中在一处，纵向紧凑排列；容器为空时不占位。 */}
              <div className="status-stack">
                {check?.diagnostic && <p className="diagnostic">{check.diagnostic}</p>}
                {launchError && <p className="diagnostic">{launchError}</p>}
                {sessionError && <p className="diagnostic" role="alert">{sessionError}</p>}
                {statusMessage && <p className="diagnostic" role={statusRole}>{statusMessage}</p>}
                {revokeNotice && (
                  <div className={`notice-dismissable ${revokeNotice.error ? "notice-error" : ""}`} role={revokeNotice.error ? "alert" : "status"}>
                    <p className="diagnostic">{revokeNotice.text}</p>
                    <button
                      className="notice-close"
                      type="button"
                      aria-label="关闭这条通知"
                      title="关闭"
                      onClick={() => setRevokeNotice(null)}
                    >
                      ×
                    </button>
                  </div>
                )}
                {hostImNotice && (
                  <div className="notice-dismissable" role="status">
                    <p className="diagnostic">{hostImNotice}</p>
                    <button
                      className="notice-close"
                      type="button"
                      aria-label="关闭这条通知"
                      title="关闭"
                      onClick={() => setHostImNotice(null)}
                    >
                      ×
                    </button>
                  </div>
                )}
                {lockError && <p className="diagnostic" role="alert">{lockError}</p>}
                {reconnectNotice && (
                  <p className="diagnostic" role="status">
                    {reconnectNotice}
                    <button type="button" className="dismiss-button" aria-label="关闭这条通知" title="关闭" onClick={() => setReconnectNotice(null)}>×</button>
                  </p>
                )}
                {companionCrash && (
                  <div className="diagnostic" role="status">
                    <p>伴侣 App 报来一份崩溃记录（经本机连接点对点送达，未上传云端）：</p>
                    {companionCrashExpanded && (
                      <pre style={{ maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 12 }}>{companionCrash}</pre>
                    )}
                    <span>
                      <button type="button" className="text-button" onClick={() => setCompanionCrashExpanded((v) => !v)}>
                        {companionCrashExpanded ? "收起详情" : "查看详情"}
                      </button>
                      <button type="button" className="dismiss-button" aria-label="关闭崩溃记录" title="知道了" onClick={() => { setCompanionCrash(null); setCompanionCrashExpanded(false); }}>×</button>
                    </span>
                  </div>
                )}
                {sessionActive && pinPadActive && (
                  <p className="diagnostic" role="status"><Glyph name="lock" /> 此画面受系统安全保护，无法镜像。请在手机上直接输入密码解锁，解锁后画面自动恢复。</p>
                )}
                {sessionActive && activeSessionList.some((item) => lockReports[item.serial]?.screen === "asleep") && (
                  <p className="diagnostic" role="status">有手机的屏幕已关闭：在镜像窗口上点右键即可直接点亮屏幕（scrcpy 内置手势），无需回到本窗口。</p>
                )}
                {settingsNotice && <p className="diagnostic">{settingsNotice}</p>}
              </div>

              {/* 设备卡片列表：一台设备一张卡，状态即操作——每个动作全页只出现一次。
                  镜像中 →「结束镜像」；就绪 →「开始镜像」；待授权/离线 → 文字说明。
                  任何状态都有「取消授权」按钮（X10-33）；取消成功后该设备立即从列表移除，
                  重新就绪（用户重新授权）时自动恢复显示。
                  会话仍在但设备已从列表消失（如无线瞬断）时，补一张兜底卡保留结束入口。
                  X10-150：主设备已由 Hero 卡承载（动作共用 deviceActions），列表只显示其余设备。 */}
              {!isChecking && check?.devices && check.devices.length > 0 && (
                <div className="device-cards" aria-label="已连接的设备">
                  {check.devices
                    .filter((device) => !(readyDevice && device.serial === readyDevice.serial))
                    .filter((device) => device.state === "ready" || !hiddenRevokedSerials.includes(device.serial))
                    .map((device) => {
                    const badge = connectionLabel(device);
                    const lockStamp = device.state === "ready" ? lockReports[device.serial] : undefined;
                    const own = sessionFor(device.serial);
                    const owned = own?.phase === "connecting" || own?.phase === "streaming";
                    const favorite = favoriteDevices.includes(device.serial);
                    // X10-111（C+B）：首选通道徽标 + 「可改用有线」提示（仅未在镜像时给切换入口）。
                    const prefBadge = device.state === "ready" ? preferredChannelLabel(device) : null;
                    const usbAlt = device.state === "ready" && !owned ? suggestedUsbSerial(device) : null;
                    return (
                      <div className={`device-card ${owned ? "device-card-active" : ""}`} key={device.serial}>
                        <span className={`status-dot ${owned ? "ready" : device.state}`} aria-hidden="true" />
                        <div>
                          <strong>
                            {favorite && <span className="fav-star" aria-hidden="true"><Glyph name="star" /></span>}
                            {displayLabels[device.serial] ?? device.label}
                            {badge && <span className="conn-badge inline">{badge}</span>}
                            {prefBadge && (
                              <span
                                className={`conn-badge inline pref-badge ${looksLikeWirelessEndpoint(device.serial) ? "wireless" : "usb"}`}
                                title="本次点「开始镜像」实际会走的通道（USB 更稳）"
                              >
                                {prefBadge}
                              </span>
                            )}
                            {lockStamp && <span className="conn-badge inline lock-badge">{lockTag(lockStamp)}</span>}
                            {/* X10-88：自定义备注编辑（铅笔按钮）。备注以 physical_serial 为键。 */}
                            <button
                              type="button"
                              className="nickname-edit-btn"
                              aria-label={`备注 ${displayLabels[device.serial] ?? device.label}`}
                              title="自定义备注名（区分同型号设备）"
                              onClick={() => {
                                const key = device.physical_serial ?? device.serial;
                                setNicknameEditing(key);
                                setNicknameDraft(deviceNicknames[key] ?? "");
                              }}
                            >
                              <Glyph name="edit" />
                            </button>
                          </strong>
                          {nicknameEditing === (device.physical_serial ?? device.serial) && (
                            <div className="nickname-editor">
                              <input
                                type="text"
                                value={nicknameDraft}
                                placeholder={device.label}
                                aria-label="设备备注名"
                                onChange={(e) => setNicknameDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                    const key = device.physical_serial ?? device.serial;
                                    setDeviceNicknames(writeDeviceNickname(key, nicknameDraft));
                                    setNicknameEditing(null);
                                  } else if (e.key === "Escape") {
                                    setNicknameEditing(null);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="text-button"
                                onClick={() => {
                                  const key = device.physical_serial ?? device.serial;
                                  setDeviceNicknames(writeDeviceNickname(key, nicknameDraft));
                                  setNicknameEditing(null);
                                }}
                              >
                                保存
                              </button>
                              {deviceNicknames[device.physical_serial ?? device.serial] && (
                                <button
                                  type="button"
                                  className="text-button danger"
                                  onClick={() => {
                                    const key = device.physical_serial ?? device.serial;
                                    setDeviceNicknames(writeDeviceNickname(key, ""));
                                    setNicknameEditing(null);
                                  }}
                                >
                                  清除
                                </button>
                              )}
                            </div>
                          )}
                          <p>
                            {owned
                              ? own.phase === "connecting"
                                ? "画面正在启动…若几秒后未出现，请看手机屏幕是否亮起并确认授权。"
                                : "镜像进行中。直接关闭电脑上的镜像窗口也可以结束。"
                              : stateCopy[device.state].detail}
                          </p>
                        </div>
                        <span className="device-card-actions">
                          {deviceActions(device, owned, favorite, usbAlt)}
                        </span>
                      </div>
                    );
                  })}
                  {activeSessionList
                    .filter((item) => !check.devices.some((device) => device.serial === item.serial))
                    .map((item) => (
                      <div className="device-card device-card-active" key={item.serial}>
                        <span className="status-dot ready" aria-hidden="true" />
                        <div>
                          <strong>{displayLabels[item.serial] ?? item.serial}</strong>
                          <p>镜像会话仍在进行，设备暂时未出现在连接列表。</p>
                        </div>
                        <span className="device-card-actions">
                          <button className="btn btn-danger btn-sm" type="button" disabled={isStopping} onClick={() => void stopMirroring(item.serial)}>
                            {stoppingSerial === item.serial ? "正在结束…" : "结束镜像"}
                          </button>
                        </span>
                      </div>
                    ))}
                </div>
              )}

              {/* X10-154：对齐预览——「在电脑上安心使用手机」由卡片外大标题改为卡片内
                  引导（statusStack 后、三步前），与预览 card-body 内 <b>+hint 结构一致。 */}
              {!isChecking && !readyDevice && (
                <div className="conn-empty-lead">
                  <b>在电脑上安心使用手机</b>
                  <p className="hint">用数据线或同一 Wi-Fi 连接手机，画面只出现在这台电脑上。</p>
                </div>
              )}

              {(!isChecking && !readyDevice) && (
                <ol className="setup-steps steps">
                  <li className="step-line"><div><strong>使用可传输数据的数据线连接手机</strong><p className="hint">如果手机弹出 USB 用途选择，请选择“文件传输”。</p></div></li>
                  <li className="step-line"><div><strong>在手机上开启“USB 调试”</strong><p className="hint">这是 Android 提供的安全授权，用于将画面显示到这台电脑。</p></div></li>
                  <li className="step-line"><div><strong>解锁手机并允许这台电脑</strong><p className="hint">在“允许 USB 调试吗？”中选择允许。你可以随时在手机设置中撤销。</p></div></li>
                </ol>
              )}

              {/* X10-157：品牌引导移出连接卡（独立卡片 brand-guide-card 见 connection-card 闭合后）。 */}

              {/* X10-85：首页不再展示「最近使用过的设备」列表（用户拍板）。最近设备
                  数据仍在后端记录（供无线重连等内部逻辑），仅移除 UI 展示。 */}
              {recentMessage && (
                <div className="recent-devices" aria-label="设备记录操作反馈">
                  <p className="recent-note" role="status">{recentMessage}</p>
                </div>
              )}

              {/* X10-150：按预览模板补齐设备中心下半区——常用工具六宫格（全部是真实
                  视图入口）、最近任务（仅本会话真实操作，不持久化）、安全边界说明。 */}
            </section>

            <section className="home-session-strip" aria-label="镜像会话状态">
              <span className={`home-session-icon${sessionActive ? " live" : ""}`} aria-hidden="true"><NavIcon d="M8 5l11 7-11 7z" /></span>
              <div className="home-session-copy">
                <strong>{sessionActive ? "镜像会话进行中" : "当前没有进行中的镜像"}</strong>
                <small>{sessionActive ? "可继续控制当前设备、截图录制或排列窗口。" : "开始后可控制手机、截图录制；画质与虚拟屏参数统一在设置中管理。"}</small>
              </div>
              <div className="home-session-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openView("mirror")}>会话控制</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSettingsGroup("mirror"); openView("settings"); }}>镜像设置</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => openView("multi")}>多设备</button>
              </div>
            </section>

            {/* X10-159：常用工具/最近任务移出连接卡成为独立模块（用户：这几块应是单独模块且有边距）；
                安全边界说明移入帮助中心知识库，不再散落在页面底部。 */}
            <div className="aurora-home-workgrid">
              <section className="aurora-quick-section" aria-labelledby="quick-tools-title">
                <div className="section-head">
                  <h2 id="quick-tools-title">常用操作</h2>
                  <span className="muted small">无需先进入多个页面</span>
                  <span className="spacer" />
                  <button className="text-button" type="button" onClick={() => setCoverageOpen(true)}>全部工具 →</button>
                </div>
                <div className="quick-grid">
                  {HOME_TOOLS.map((tool) => (
                    <button
                      key={tool.view}
                      type="button"
                      className="quick-tile"
                      onClick={() => {
                        if (tool.view === "clipboard") { openView("files"); requestAnimationFrame(() => document.querySelector<HTMLElement>(".clipboard-surface")?.scrollIntoView({ behavior: "smooth", block: "center" })); }
                        else openView(tool.view);
                      }}
                    >
                      <span className={`quick-icon ${tool.tone}`} aria-hidden="true"><NavIcon d={tool.icon} /></span>
                      <span className="quick-copy"><b>{tool.title}</b><small>{tool.hint}</small></span>
                    </button>
                  ))}
                </div>
              </section>
              <aside className="aurora-recent-panel" aria-labelledby="recent-tasks-title">
                <div className="section-head"><h2 id="recent-tasks-title">最近任务</h2><span className="spacer" /><span className="muted small">本次运行</span></div>
                {recentTasks.length === 0 ? (
                  <div className="recent-empty"><span aria-hidden="true">◌</span><p>还没有操作记录</p><small>截图、取回相册或安装应用后，结果会显示在这里。</small></div>
                ) : recentTasks.slice(0, 4).map((task) => (
                  <div className="activity" key={task.id}>
                    <span className={`activity-mark ${task.status === "active" ? "active" : task.status === "failed" ? "failed" : ""}`} aria-hidden="true" />
                    <div><p>{task.title}</p><time>{task.time} · {task.status === "done" ? "已完成" : task.status === "failed" ? "失败" : "进行中"}</time></div>
                  </div>
                ))}
                <p className="recent-foot">不持久化，也不记录文件正文。</p>
              </aside>
            </div>
            <section className="aurora-health-section" aria-labelledby="health-title">
              <div className="section-head"><h2 id="health-title">设备健康</h2><span className="muted small">只显示系统与本机引擎的真实状态</span><span className="spacer" /><button className="text-button" type="button" onClick={() => openView("info")}>全部设备信息 →</button></div>
              <div className="health-grid">
                {[
                  { label: "USB 调试与设备授权", value: readyDevice ? "设备已就绪，可镜像与管理文件" : "未检测到已授权设备", ok: Boolean(readyDevice), action: () => openView("connect"), actionLabel: "去检查" },
                  { label: "镜像引擎", value: check ? (check.scrcpy_available ? "scrcpy 可用 · 固定哈希校验" : "scrcpy 尚未就绪") : "正在检查本机引擎", ok: check?.scrcpy_available ?? null, action: () => { setSettingsGroup("about"); openView("settings"); }, actionLabel: "查看" },
                  { label: "通知使用权", value: phoneNotifications.length > 0 ? `本次已收到 ${phoneNotifications.length} 条通知` : "是否授权以手机端状态为准", ok: phoneNotifications.length > 0 ? true : null, action: () => openView("notify"), actionLabel: "去授权" },
                  { label: "文件访问", value: readyDevice ? "进入文件中心读取真实目录" : "连接设备后读取", ok: null, action: () => openView("fileman"), actionLabel: "管理文件" },
                ].map((item) => (
                  <div className="health-row" key={item.label}>
                    <span className={`health-state ${item.ok === true ? "ok" : item.ok === false ? "warn" : ""}`} aria-hidden="true" />
                    <span className="grow"><b>{item.label}</b><small>{item.value}</small></span>
                    <button type="button" className="text-button" onClick={item.action}>{item.actionLabel}</button>
                  </div>
                ))}
              </div>
            </section>
            <section className="aurora-privacy-strip" aria-label="本地优先与隐私边界">
              <NavIcon d="M12 3 4 6v6c0 5 3.4 8 8 9 4.6-1 8-4 8-9V6ZM9 12l2 2 4-4" />
              <div><h2>本地优先，边界清楚</h2><p>无需账号。画面、声音、剪贴板和文件仅在你主动操作时传输。受 FLAG_SECURE 保护的页面可能黑屏，这是 Android 的安全限制。</p></div>
              <button className="text-button" type="button" onClick={() => openView("help")}>权限与故障恢复 →</button>
            </section>

            {/* X10-157：品牌引导按预览改为独立卡片（card-head + card-body），置于连接卡之后。
                X10-159-8：按用户裁定改回原条件——仅无就绪设备时显示。 */}
            {!isChecking && !readyDevice && (
              <section className="card brand-guide-card" aria-live="polite">
                <div className="card-head">按品牌查看开启步骤</div>
                <div className="card-body">
                  <p className="hint">
                    {detectedGuide
                      ? `检测到「${detectedGuide.name}」，已选中；不符可手动切换。`
                      : "选择手机品牌，查看开启步骤。"}
                  </p>
                  <div className="action-row" role="group" aria-label="选择手机品牌">
                    {brandGuides.map((guide) => (
                      <button
                        className={`chip${shownGuide?.key === guide.key ? " active" : ""}`}
                        type="button"
                        key={guide.key}
                        onClick={() => setGuideKey(guide.key)}
                      >
                        {guide.name}
                      </button>
                    ))}
                  </div>
                  {shownGuide && (
                    <>
                      <ol className="setup-steps brand-steps steps">
                        <li className="step-line"><div><strong>打开开发者选项</strong><p className="hint">{shownGuide.openDeveloperOptions}</p></div></li>
                        <li className="step-line"><div><strong>开启 USB 调试</strong><p className="hint">{shownGuide.usbDebugging}</p></div></li>
                        <li className="step-line"><div><strong>（可选）无线调试</strong><p className="hint">{shownGuide.wireless}</p></div></li>
                      </ol>
                      {shownGuide.notes.length > 0 && (
                        <ul className="brand-notes">
                          {shownGuide.notes.map((note) => <li key={note}>{note}</li>)}
                        </ul>
                      )}
                    </>
                  )}
                  <p className="hint">菜单名称因机型而异，以手机实际设置为准。开启后点「重新检查」。</p>
                </div>
              </section>
            )}
          </section>
          )}

          {/* -- 无线 -------------------------------------------------------- */}
          {tab === "wireless" && (
          <section className="tab-panel" aria-label="无线">
            {/* X10-148：页标题已在上方页头（连接与授权），这里只保留说明行，去掉重复大标题。 */}
            {/* X10-203：连接页按 V4 原型 1:1 重构——条件横幅 + 双栏（左：单卡内
                tabs/单面板；右：当前检测 + 排障入口）。配对/授权/常驻通道逻辑保持不变。 */}
            {check?.devices.some((device) => device.state === "unauthorized") && (
              <div className="connect-notice warn" role="status">
                <span className="connect-notice-icon" aria-hidden="true"><NavIcon d="M12 3 4 6v6c0 5 3.4 8 8 9 4.6-1 8-4 8-9V6ZM9 12l2 2 4-4" /></span>
                <div>
                  <b>手机还没有授权这台电脑</b><br />
                  请解锁手机，在「允许 USB 调试吗？」中点击允许；若没有弹窗，撤销授权后重新插拔数据线。
                </div>
                <div className="connect-notice-action">
                  <button className="btn btn-secondary btn-sm" type="button" onClick={() => void refreshDevices()}>重新检查</button>
                </div>
              </div>
            )}
            {!isChecking && check !== null && check.devices.length === 0 && (
              <div className="connect-notice" role="status">
                <span className="connect-notice-icon" aria-hidden="true"><NavIcon d="M7 8h10v8H7zM10 4v4M14 4v4M9 20h6" /></span>
                <div>
                  <b>等待连接手机</b><br />
                  优先使用支持数据传输的 USB 线，并在手机上开启 USB 调试。
                </div>
                <div className="connect-notice-action">
                  <button className="btn btn-secondary btn-sm" type="button" onClick={() => { setExpandedKbIds(new Set(["kb-safety"])); openView("help"); }}>连接帮助</button>
                </div>
              </div>
            )}
            <div className="connection-layout">
              <section className="card connect-methods-card">
                <div className="section-head"><h2>连接方式</h2></div>
                <div className="connect-tabs" role="group" aria-label="连接方式">
                  {([["usb", "USB 连接"], ["wireless", "无线调试"], ["companion", "扫码 / 伴侣配对"]] as const).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={connectMode === mode}
                      className={`tab${connectMode === mode ? " active" : ""}`}
                      onClick={() => setConnectMode(mode)}
                    >{label}</button>
                  ))}
                </div>

                {connectMode === "usb" && (
                <div className="connect-option-list">
                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M7 8h10v8H7zM10 4v4M14 4v4M9 20h6" /></span>
                    <div className="grow">
                      <h3>1. 用数据线连接手机</h3>
                      <p>确认线缆支持数据传输。手机上选择“文件传输”通常更稳定；仅充电线无法被检测到。</p>
                    </div>
                    <span className="badge neutral">建议优先</span>
                  </div>
                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2" /></span>
                    <div className="grow">
                      <h3>2. 开启开发者选项与 USB 调试</h3>
                      <p>在手机“关于手机”中连续点击版本号，再进入开发者选项开启 USB 调试。不同品牌路径可能不同。</p>
                      <button type="button" className="text-button" onClick={() => openView("home")}>查看小米 / Redmi / 华为 / OPPO 路径</button>
                    </div>
                  </div>
                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M12 3 4 6v6c0 5 3.4 8 8 9 4.6-1 8-4 8-9V6ZM9 12l2 2 4-4" /></span>
                    <div className="grow">
                      <h3>3. 在手机上允许这台电脑</h3>
                      <p>解锁手机并勾选“始终允许”，然后点击允许。撤销授权后，下次连接会重新询问。</p>
                    </div>
                    {check?.devices.some((device) => device.state === "unauthorized") ? (
                      <span className="badge warn">等待确认</span>
                    ) : (
                      <span className={`badge ${readyDevice ? "ok" : "neutral"}`}>{readyDevice ? "已授权" : "未检测"}</span>
                    )}
                  </div>
                </div>
                )}

                {connectMode === "wireless" && (
                <div className="connect-wireless">
                  <form className="field connect-field" onSubmit={(event) => { event.preventDefault(); void reconnect(connectEndpoint); }}>
                    <label htmlFor="connect-endpoint-input">设备地址与端口</label>
                    <div className="connect-field-row">
                      <input id="connect-endpoint-input" className="input mono" value={connectEndpoint} onChange={(event) => setConnectEndpoint(event.target.value)} placeholder="例如 192.168.1.28:37123" spellCheck={false} autoComplete="off" />
                      <button className="btn btn-primary" type="submit" disabled={wirelessBusy}>{wirelessBusy ? "正在连接…" : "连接"}</button>
                    </div>
                  </form>

                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M2 8.5a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0M12 19h.01" /></span>
                    <div className="grow">
                      <h3>使用同一局域网</h3>
                      <p>电脑和手机必须连接同一个 Wi-Fi。无线调试端口可能在重启或切换网络后变化。</p>
                      <button className="text-button" type="button" disabled={discovering} onClick={() => void discoverWirelessEndpoints()}>
                        {discovering ? "正在搜索…" : "自动发现地址（mDNS）"}
                      </button>
                      {discoverMessage && <p className="connect-inline-note" role="status">{discoverMessage}</p>}
                    </div>
                  </div>

                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" /></span>
                    <div className="grow">
                      <h3>使用配对码配对</h3>
                      <p>在手机“无线调试”中选择“使用配对码配对设备”，输入配对地址和 6 位配对码。</p>
                      <div className="connect-pair-row">
                        <input className="input mono" value={pairEndpoint} onChange={(event) => setPairEndpoint(event.target.value)} placeholder="配对地址 : 端口" autoComplete="off" aria-label="配对地址与端口" />
                        <input className="input mono connect-pair-code" value={pairingCode} onChange={(event) => setPairingCode(event.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" placeholder="6 位配对码" autoComplete="one-time-code" aria-label="6 位配对码" />
                        <button className="btn btn-secondary" type="button" disabled={wirelessBusy} onClick={() => void pairAndConnect()}>{wirelessBusy ? "正在配对…" : "配对"}</button>
                      </div>
                    </div>
                  </div>

                  <div className="connect-option">
                    <span className="icon-btn connect-option-icon" aria-hidden="true"><NavIcon d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z" /></span>
                    <div className="grow">
                      <h3>使用二维码配对</h3>
                      <p>手机在「无线调试」里点「使用二维码配对设备」，扫码后配对与连接自动完成。二维码一次有效，可随时取消。</p>
                      {!qrOffer ? (
                        <div className="action-row">
                          <button className="btn btn-primary" type="button" disabled={qrBusy} onClick={() => void beginQrPairing()}>
                            {qrBusy ? "正在生成…" : "生成配对二维码"}
                          </button>
                        </div>
                      ) : (
                        <div className="screenshot-result connect-qr-live">
                          {qrImage && <img src={qrImage} alt="无线调试配对二维码" width={220} height={220} />}
                          <p className="capability-summary">
                            {qrProgress ? qrPairingStageCopy[qrProgress.stage] ?? qrProgress.stage : "等待手机扫码"}
                            {qrProgress?.detail ? ` · ${qrProgress.detail}` : ""}
                          </p>
                          <p className="capability-pending">手机路径：设置 / 开发者选项 / 无线调试 / 使用二维码配对设备。二维码一次有效，可随时取消。</p>
                          <button className="btn btn-secondary" type="button" onClick={() => void stopQrPairing()}>取消</button>
                        </div>
                      )}
                      {qrError && <p className="capability-pending" role="alert">{qrError}</p>}
                    </div>
                  </div>

                  {wirelessMessage && <p className="diagnostic">{wirelessMessage}</p>}

                  {/* X10-154：「本机已保存的无线设备」常显（含空态）。 */}
                  <div className="trusted-devices connect-saved" aria-label="本机已保存的无线设备">
                    <strong>本机已保存的无线设备</strong>
                    {trustedDevices.length > 0 ? trustedDevices.map((device) => <div className="trusted-device" key={device.endpoint}>
                      <code>{device.endpoint}</code>
                      <span>
                        <button className="text-button" type="button" disabled={wirelessBusy} onClick={() => void reconnect(device.endpoint)}>重新连接</button>
                        <button className="text-button danger" type="button" disabled={wirelessBusy} onClick={() => void forgetDevice(device.endpoint)}>忘记</button>
                      </span>
                    </div>) : (
                      <p className="capability-pending">完成一次配对后，设备端点会保存在这里。</p>
                    )}
                  </div>
                </div>
                )}

                {connectMode === "companion" && (
                <div className="connect-companion">
                  {!pairingOffer ? (
                    <div className="empty connect-empty">
                      <div className="empty-icon connect-empty-icon" aria-hidden="true"><NavIcon d="M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2" /></div>
                      <h3>通过 MirrorDock 伴侣连接</h3>
                      <p>伴侣 App 用于通知镜像、文件发送与配对辅助。安装和授权都需要你在手机上确认，电脑端不能代替。</p>
                      <button className="btn btn-primary" type="button" disabled={pairingBusy} onClick={() => void beginPairing()}>
                        {pairingBusy ? "正在准备…" : "开始配对"}
                      </button>
                    </div>
                  ) : (
                    <div className="connect-pair-live">
                      <div className="action-row">
                        <button className="btn btn-primary" type="button" disabled={pairingBusy} onClick={() => void beginPairing()}>重新生成配对</button>
                        <button className="btn btn-secondary" type="button" disabled={pairingBusy} onClick={() => void stopPairing()}>结束配对</button>
                      </div>
                      <div className="screenshot-result">
                        <p className="capability-summary">
                          配对状态：{pairingStatus?.phase === "connected" ? "伴侣已连接" : pairingStatus?.phase === "listening" ? "等待伴侣扫码" : "未开始"}
                          {" · 一次性配对码 "}
                          <code>{pairingOffer.token}</code>
                          {pairingStatus?.phase === "connected" && (
                            <span className="capability-pending">（这是伴侣助手通道；镜像连接请在设备卡片上操作）</span>
                          )}
                        </p>
                        {pairingQr
                          ? <img src={pairingQr} alt="伴侣 App 配对二维码" width={220} height={220} />
                          : <p className="capability-pending"><span>二维码渲染不可用时，可在伴侣 App 中手动输入上方 16 位配对码与本机地址（</span>{pairingOffer.hosts[0]}:{pairingOffer.port}<span>）。</span></p>}
                        {pairingStatus && pairingStatus.events.length > 0 && (
                          <ul className="transfer-file-list">
                            {pairingStatus.events.slice(-8).reverse().map((event) => (
                              <li key={event}><span className="transfer-file-name">{event}</span></li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                  {pairingError && <p className="capability-pending" role="alert">{pairingError}</p>}
                  <p className="connect-empty-note">用伴侣 App 扫码，与电脑建立加密助手通道并互相记住身份（桌面端与手机端都保存互信凭据，之后重连无需再扫码）。注意：这条通道与镜像连接相互独立——手机要出现在连接列表里，请用数据线连接，或在「无线调试」区完成配对；已配对过的手机在扫码成功后会自动尝试回连。</p>
                  {/* X10-64：常驻端口只在扫码那一刻交给手机，顺序反了就会走进
                      「没有可直连的电脑」的死胡同——在扫码入口旁边先说清顺序。 */}
                  {!residentActive && (
                    <p className="capability-pending">提示：想让手机用一键免扫码重连，请先在下方开启「常驻通道」，再让手机扫码——通道端口只在扫码配对时交给手机。</p>
                  )}
                  {pairedDevices.length > 0 && <div className="trusted-devices" aria-label="已配对的伴侣设备">
                    <strong>已配对的伴侣设备</strong>
                    {pairedDevices.map((device) => <div className="trusted-device" key={device.pairing_id}>
                      <code>{device.model}</code>
                      <span>
                        <button className="text-button danger" type="button" onClick={() => void unpairDevice(device.pairing_id)}>移除互信</button>
                      </span>
                    </div>)}
                    <p className="capability-pending">移除后，该设备再次连接需要重新扫码配对。</p>
                  </div>}

                  {/* M4-2 常驻通道：开启后已配对设备在伴侣 App 内一键免扫码直连。 */}
                  <div className="trusted-devices connect-resident" aria-label="常驻通道">
                    <strong>常驻通道（免扫码重连）</strong>
                    <p className="capability-pending">开启后，已配对的伴侣设备打开 App 里的「连接上次配对的电脑」，即可直接建立互信会话并尝试自动回连镜像通道，无需重新扫码。要注意先后顺序：通道端口是在扫码配对的那一刻交给手机的，电脑只会把端口变化告诉当前连着的手机——所以请先开启常驻通道、再在手机上扫码；如果手机是在关闭状态下配过对，需要在手机上重新扫一次码（电脑这边不用改）。关闭常驻通道后，已配对的手机会如实显示「没有可直连的电脑」。</p>
                    <div className="action-row">
                      <button className="btn btn-secondary btn-sm" type="button" disabled={residentBusy || residentActive} onClick={() => void startResident()}>
                        开启常驻通道
                      </button>
                      <button className="btn btn-secondary btn-sm" type="button" disabled={residentBusy || !residentActive} onClick={() => void stopResident()}>
                        关闭常驻通道
                      </button>
                    </div>
                    {residentActive && <p className="capability-summary"><span>常驻监听中</span>{residentPort && <><span>（端口 </span>{residentPort}<span>）</span></>}<span> · 等待伴侣设备连接。</span></p>}
                    {residentNotice && <p className="capability-summary">{residentNotice}</p>}
                    {residentMessage && <p className="capability-pending" role="alert">{residentMessage}</p>}
                    {residentActive && pairingStatus && pairingStatus.events.length > 0 && (
                      <ul className="transfer-file-list">
                        {pairingStatus.events.slice(-8).reverse().map((event) => (
                          <li key={event}><span className="transfer-file-name">{event}</span></li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
                )}

              </section>
              <aside className="connect-side">
                <section className="card connect-side-card">
                  <h3>当前检测</h3>
                  <dl className="connect-kv">
                    <dt>ADB 服务</dt>
                    <dd><span className={`badge ${check?.adb_available ? "ok" : "warn"}`}>{check?.adb_available ? "正常" : isChecking ? "检查中" : "不可用"}</span></dd>
                    <dt>镜像引擎</dt>
                    <dd>{check?.scrcpy_available ? "scrcpy 可用" : "尚未就绪"}</dd>
                    <dt>当前设备</dt>
                    <dd>{currentDeviceLabel ?? "—"}</dd>
                    <dt>连接方式</dt>
                    <dd>{readyDevice ? preferredChannelLabel(readyDevice) : "USB / 无线自动识别"}</dd>
                  </dl>
                </section>
                <section className="card connect-side-card">
                  <h3>仍然连不上？</h3>
                  <p className="connect-side-hint">按“线缆 / USB 调试 / 手机授权 / 驱动 / 网络”的顺序排查，避免重复重装。</p>
                  <button className="btn btn-secondary connect-help-btn" type="button" onClick={() => { setExpandedKbIds(new Set(["kb-safety"])); openView("help"); }}>
                    打开连接排障指南
                    <NavIcon d="M5 12h14M13 6l6 6-6 6" />
                  </button>
                </section>
              </aside>
            </div>
          </section>
          )}

          {/* -- 设置 -------------------------------------------------------- */}
          {tab === "settings" && (
          <section className="tab-panel" aria-label="设置">
            {/* X10-157：页头说明行按预览移除（预览页头只有标题+副标题），说明由各组卡身承载。 */}

            {/* X10-144：左侧二级分组导航 + 右侧原设置卡。7 组对应原 7 块内容，
                卡片 DOM / 事件绑定一字未改，只由 CSS 控制显隐，零丢项。 */}
            <div className="settings-split aurora-settings">
              <div className="settings-search-row">
                <label className="search-box settings-search">
                  <span aria-hidden="true"><Glyph name="search" /></span>
                  <input
                    type="search"
                    value={settingsQuery}
                    onChange={(event) => {
                      const query = event.target.value;
                      setSettingsQuery(query);
                      const first = SETTINGS_GROUPS.find((group) => settingsGroupMatchesQuery(group, query));
                      if (first) setSettingsGroup(first.key);
                    }}
                    placeholder="搜索设置：音频、UHID、桌面模式、激活、日志…"
                    aria-label="搜索设置分组"
                  />
                </label>
                {settingsQuery.trim() && <span className="muted small">{SETTINGS_GROUPS.filter((group) => settingsGroupMatchesQuery(group, settingsQuery)).length} 个分组匹配</span>}
              </div>
              <nav className="settings-nav" aria-label="设置分组">
                {SETTINGS_GROUPS.filter((group) => settingsGroupMatchesQuery(group, settingsQuery)).map((group) => (
                  <button
                    key={group.key}
                    type="button"
                    className={`settings-nav-item${settingsGroup === group.key ? " active" : ""}`}
                    aria-current={settingsGroup === group.key ? "page" : undefined}
                    aria-label={group.label}
                    aria-controls={`settings-panel-${group.key}`}
                    onClick={() => setSettingsGroup(group.key)}
                  >
                    <span className="ic" aria-hidden="true"><NavIcon d={group.icon} /></span>
                    <span className="settings-nav-text">{group.label}<small>{group.note}</small></span>
                  </button>
                ))}
              </nav>
              {settingsQuery.trim() && !SETTINGS_GROUPS.some((group) => settingsGroupMatchesQuery(group, settingsQuery)) ? (
                <div className="empty state-empty settings-no-results">
                  <h2>没有匹配的设置分组</h2>
                  <p>试试“音频”“虚拟屏”“激活”或“诊断”。具体设置项也可以从功能覆盖索引逐项查找。</p>
                  <div className="action-row"><button type="button" className="btn btn-secondary" onClick={() => setSettingsQuery("")}>清除搜索</button><button type="button" className="btn btn-secondary" onClick={() => setCoverageOpen(true)}>打开功能覆盖索引</button></div>
                </div>
              ) : <div className="settings-content">
            {settingsGroup === "appearance" && (
            <section id="settings-panel-appearance" className="settings-card theme-settings" aria-labelledby="theme-settings-title">
              {/* X10-157：卡头对齐预览——只一行标题；说明合并为卡底单条 hint。 */}
              <header className="settings-card-head">
                <div><h2 id="theme-settings-title">外观主题</h2><p>即时预览并只保存到本机；五套主题均使用同一组语义颜色。</p></div>
              </header>
              <div className="theme-options" role="group" aria-label="外观主题">
                {UI_THEMES.map((theme) => (
                  <button
                    key={theme.key}
                    type="button"
                    className={uiTheme === theme.key ? "theme-option active" : "theme-option"}
                    aria-pressed={uiTheme === theme.key}
                    onClick={() => chooseUiTheme(theme.key)}
                  >
                    <span className={`theme-swatch swatch-${theme.key}`} aria-hidden="true"><i /><b /></span>
                    <span className="theme-option-text"><strong>{theme.label}</strong><small>{theme.description}</small></span>
                  </button>
                ))}
              </div>
              <p className="setting-note">只改变这台电脑上的 MirrorDock 界面；连接、镜像、文件与授权完全不受影响。主题偏好只保存在本机浏览器存储中，不上传、不需要账号。当前：{themeMeta(uiTheme).label}。</p>
            </section>
            )}

            {settingsGroup === "general" && (
            <section id="settings-panel-general" className="settings-card">
              <header className="settings-card-head">
                <div><h2>通用</h2><p>语言、登录启动、菜单栏行为与断线恢复；修改立即保存。</p></div>
              </header>
              <div className="settings-rows">
                {/* X10-160：界面语言切换（中文 / English）；只改本机界面，不动连接与数据。 */}
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">界面语言</span>
                    <span className="setting-desc">仅影响本机界面，不改变连接、授权或数据。</span>
                  </div>
                  <AppSelect
                    ariaLabel="界面语言"
                    value={locale}
                    options={[
                      { value: "zh", label: "简体中文" },
                      { value: "en", label: "English" },
                    ]}
                    onChange={(next) => {
                      const chosen: Locale = next === "en" ? "en" : "zh";
                      setLocale(chosen);
                      writeLocale(chosen);
                    }}
                  />
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">开机自动启动 MirrorDock</span>
                    <span className="setting-desc">登录本机后自动运行，无需手动打开。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="开机自动启动" checked={autostartEnabled} onChange={e => void toggleAutostart(e.target.checked)} /></label>
                </div>
                {isMac && (
                  <div className="setting-row">
                    <div className="setting-info">
                      <span className="setting-name">隐藏 Dock 图标</span>
                      <span className="setting-desc">只保留屏幕顶部菜单栏图标，从菜单栏回到主窗口。</span>
                    </div>
                    <label className="setting-toggle"><input type="checkbox" aria-label="隐藏 Dock 图标" checked={appSettings.hide_dock_icon} onChange={e => void toggleHideDockIcon(e.target.checked)} /></label>
                  </div>
                )}
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">断线自动重连</span>
                    <span className="setting-desc">镜像意外断开时自动等待连接恢复并重建镜像（最多 15 分钟）：无线掉线等手机回网，数据线被拔掉等重新插线。手动关闭镜像窗口不会触发。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="断线自动重连" checked={appSettings.auto_reconnect} onChange={e => void toggleAutoReconnect(e.target.checked)} /></label>
                </div>
                <p className="setting-note">点窗口关闭按钮 = 最小化到菜单栏/托盘，不会结束镜像会话。菜单栏/托盘里可以：连接/断开、开始/结束屏幕录制、屏幕唤醒、手机截图。</p>
                <p className="setting-note">镜像画面黑屏（手机熄屏）时，在镜像窗口上点右键即可直接点亮屏幕，不必回到本窗口。</p>
                {generalNotice && <p className="setting-note apply-notice" role="status">{generalNotice}</p>}
              </div>
            </section>
            )}

            {settingsGroup === "mirror" && (
            <section id="settings-panel-mirror" className="settings-card">
              <header className="settings-card-head">
                {/* X10-157：卡头对齐预览——标题 + badge，会话提示由按钮语义承载。 */}
                <div><h2>镜像窗口 <span className="badge neutral">{sessionActive ? "会话中修改需重启镜像窗口" : "开始镜像时生效"}</span></h2><p>画质、音频、输入、摄像头、桌面模式与快捷键修饰键；不支持的组合会由后端拒绝。</p></div>
                <div className="settings-actions">
                  {sessionActive && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={applyingOptions} onClick={() => void applySessionOptions()}>
                      {applyingOptions ? "正在应用…" : "应用并重启镜像窗口"}
                    </button>
                  )}
                  <button type="button" className="btn btn-secondary btn-sm" onClick={resetAllOptions}>恢复默认设置</button>
                </div>
              </header>
              <div className="settings-rows">
                {sessionActive && activeSessionList.length > 1 && (
                  <div className="setting-row">
                    <div className="setting-info">
                      <span className="setting-name">应用到哪台设备</span>
                      <span className="setting-desc">多台设备镜像中：改动只作用于这里选中的一台，其他设备不受影响。</span>
                    </div>
                    <AppSelect
                      ariaLabel="设置应用目标设备"
                      value={settingsTargetSerial ?? session?.serial ?? ""}
                      options={activeSessionList.map((item) => ({
                        value: item.serial,
                        label: check?.devices.find((device) => device.serial === item.serial)?.label ?? item.serial,
                      }))}
                      onChange={(next) => setSettingsTargetSerial(next)}
                    />
                  </div>
                )}
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">画质</span>
                    <span className="setting-desc">分辨率与码率越高越清晰，对电脑与手机性能要求也越高。</span>
                  </div>
                  <AppSelect
                    ariaLabel="画质"
                    value={options.quality}
                    options={[
                      { value: "smooth", label: "流畅 · 1024 / 2 Mbps" },
                      { value: "balanced", label: "均衡 · 1920 / 8 Mbps" },
                      { value: "sharp", label: "清晰 · 2560 / 16 Mbps" },
                    ]}
                    onChange={(next) => updateOptions({...options, quality: next as SessionOptions["quality"]})}
                  />
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">帧率上限</span>
                    <span className="setting-desc">默认跟随设备帧率。老手机发烫卡顿时选 30，长会话省电选 24。</span>
                  </div>
                  <AppSelect
                    ariaLabel="帧率上限"
                    value={String(options.max_fps ?? 0)}
                    options={[
                      { value: "0", label: "跟随设备（不限）" },
                      { value: "60", label: "最高 60 帧" },
                      { value: "30", label: "最高 30 帧" },
                      { value: "24", label: "最高 24 帧（最省电）" },
                    ]}
                    onChange={(next) => updateOptions({...options, max_fps: Number(next) === 0 ? null : Number(next)})}
                  />
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">使用手机后置摄像头画面</span>
                    <span className="setting-desc">把手机摄像头当作电脑上的摄像头画面（网课、会议场景）。仅在你显式开启时使用摄像头，且不采集任何麦克风声音；与桌面模式互斥，更改后重启会话生效。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="使用手机后置摄像头画面" checked={options.camera_source} onChange={e => updateOptions({ ...options, camera_source: e.target.checked, desktop_mode: e.target.checked ? false : options.desktop_mode })} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">显示方向</span>
                    <span className="setting-desc">「自动」跟随手机旋转，打开横屏游戏会自动转为横屏。</span>
                  </div>
                  <AppSelect
                    ariaLabel="显示方向"
                    value={String(options.rotation)}
                    options={[
                      { value: "0", label: "自动（跟随手机）" },
                      { value: "90", label: "锁定 90°" },
                      { value: "180", label: "锁定 180°" },
                      { value: "270", label: "锁定 270°" },
                    ]}
                    onChange={(next) => updateOptions({...options, rotation: Number(next)})}
                  />
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">全屏启动</span>
                    <span className="setting-desc">镜像窗口直接铺满整个屏幕。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="全屏启动" checked={options.fullscreen} onChange={e => updateOptions({...options, fullscreen: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">窗口置顶</span>
                    <span className="setting-desc">镜像窗口始终浮在其他窗口上方。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="窗口置顶" checked={options.always_on_top} onChange={e => updateOptions({...options, always_on_top: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">会话期间保持手机唤醒</span>
                    <span className="setting-desc">镜像进行中手机不会自动熄屏，也不会变暗，锁屏页有充足时间输入解锁密码。USB 与无线均生效（无线依靠 scrcpy 保持唤醒，不会伪造充电状态，状态栏不会显示充电中）；屏幕即将变暗时也会自动恢复亮度；会话结束即恢复原设置。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="会话期间保持手机唤醒" checked={options.keep_awake} onChange={e => updateOptions({...options, keep_awake: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">启用视频录制</span>
                    <span className="setting-desc">勾选则开启录制功能；何时开始、何时结束由你在「工具」页或快捷键（{shortcuts.record}）决定，镜像画面不会中断。MP4 保存在本机视频目录。{!proEdition && "专业版功能，在下方「版本与授权」激活后可用"}</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="启用视频录制" checked={options.record} disabled={!proEdition} onChange={e => updateOptions({...options, record: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">录像保存位置</span>
                    <span className="setting-desc">{appSettings.recording_dir ? `当前：${appSettings.recording_dir}` : "默认保存在本机视频目录下的 MirrorDock 文件夹。"}</span>
                  </div>
                  <div className="setting-actions">
                    <button className="text-button" type="button" aria-label="选择录像保存文件夹" onClick={() => void chooseRecordingDir()}>选择文件夹</button>
                    {appSettings.recording_dir && <button className="text-button" type="button" aria-label="恢复默认录像位置" onClick={() => void resetRecordingDir()}>恢复默认</button>}
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">双向同步剪贴板</span>
                    <span className="setting-desc">在电脑和手机之间直接复制粘贴。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="双向同步剪贴板" checked={options.clipboard_autosync} onChange={e => updateOptions({...options, clipboard_autosync: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">键盘直输（手机不弹全屏键盘）</span>
                    <span className="setting-desc">开启后手机把电脑当作外接键盘：点输入框不再弹出全屏软键盘，只在屏幕底部留一条小候选栏，直接用电脑键盘打字即可。关闭则由电脑把组好的文字直接注入手机，手机软键盘照常弹出。更改后重启会话生效。打字没反应或字符全错时，通常是手机端「实体键盘」布局未启用「英语（美国）」——点右侧按钮到手机上确认。</span>
                  </div>
                  <div className="settings-actions">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!readySerial} aria-label="打开手机的实体键盘设置" onClick={() => void openKeyboardSettings()}>手机键盘设置</button>
                    <label className="setting-toggle"><input type="checkbox" aria-label="键盘直输（手机不弹全屏键盘）" checked={options.keyboard_uhid} onChange={e => updateOptions({...options, keyboard_uhid: e.target.checked})} /></label>
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">转发手机播放的声音</span>
                    <span className="setting-desc">{audioUnsupported ? "这台手机不支持系统音频转发，已自动关闭。" : "声音在电脑播放、手机静音（Android 11+）。"}</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="转发手机播放的声音" checked={options.audio} disabled={audioUnsupported} onChange={e => updateOptions({...options, audio: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">显示触摸点</span>
                    <span className="setting-desc">画面上显示点按位置，适合演示与录屏。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="显示触摸点" checked={options.show_touches} onChange={e => updateOptions({...options, show_touches: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">只读模式</span>
                    <span className="setting-desc">电脑键鼠只看不控，避免误操作手机。</span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="只读模式" checked={options.read_only} onChange={e => updateOptions({...options, read_only: e.target.checked})} /></label>
                </div>
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">镜像窗口快捷键修饰键</span>
                    <span className="setting-desc">窗口内组合键的修饰键，如 +H 主屏幕、+B 返回、+O 熄屏（镜像继续）。</span>
                  </div>
                  <AppSelect
                    ariaLabel="镜像窗口快捷键修饰键"
                    value={options.shortcut_mod ?? ""}
                    options={[
                      { value: "", label: "默认（左 Alt / 左 Super）" },
                      { value: "lctrl", label: "左 Ctrl" },
                      { value: "rctrl", label: "右 Ctrl" },
                      { value: "lalt", label: "左 Alt" },
                      { value: "ralt", label: "右 Alt" },
                      { value: "lsuper", label: "左 Super（Win / Cmd）" },
                      { value: "rsuper", label: "右 Super" },
                    ]}
                    onChange={(next) => updateOptions({...options, shortcut_mod: next || null})}
                  />
                </div>
                <p className="setting-note">窗口内建快捷键：+H 主屏幕、+B 返回、+S 最近任务、+N 通知栏、+P 电源、+O 熄屏（镜像继续）、+上/下 音量、+F 全屏、+Q 退出。</p>
                <p className="setting-note">受保护内容（支付、密码页）系统会屏蔽为黑屏；会话进行中的全局快捷键（无需切回本窗口）可在下方「全局快捷键」中自定义。</p>
                {sessionActive && <p className="setting-note">镜像窗口形态在启动时确定，运行中修改需重启窗口，画面会短暂中断。</p>}
                {applyNotice && <p className="setting-note apply-notice" role="status">{applyNotice}</p>}
              </div>
            </section>
            )}

            {/* X10-72：桌面模式是设备级能力，独立成卡。旧实现把它塞在「镜像窗口」
                全局设置里，只在多会话时给一个设备下拉，单设备场景下读写落到全局 —
                用户看到的就是一个"全局开关"，找不到按设备设置的地方。现在：
                ① 顶部设备选择器列出**所有**已知设备（含未镜像、未就绪、已有历史配置的）
                ② 明确显示"下面两项属于哪台设备"
                ③ 设备列表每行直接显示该设备当前的桌面模式状态，点行即切换编辑对象
                ④ 只有在一台设备都没有时，才回落全局默认并如实写明。 */}
            {settingsGroup === "desktop" && (
            <section id="settings-panel-desktop" className="settings-card">
              <header className="settings-card-head">
                {/* X10-157：卡头对齐预览——标题 + badge「每设备独立」。 */}
                <div><h2>按设备设置 · 桌面模式 <span className="badge neutral">每设备独立</span></h2><p>选择一台设备后单独配置虚拟屏与启动应用；没有设备时才编辑全局默认。</p></div>
              </header>
              <div className="settings-rows">
                {desktopPrefDevices.length > 0 ? (
                  <>
                    <div className="setting-row">
                      <div className="setting-info">
                        <span className="setting-name">设置哪台设备</span>
                        <span className="setting-desc">
                          下面两项只作用于这里选中的设备。已连接的手机会排在前面；没有插上的、但以前设置过的设备也会列出，方便随时调整。
                        </span>
                      </div>
                      <AppSelect
                        ariaLabel="桌面模式设置目标设备"
                        value={settingsDesktopPrefKey ?? ""}
                        options={desktopPrefDevices.map((device) => ({
                          value: device.pref_key,
                          label: `${device.label}（${device.state === "ready" ? "已就绪" : device.state === "unauthorized" ? "未授权" : device.state === "offline" ? "离线" : "未知"}${device.streaming ? " · 镜像中" : ""}${device.configured ? " · 已设置桌面模式" : ""}）`,
                        }))}
                        onChange={(next) => setDesktopTargetSerial(next || null)}
                      />
                    </div>
                    <div className="device-pref-list" role="list" aria-label="各设备桌面模式状态">
                      {desktopPrefDevices.map((device) => {
                        const pref = desktopPrefs[device.pref_key];
                        const on = pref ? pref.desktop_mode : options.desktop_mode;
                        return (
                          <button
                            type="button"
                            role="listitem"
                            key={device.pref_key}
                            className={`device-pref-item${device.pref_key === settingsDesktopPrefKey ? " active" : ""}`}
                            onClick={() => setDesktopTargetSerial(device.pref_key)}
                          >
                            <span className="device-pref-name">
                              {device.label}
                              {device.streaming && <em className="device-pref-badge live">镜像中</em>}
                              {!device.configured && <em className="device-pref-badge">未单独设置</em>}
                            </span>
                            <span className={`device-pref-state${on ? " on" : ""}`}>{on ? "桌面模式 开" : "桌面模式 关"}</span>
                          </button>
                        );
                      })}
                    </div>
                    <p className="setting-note" role="status">
                      下面两项正在编辑：<strong>{settingsDesktopTargetLabel ?? "（未选择设备）"}</strong>
                    </p>
                  </>
                ) : (
                  <p className="setting-note">
                    当前没有检测到任何设备。下面两项会作为<strong>全局默认</strong>保存 —— 新接入的设备在没有单独设置之前都按它启动。插上手机并完成调试授权后，这里会变成按设备单独保存。
                  </p>
                )}
                <div className="setting-row">
                  <div className="setting-info">
                    <span className="setting-name">桌面模式（独立虚拟屏幕）</span>
                    <span className="setting-desc">
                      不再镜像手机现有屏幕，而是在手机上创建一块独立虚拟屏幕：电脑上全屏看视频、写笔记，手机上回微信也不打断画面。需要 Android 10+，手机端会弹出「显示在其他应用上层」的确认。与摄像头画面互斥，更改后重启会话生效。
                      {settingsDesktopTarget ? `仅对「${settingsDesktopTargetLabel}」这台设备生效。` : "当前保存为全局默认。"}
                    </span>
                  </div>
                  <label className="setting-toggle"><input type="checkbox" aria-label="桌面模式（独立虚拟屏幕）" checked={shownDesktopMode} onChange={e => {
                    const checked = e.target.checked;
                    if (settingsDesktopTarget) {
                      // 这台设备自己的桌面模式偏好，不影响其他设备与全局默认。
                      // X10-84：写入键统一为 physical_serial。
                      if (settingsDesktopPrefKey) updateDesktopPref(settingsDesktopPrefKey, { desktop_mode: checked });
                      if (checked && options.camera_source) updateOptions({ ...options, camera_source: false });
                    } else {
                      updateOptions({ ...options, desktop_mode: checked, camera_source: checked ? false : options.camera_source });
                    }
                  }} /></label>
                </div>
                {shownDesktopMode && (
                  <div className="setting-row">
                    <div className="setting-info">
                      <span className="setting-name">虚拟屏启动的应用（可选）</span>
                      <span className="setting-desc">
                        实测部分机型（如小米/MIUI）的桌面不在虚拟屏上显示（会得到白屏/黑屏）；下拉按应用名称选择（例如「浏览器」），也可以直接填包名如 com.android.browser。留空则显示系统桌面。
                        {currentDesktopAppName && `当前已选：${currentDesktopAppName}。`}
                        {settingsDesktopTarget ? `仅对「${settingsDesktopTargetLabel}」这台设备生效。` : "当前保存为全局默认。"}
                      </span>
                    </div>
                    <input
                      className="setting-control"
                      aria-label="虚拟屏启动的应用"
                      list="device-app-packages"
                      placeholder="com.android.browser"
                      value={shownDesktopApp ?? ""}
                      onChange={e => {
                        const pkg = e.target.value.trim();
                        const next = pkg ? pkg : null;
                        if (settingsDesktopTarget && settingsDesktopPrefKey) updateDesktopPref(settingsDesktopPrefKey, { desktop_mode: true, desktop_app: next });
                        else updateOptions({ ...options, desktop_app: next });
                      }}
                    />
                  </div>
                )}
                {shownDesktopMode && (
                  <datalist id="device-app-packages">
                    {desktopAppsForTarget.slice(0, 500).map(app => (
                      <option key={app.package} value={app.package}>{app.name === app.package ? undefined : app.name}</option>
                    ))}
                  </datalist>
                )}
              </div>
            </section>
            )}

            {settingsGroup === "shortcuts" && (
            <section id="settings-panel-shortcuts" className="settings-card">
              <header className="settings-card-head">
                {/* X10-157：卡头对齐预览——标题 + 卡头恢复默认按钮。 */}
                <div><h2>全局快捷键</h2><p>镜像窗口持有焦点时也可使用；至少包含一个修饰键和一个普通键。</p></div>
                <div className="settings-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => updateShortcuts({ ...defaultShortcuts })}>恢复默认</button>
                </div>
              </header>
              <div className="shortcut-grid">
                <label className="shortcut-row"><span>截图</span><input value={shortcuts.screenshot} onChange={e => updateShortcuts({ ...shortcuts, screenshot: e.target.value })} placeholder="CommandOrControl+Alt+S" autoComplete="off" spellCheck={false} /></label>
                <label className="shortcut-row"><span>录制开关</span><input value={shortcuts.record} onChange={e => updateShortcuts({ ...shortcuts, record: e.target.value })} placeholder="CommandOrControl+Alt+R" autoComplete="off" spellCheck={false} /></label>
                <label className="shortcut-row"><span>轮换方向</span><input value={shortcuts.rotate} onChange={e => updateShortcuts({ ...shortcuts, rotate: e.target.value })} placeholder="CommandOrControl+Alt+D" autoComplete="off" spellCheck={false} /></label>
              </div>
              {(!isValidShortcut(shortcuts.screenshot) || !isValidShortcut(shortcuts.record) || !isValidShortcut(shortcuts.rotate)) && (
                <p className="setting-note" role="alert">格式无效：至少一个修饰键（Ctrl/Alt/Cmd 等）加一个普通键。无效的组合不会生效。</p>
              )}
              <p className="setting-note">格式：修饰键+按键，如 Ctrl+Alt+S。修改立即保存；镜像运行中会自动改用新组合，无需重启。</p>
            </section>
            )}

            {settingsGroup === "license" && (
            <section id="settings-panel-license" className="settings-card">
              <header className="settings-card-head">
                {/* X10-157：卡头对齐预览——授权状态是真实动态信息，以 badge 承载（版本/许可证/到期一个不丢）。 */}
                <div><h2>版本与授权 <span className="badge neutral">{editionLabel(entitlement?.edition)}{proEdition && entitlement?.key_id ? ` · ${entitlement.key_id} · ${expiryText(entitlement.expires_at)}` : ""}</span></h2><p>核心镜像、截图与文件传输保持免费；授权在本机离线校验，不需要账号。</p></div>
              </header>
              <div className="settings-rows">
                {proEdition ? (
                  <>
                    <p className="setting-note">专业版已激活：MP4 录制可用。授权状态保存在本机，激活与使用都不需要联网账号。</p>
                    <div className="settings-actions license-action">
                      <button type="button" className="btn btn-secondary btn-sm" disabled={licenseBusy} onClick={() => void deactivateLicense()}>
                        {licenseBusy ? "正在处理…" : "撤销本机授权"}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="license-input-row">
                      <label className="shortcut-row"><span>许可证</span><input value={licenseInput} onChange={e => setLicenseInput(e.target.value)} placeholder="MD1-XXXXXX-XXXXXX-…" autoComplete="off" spellCheck={false} /></label>
                      <button type="button" className="btn btn-primary btn-sm" disabled={licenseBusy || !licenseInput.trim()} onClick={() => void activateLicense()}>
                        {licenseBusy ? "正在激活…" : "激活专业版"}
                      </button>
                    </div>
                    <p className="setting-note">免费版含全部镜像、截图与传输功能；专业版解锁 MP4 录制。离线激活，只保存在本机。</p>
                  </>
                )}
                {licenseMessage && <p className="setting-note" role="status">{licenseMessage}</p>}
                {licenseError && <p className="diagnostic" role="alert">{licenseError}</p>}
              </div>
            </section>
            )}

            {/* 关于：版本、开发者、许可与项目链接（X10-41）。 */}
            {settingsGroup === "about" && (
            <section id="settings-panel-about" className="settings-card">
              <header className="settings-card-head">
                {/* X10-157：卡头对齐预览——单行标题，版本等信息在卡身 setting-note。 */}
                <div><h2>关于 MirrorDock</h2><p>版本、开源许可、隐私边界、项目链接与签名更新。</p></div>
              </header>
              <div className="settings-rows">
                <p className="setting-note">当前版本：{appVersion || "—"}（测试版）</p>
                <p className="setting-note">开发者：MirrorDock 项目（g-star1024），个人开源项目，欢迎在仓库提 Issue 反馈问题。</p>
                <p className="setting-note">开源许可：Apache-2.0。镜像引擎基于 scrcpy（Apache-2.0）；全部第三方组件的版权声明见安装目录内的 THIRD_PARTY_NOTICES 文件。</p>
                <p className="setting-note">隐私承诺：本地优先，画面与文件只经过你的数据线或局域网，不经过任何服务器。</p>
                <p className="setting-note">检查更新：发现新版本后自动下载安装（更新包经数字签名校验），安装完成后重启应用即完成升级。</p>
                {updateMessage && <p className="setting-note apply-notice" role="status">{updateMessage}</p>}
                <div className="settings-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openUrl("https://g-star1024.github.io/MirrorDock/")}>
                    打开官网
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openUrl("https://github.com/g-star1024/MirrorDock")}>
                    GitHub 仓库
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={updateState !== "idle"} onClick={() => void checkForUpdates()}>
                    {updateState === "idle" ? "检查更新" : updateState === "checking" ? "正在检查…" : "正在更新…"}
                  </button>
                </div>
              </div>
            </section>
            )}

            {/* X10-175：运行日志——诊断信息落本机日志文件，复现「功能失效」后导出定位。
                隐私红线：日志只记运行诊断，不记画面/剪贴板/口令/令牌（前端 logging.ts 过滤）。 */}
            {settingsGroup === "logs" && (
            <section id="settings-panel-logs" className="settings-card">
              <header className="settings-card-head">
                <div><h2>运行日志</h2><p>只记录诊断事件，不记录画面、剪贴板、输入口令或访问令牌。</p></div>
              </header>
              <div className="settings-rows">
                <p className="setting-note">诊断信息写入本机日志文件，用于定位「某个功能在特定时序失效」类问题（例如切换分类无反应）。点击「打开日志目录」可直接查看。</p>
                <p className="setting-note">日志目录：{logDir || "（读取中…）"}</p>
                <p className="setting-note">隐私说明：日志只记录运行诊断信息（错误、异常、界面切换耗时），不包含屏幕画面、剪贴板内容、口令或访问令牌。</p>
                {logMessage && <p className="setting-note apply-notice" role="status">{logMessage}</p>}
                <div className="settings-actions">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!logDir} onClick={() => { if (logDir) void revealItemInDir(logDir).catch(() => setLogMessage("无法打开日志目录。")); }}>
                    打开日志目录
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!logDir} onClick={() => { if (logDir) void revealItemInDir(`${logDir}/mirrordock.log`).catch(() => setLogMessage("日志文件尚未生成（首次记录后才会出现）。")); }}>
                    打开日志文件
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={!logDir} onClick={() => { setLogMessage(null); void invoke<string>("get_log_dir").then((dir) => { setLogDir(dir); setLogMessage(`日志目录已刷新：${dir}`); }).catch(() => setLogMessage("刷新失败。")); }}>
                    刷新
                  </button>
                </div>
              </div>
            </section>
            )}
              </div>}
            </div>
          </section>
          )}

          {/* -- 帮助 -------------------------------------------------------- */}
          {tab === "help" && (
          <section className="tab-panel" aria-label="帮助">
            <div className="recovery-shortcuts" role="group" aria-label="按问题查找恢复步骤">
              <span>常见故障</span>
              {[
                { label: "连接与 USB 授权", query: "授权" },
                { label: "无线配对与掉线", query: "无线" },
                { label: "镜像黑屏", query: "黑屏" },
                { label: "文件取回失败", query: "文件" },
                { label: "通知不显示", query: "通知" },
              ].map((item) => (
                <button type="button" key={item.label} onClick={() => setHelpQuery(item.query)}>{item.label} →</button>
              ))}
            </div>
            <div className="help-search">
              <NavIcon d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.35-4.35" />
              <input
                className="input"
                type="search"
                aria-label="搜索帮助主题或错误现象"
                placeholder="搜索帮助主题或错误现象…"
                value={helpQuery}
                onChange={(event) => setHelpQuery(event.target.value)}
              />
              {helpQuery && <button type="button" className="help-search-clear" onClick={() => setHelpQuery("")}>清除</button>}
            </div>
            <p className="help-search-status" role="status" aria-live="polite">
              {helpSearch
                ? `找到 ${visibleHelpArticles.length} 个常见问题、${visibleKnowledgeEntries.length} 条功能说明；匹配项已展开`
                : "全部主题离线可读；展开标题查看具体步骤。"}
            </p>

            <section className="help-group" aria-labelledby="help-faq-title">
              <div className="section-head">
                <h2 id="help-faq-title">常见问题</h2>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-expanded={visibleHelpArticles.length > 0 && visibleHelpArticles.every((article) => helpSearch ? !helpSearchCollapsedIds.has(article.id) : expandedHelpIds.has(article.id))}
                  onClick={() => {
                    if (helpSearch) {
                      const allOpen = visibleHelpArticles.every((article) => !helpSearchCollapsedIds.has(article.id));
                      setHelpSearchCollapsedIds(allOpen ? new Set(visibleHelpArticles.map((article) => article.id)) : new Set());
                      return;
                    }
                    setExpandedHelpIds((previous) => {
                      const allOpen = visibleHelpArticles.every((article) => previous.has(article.id));
                      const next = new Set(previous);
                      for (const article of visibleHelpArticles) {
                        if (allOpen) next.delete(article.id); else next.add(article.id);
                      }
                      return next;
                    });
                  }}
                >
                  展开 / 收起本组
                </button>
              </div>
              <div className="help-list" aria-label="常见问题">
                {visibleHelpArticles.map((article) => {
                  const expanded = helpSearch ? !helpSearchCollapsedIds.has(article.id) : expandedHelpIds.has(article.id);
                  return (
                    <details className="help-article" key={article.id} open={expanded} onToggle={(event) => {
                      const isOpen = event.currentTarget.open;
                      if (helpSearch) {
                        setHelpSearchCollapsedIds((previous) => {
                          if (previous.has(article.id) === !isOpen) return previous;
                          const next = new Set(previous);
                          if (isOpen) next.delete(article.id); else next.add(article.id);
                          return next;
                        });
                        return;
                      }
                      setExpandedHelpIds((previous) => {
                        if (previous.has(article.id) === isOpen) return previous;
                        const next = new Set(previous);
                        if (isOpen) next.add(article.id); else next.delete(article.id);
                        return next;
                      });
                    }}>
                      <summary><span className="help-article-title">{article.title}</span><span className="help-article-tag">离线指南</span></summary>
                      <div className="help-article-body">
                        {article.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
                      </div>
                    </details>
                  );
                })}
              </div>
            </section>

            <section className="help-group" aria-labelledby="help-kb-title">
              <div className="section-head">
                <h2 id="help-kb-title">功能说明知识库</h2>
                <span className="section-count">{visibleKnowledgeEntries.length} 条</span>
              </div>
              <div className="help-list kb-list" aria-label="功能说明知识库">
                {visibleKnowledgeEntries.map((entry) => {
                  const expanded = helpSearch ? !helpSearchCollapsedIds.has(entry.id) : expandedKbIds.has(entry.id);
                  return (
                    <details className="help-article kb-entry" key={entry.id} open={expanded} onToggle={(event) => {
                      const isOpen = event.currentTarget.open;
                      if (helpSearch) {
                        setHelpSearchCollapsedIds((previous) => {
                          if (previous.has(entry.id) === !isOpen) return previous;
                          const next = new Set(previous);
                          if (isOpen) next.delete(entry.id); else next.add(entry.id);
                          return next;
                        });
                        return;
                      }
                      setExpandedKbIds((previous) => {
                        if (previous.has(entry.id) === isOpen) return previous;
                        const next = new Set(previous);
                        if (isOpen) next.add(entry.id); else next.delete(entry.id);
                        return next;
                      });
                    }}>
                      <summary><span className="help-article-title">{entry.title}</span><span className="help-article-tag">{entry.view}</span></summary>
                      <div className="help-article-body"><p>{entry.text}</p></div>
                    </details>
                  );
                })}
              </div>
            </section>
            {visibleHelpArticles.length === 0 && visibleKnowledgeEntries.length === 0 && (
              <div className="empty state-empty">
                <span className="empty-icon" aria-hidden="true"><Glyph name="search" /></span>
                <h3>没有找到相关说明</h3>
                <p>试试“授权”“无线”“截图”“通知”或“诊断”等关键词，也可以清除搜索后浏览全部主题。</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setHelpQuery("")}>清除搜索</button>
              </div>
            )}

            <section className="support-diagnostic" aria-labelledby="diagnostic-title" aria-live="polite">
              <span className="support-diagnostic-icon" aria-hidden="true"><NavIcon d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6ZM9 12l2 2 4-4" /></span>
              <div className="support-diagnostic-copy">
                <h2 id="diagnostic-title">联系支持前，先预览诊断内容</h2>
                <p>仅含版本、系统与最近操作结果；已抹去序列号、配对码与路径。不会自动上传，也不包含屏幕帧、剪贴板或密码。</p>
              </div>
              <div className="support-diagnostic-actions">
                <button className="btn btn-secondary btn-sm" type="button" disabled={diagnosticsBusy} onClick={() => void previewDiagnostics()}>
                  {diagnosticsBusy ? "正在处理…" : diagnostics ? "刷新预览" : "预览诊断内容"}
                </button>
                <button className="btn btn-secondary btn-sm" type="button" disabled={diagnosticsBusy || !diagnostics} onClick={() => void exportDiagnostics()}>
                  导出为文件
                </button>
              </div>
              {diagnostics && (
                <div className="diagnostic-preview screenshot-result">
                  <p className="capability-summary">{diagnostics.app_version} · {diagnostics.system} · 镜像引擎{diagnostics.scrcpy_available ? "可用" : "不可用"} · {diagnostics.events.length} 条最近事件</p>
                  {diagnostics.events.length > 0 && (
                    <ul className="transfer-file-list">
                      {diagnostics.events.slice().reverse().map((event) => (
                        <li key={`${event.timestamp_ms}-${event.kind}-${event.code}`}>
                          <span className="transfer-file-name">{new Date(event.timestamp_ms).toLocaleString()} · {event.kind} · {event.code} · {event.detail}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {diagnosticsMessage && <p className="apply-notice" role="status">{diagnosticsMessage}</p>}
              {diagnosticsError && <p className="capability-pending" role="alert">{diagnosticsError}</p>}
            </section>
            {/* X10-159：原底部「隐私承诺」提示条移入上方功能说明知识库（kb-privacy）。 */}
          </section>
          )}
          </>
          ) : (
            <AssistantViewPage view={view} sections={assistantSections(view)} filter={viewFilter} />
          )}

        {RAIL_VIEWS.has(view) && (
        <section className="page-context" aria-label="当前页面说明">
          <h2 className="page-context-title">当前页面说明</h2>
          {/* X10-153：右栏按重构预览 1:1 复刻——情境右栏（ctx-block/ctx-note/ctx-dl），
              仅设备相关视图显示；数据全部接真实状态，无演示数据。
              原右栏的「设备状态/常用工具/APK 拖放/最近任务/安全边界」均已存在于主区
              （设备中心 Hero+设备卡、工具格、安装页拖放区、安全边界说明），故不重复。 */}
          {view === "connect" && (
            <>
              <section className="ctx-block">
                <h3>排查要点</h3>
                <p className="ctx-note">连接失败先看三点：数据线是否支持数据传输、USB 调试是否开启、手机上是否点过「始终允许」。</p>
              </section>
              <section className="ctx-block">
                <h3>替代方案</h3>
                <p className="ctx-note">插线无效时，可先走无线连接或配对码；两种都失败再考虑品牌排查指引。</p>
              </section>
            </>
          )}
          {view === "info" && (
            <section className="ctx-block">
              <h3>诊断快照</h3>
              {readyDevice ? (
                <p className="ctx-note">{displayLabels[readyDevice.serial] ?? readyDevice.label} · {connectionLabel(readyDevice) || "已授权"} · Android 设备</p>
              ) : (
                <p className="ctx-note">连接后，每次刷新会保存一条诊断快照。</p>
              )}
            </section>
          )}
          {view === "multi" && (
            <section className="ctx-block">
              <h3>多端操作边界</h3>
              <p className="ctx-note">每台设备使用各自的真实连接与镜像会话。截图按设备序列号命名；「结束全部」只停止本应用启动且仍可追踪的会话，不会操作其他设备上的应用数据。</p>
            </section>
          )}
          {view === "mirror" && (
            <>
              <section className="ctx-block">
                <h3>通道与画质</h3>
                <dl className="ctx-dl">
                  <div><dt>通道</dt><dd>{readyDevice ? connectionLabel(readyDevice) || "已授权" : "—"}</dd></div>
                  <div><dt>画质</dt><dd>{options.quality === "smooth" ? "流畅" : options.quality === "sharp" ? "高清" : "均衡"}</dd></div>
                  <div><dt>桌面模式</dt><dd>{options.desktop_mode ? "开启" : "关闭"}</dd></div>
                </dl>
              </section>
              <section className="ctx-block">
                <h3>保护内容</h3>
                <p className="ctx-note">受 Android 安全标志保护的应用（如支付页）画面将显示黑屏，画布左下角有常驻角标。</p>
              </section>
            </>
          )}
          {view === "present" && (
            <section className="ctx-block">
              <h3>演示边界</h3>
              <p className="ctx-note">画面全屏投到外部显示器；可开启手机麦克风采集、管理演示文稿并逐张投屏、在镜像窗口上叠加激光笔 / 白板标注，并把多台设备的镜像窗口按网格排列。窗口移动：macOS 需「辅助功能」权限，Linux 需 xdotool，Windows 无需额外配置（见演示指南），不伪装。</p>
            </section>
          )}
        </section>
        )}
        </div>
        </div>
      </div>

        {coverageOpen && (
          <div className="session-dialog-mask" onClick={(event) => { if (event.target === event.currentTarget) setCoverageOpen(false); }}>
            <section className="session-dialog coverage-dialog" role="dialog" aria-modal="true" aria-labelledby="coverage-title">
              <header className="session-dialog-head">
                <div><h2 id="coverage-title">功能覆盖索引</h2><p>从实际页面元数据生成；点击条目直达。这里不包含原型中尚未实现的建议新增能力。</p></div>
                <span className="spacer" />
                <button type="button" className="icon-btn" aria-label="关闭功能覆盖索引" onClick={() => setCoverageOpen(false)}>×</button>
              </header>
              <div className="coverage-body">
                <input className="input coverage-search" value={coverageQuery} onChange={(event) => setCoverageQuery(event.target.value)} placeholder="搜索页面、说明或设置分组" aria-label="搜索功能覆盖" autoFocus />
                <div className="coverage-grid">
                  {(Object.keys(ASSISTANT_VIEWS) as AssistantViewKey[]).filter((key) => key !== "mirror" && !HIDDEN_ASSISTANT_VIEWS.has(key) && `${ASSISTANT_VIEWS[key].title} ${ASSISTANT_VIEWS[key].subtitle}`.toLowerCase().includes(coverageQuery.trim().toLowerCase())).map((key) => (
                    <button type="button" key={key} className="coverage-item" onClick={() => { setCoverageOpen(false); openView(key); }}>
                      <span className="ic" aria-hidden="true">{assistantViewIcons[key]}</span>
                      <span><strong>{ASSISTANT_VIEWS[key].title}</strong><small>{ASSISTANT_VIEWS[key].subtitle}</small></span>
                      <span className="coverage-go">→</span>
                    </button>
                  ))}
                  {SETTINGS_GROUPS.filter((group) => `${group.label} ${group.note}`.toLowerCase().includes(coverageQuery.trim().toLowerCase())).map((group) => (
                    <button type="button" key={group.key} className="coverage-item" onClick={() => { setCoverageOpen(false); setSettingsGroup(group.key); openView("settings"); }}>
                      <span className="ic" aria-hidden="true"><NavIcon d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.09A1.7 1.7 0 0 0 8.5 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.6-1H3v-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6V3h4v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9a1.7 1.7 0 0 0 1.6 1h.09v4H21a1.7 1.7 0 0 0-1.6 1Z" /></span>
                      <span><strong>设置 · {group.label}</strong><small>{group.note}；镜像参数与每设备桌面模式均在此配置</small></span>
                      <span className="coverage-go">→</span>
                    </button>
                  ))}
                </div>
                <div className="coverage-runtime"><strong>会话控制</strong><span>开始/结束、截图录制、手机按键、窗口和虚拟屏恢复动作，从顶栏「会话控制」进入。</span><button type="button" className="btn btn-secondary btn-sm" onClick={() => { setCoverageOpen(false); openView("mirror"); }}>打开会话控制</button></div>
              </div>
            </section>
          </div>
        )}

        {sessionDialogOpen && (
          <div className="session-dialog-mask" onClick={(event) => { if (event.target === event.currentTarget) setSessionDialogOpen(false); }}>
            <section ref={sessionDialogRef} className="session-dialog" role="dialog" aria-modal="true" aria-labelledby="session-dialog-title">
              <header className="session-dialog-head">
                <div><h2 id="session-dialog-title">会话控制</h2><p>运行时操作集中在这里；关闭窗口不会结束镜像。画质、声音和虚拟屏参数请前往设置。</p></div>
                <span className="spacer" />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSettingsGroup("mirror"); setSessionDialogOpen(false); openView("settings"); }}>镜像设置</button>
                <button type="button" className="icon-btn" aria-label="关闭会话控制" onClick={() => setSessionDialogOpen(false)}>×</button>
              </header>
              <div className="session-dialog-body">
                <AssistantViewPage view="mirror" sections={assistantSections("mirror")} filter="" />
              </div>
            </section>
          </div>
        )}

        {/* ⌘K 命令面板：19 个跳页 + 7 个真实动作；无设备的动作跳连接页（如实降级）。 */}
        {cmdkOpen && (
          <div className="cmdk-mask" onClick={(event) => { if (event.target === event.currentTarget) setCmdkOpen(false); }}>
            <div
              className="cmdk"
              role="dialog"
              aria-modal="true"
              aria-label="命令面板"
              onKeyDown={(event) => {
                // X10-218：焦点落在列表项按钮上时 Esc 也能关闭（输入框自身已有同名处理）。
                if (event.key === "Escape") { event.preventDefault(); setCmdkOpen(false); }
              }}
            >
              <input
                className="cmdk-input"
                type="text"
                autoFocus
                role="combobox"
                aria-expanded="true"
                aria-controls="cmdk-listbox"
                placeholder="输入功能名或动作…"
                value={cmdkQuery}
                onChange={(event) => { setCmdkQuery(event.target.value); setCmdkIndex(0); }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") { event.preventDefault(); setCmdkIndex((i) => Math.min(i + 1, cmdkResults.length - 1)); }
                  else if (event.key === "ArrowUp") { event.preventDefault(); setCmdkIndex((i) => Math.max(i - 1, 0)); }
                  else if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); cmdkResults[cmdkIndex]?.run(); setCmdkOpen(false); }
                  else if (event.key === "Escape") { event.preventDefault(); setCmdkOpen(false); }
                }}
              />
              <ul className="cmdk-list" id="cmdk-listbox" role="listbox" aria-label="命令列表">
                {cmdkResults.length === 0 && <li className="cmdk-empty">没有匹配「{cmdkQuery}」的命令</li>}
                {cmdkResults.map((command, index) => (
                  <li key={command.id} role="option" aria-selected={index === cmdkIndex}>
                    <button
                      type="button"
                      className="cmdk-item"
                      onMouseEnter={() => setCmdkIndex(index)}
                      onClick={() => { command.run(); setCmdkOpen(false); }}
                    >
                      <span className="cmdk-icon" aria-hidden="true">{command.icon}</span>
                      {command.label}
                      <small>{command.hint}</small>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="cmdk-foot" aria-hidden="true">
                <span><kbd><Glyph name="arrow-up" /><Glyph name="arrow-down" /></kbd> 选择</span>
                <span><kbd>回车</kbd> 执行</span>
                <span><kbd>Esc</kbd> 关闭</span>
                <span style={{ marginInlineStart: "auto" }}>本地处理 · 无遥测</span>
              </div>
            </div>
          </div>
        )}

        {/* X10-218：统一确认对话框（卸载应用 / 删除手机文件 / 文件管理删除）。
            遮罩点击、Esc、「取消」都视为放弃；破坏性动作用 danger 主按钮。 */}
        {confirmDialog && (
          <div
            className="confirm-mask"
            onClick={(event) => { if (event.target === event.currentTarget) closeConfirm(false); }}
          >
            <div className="confirm-dialog" role="dialog" aria-modal="true" aria-label={confirmDialog.title}>
              <h3>{confirmDialog.title}</h3>
              <p>{confirmDialog.message}</p>
              <div className="confirm-actions">
                <button type="button" ref={confirmCancelRef} className="secondary-button" onClick={() => closeConfirm(false)}>
                  {confirmDialog.cancelLabel}
                </button>
                <button
                  type="button"
                  className={`primary-button${confirmDialog.danger ? " confirm-danger" : ""}`}
                  onClick={() => closeConfirm(true)}
                >
                  {confirmDialog.confirmLabel}
                </button>
              </div>
            </div>
          </div>
        )}

        <footer className="statusbar">
          <span className={`status-dot ${readyDevice ? "ready" : sessionActive ? "ready" : "idle"}`} aria-hidden="true" />
          <span>{currentDeviceLabel ?? topbarStatus}</span>
          <span className="statusbar-sep" aria-hidden="true">|</span>
          <span>scrcpy 4.1 · 固定哈希</span>
          <span className="statusbar-spacer" />
          <span>本地连接 · 无云中继</span>
          <span className="statusbar-sep" aria-hidden="true">|</span>
          <span>版本 {appVersion || "—"}</span>
        </footer>
        {galleryLightbox && (
          <div className="gallery-lightbox" role="dialog" aria-modal="true" aria-label={galleryLightbox.name} onClick={() => setGalleryLightbox(null)}>
            <div className="gallery-lightbox-panel" onClick={(event) => event.stopPropagation()}>
              <div className="card-head">
                <h3 className="card-title">{galleryLightbox.name}</h3>
                <span className="spacer" />
                <button type="button" ref={lightboxCloseRef} className="btn btn-secondary btn-sm" onClick={() => setGalleryLightbox(null)}>关闭</button>
              </div>
              <img
                src={galleryLightbox.src}
                alt={galleryLightbox.name}
                onError={(event) => { (event.currentTarget as HTMLImageElement).src = GALLERY_PLACEHOLDER_SVG; }}
              />
            </div>
          </div>
        )}
    </div>
  );
}

export default App;

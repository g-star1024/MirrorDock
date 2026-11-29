/**
 * MirrorDock 运行日志（X10-175）
 *
 * 把前端诊断打点落到本机日志文件（`app_data_dir/logs/mirrordock.log`），
 * 供设置中心「运行日志」导出，用于定位「某功能在特定时序失效」类问题
 * （不猜、不依赖真机现场复现）。
 *
 * 采集范围（白名单，绝不采集用户数据）：
 * - `console.error` / `console.warn` 的调用（应用自身报错/告警）
 * - `window.onerror` / `unhandledrejection`（未捕获异常）
 * - 应用显式调用的结构化打点（i18n 桥接耗时、视图切换、关键生命周期）
 *
 * 隐私红线（AGENTS.md）：屏幕帧、剪贴板、输入口令、访问令牌一律不落盘。
 * 这里做**敏感词过滤**——命中即丢弃该条，绝不把用户数据写进日志。
 */
import { invoke } from "@tauri-apps/api/core";

export type LogLevel = "error" | "warn" | "info" | "debug";

// 敏感词：命中即整条丢弃（小写匹配）。只做保守白名单外的黑名单，
// 覆盖口令/令牌/私钥/剪贴板/屏幕帧等最危险类别。
const SENSITIVE = [
  "password",
  "passwd",
  "api_key",
  "apikey",
  "access_token",
  "private key",
  "begin rsa",
  "begin ec",
  "clipboard",
  "screenshot",
  "screen frame",
  "screen_frame",
];

const MAX_LEN = 4000; // 单条上限
const MIN_INTERVAL_MS = 1000; // 同内容去重窗口
const MAX_PER_SEC = 8; // 全局限流（防止高频打点刷爆文件）

const lastSent = new Map<string, number>();
let bucketStart = 0;
let bucketCount = 0;

/** 敏感内容命中即返回 true（该条丢弃）。 */
export function isSensitiveLog(text: string): boolean {
  const lower = text.toLowerCase();
  return SENSITIVE.some((needle) => lower.includes(needle));
}

/** 把 console/异常参数序列化为单行文本。 */
export function formatLogArgs(args: unknown[]): string {
  try {
    return args
      .map((arg) => {
        if (typeof arg === "string") return arg;
        if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ""}`;
        try {
          const json = JSON.stringify(arg);
          return json === undefined ? String(arg) : json;
        } catch {
          return String(arg);
        }
      })
      .join(" ");
  } catch {
    return "unserializable";
  }
}

/**
 * 打点：节流 + 敏感过滤 + 长度截断，异步尽力而为，绝不抛错。
 * 在非 Tauri 环境（测试）调用会静默失败。
 */
export function logEvent(level: LogLevel, message: string): void {
  try {
    if (!message) return;
    const text = message.length > MAX_LEN ? `${message.slice(0, MAX_LEN)}…` : message;
    if (isSensitiveLog(text)) return;

    const now = Date.now();
    const last = lastSent.get(text) ?? 0;
    if (now - last < MIN_INTERVAL_MS) return;
    if (now - bucketStart >= 1000) {
      bucketStart = now;
      bucketCount = 0;
    }
    if (bucketCount >= MAX_PER_SEC) return;
    bucketCount++;
    lastSent.set(text, now);

    const ts = new Date().toISOString();
    void invoke("log_event", { ts, level, message: text }).catch(() => {
      /* 打点失败静默：日志丢了不挡业务 */
    });
  } catch {
    /* 打点失败静默 */
  }
}

/**
 * 初始化全局错误采集：劫持 console.error/warn + 未捕获错误。
 * 在应用入口（main.tsx）调用一次；非 Tauri 环境（测试）静默。
 */
export function initRuntimeLogging(): void {
  try {
    if (typeof window === "undefined") return;
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.error = (...args: unknown[]) => {
      logEvent("error", formatLogArgs(args));
      origError(...args);
    };
    console.warn = (...args: unknown[]) => {
      logEvent("warn", formatLogArgs(args));
      origWarn(...args);
    };
    window.addEventListener("error", (event) => {
      logEvent(
        "error",
        `window.onerror: ${event.message} @ ${event.filename}:${event.lineno}:${event.colno}\n${event.error instanceof Error ? event.error.stack ?? "" : ""}`,
      );
    });
    window.addEventListener("unhandledrejection", (event) => {
      const reason: unknown = event.reason;
      const text =
        reason instanceof Error
          ? `${reason.name}: ${reason.message}\n${reason.stack ?? ""}`
          : String(reason);
      logEvent("error", `unhandledrejection: ${text}`);
    });
  } catch {
    /* 已有采集则跳过 */
  }
}

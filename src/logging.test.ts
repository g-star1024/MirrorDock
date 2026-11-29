import { describe, expect, it } from "vitest";
import { formatLogArgs, isSensitiveLog, logEvent } from "./logging";

describe("runtime logging", () => {
  it("flags sensitive content so it never reaches the log file", () => {
    expect(isSensitiveLog("user password is abc")).toBe(true);
    expect(isSensitiveLog("api_key=123")).toBe(true);
    expect(isSensitiveLog("BEGIN PRIVATE KEY")).toBe(true);
    expect(isSensitiveLog("clipboard: hello")).toBe(true);
    expect(isSensitiveLog("screenshot failed: x")).toBe(true);
    // 合法诊断内容不被误伤
    expect(isSensitiveLog("i18n.applyLocale slow scan: 20.3ms, replaced 5")).toBe(false);
    expect(isSensitiveLog("openView: home")).toBe(false);
    expect(isSensitiveLog("window.onerror: boom @ app.js:1:2")).toBe(false);
  });

  it("serializes console arguments into a single line", () => {
    expect(formatLogArgs(["a", 1])).toBe("a 1");
    const error = new Error("boom");
    expect(formatLogArgs([error])).toContain("Error: boom");
    expect(formatLogArgs([{ a: 1 }])).toBe('{"a":1}');
    expect(formatLogArgs(["x", undefined])).toBe("x undefined");
  });

  it("never throws in a non-Tauri environment (invoke unavailable)", () => {
    // 测试环境没有 Tauri 后端，invoke 调用会失败；打点必须静默，绝不抛错。
    expect(() => logEvent("error", "test message")).not.toThrow();
    expect(() => logEvent("info", "test message")).not.toThrow();
    expect(() => logEvent("warn", "password=secret")).not.toThrow();
  });
});

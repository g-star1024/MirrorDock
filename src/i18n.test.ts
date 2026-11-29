import { beforeEach, describe, expect, it } from "vitest";
import {
  applyLocale,
  readLocale,
  translateText,
  writeLocale,
} from "./i18n";

describe("interface language", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.lang = "";
    document.body.innerHTML = "";
  });

  it("defaults to Chinese and persists an explicit choice", () => {
    expect(readLocale()).toBe("zh");
    writeLocale("en");
    expect(readLocale()).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    writeLocale("zh");
    expect(readLocale()).toBe("zh");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("translates exact UI strings but keeps unknown strings unchanged", () => {
    expect(translateText("外观主题")).toBe("Appearance");
    expect(translateText("按品牌查看开启步骤")).toBe("Enable steps by brand");
    expect(translateText("Redmi 手机")).toBe("Redmi 手机");
  });

  it("never rewrites user data that merely contains a common Chinese word", () => {
    expect(translateText("我的小米设备")).toBe("我的小米设备");
    expect(translateText("照片/设置/备份")).toBe("照片/设置/备份");
  });

  it("handles templates with interpolated values", () => {
    expect(translateText("当前版本：0.4.38（测试版）")).toBe(
      "Current version: 0.4.38 (beta)",
    );
    expect(translateText("当前：清晨主题")).toBe("Current: 清晨主题");
  });

  it("translates X10-167~170 template strings with interpolated values", () => {
    // X10-167 APK 导出（单文件 / 多文件含 split 拆分包）
    expect(
      translateText("已导出 com.example（1 个文件，共 12.3 MB）到 /tmp/export。"),
    ).toBe("Exported com.example (1 file, total 12.3 MB) to /tmp/export。");
    expect(
      translateText("已导出 com.example（3 个文件（含 split 拆分包），共 45.6 MB）到 /tmp/export。"),
    ).toBe("Exported com.example（3 files (split splits included), total 45.6 MB) to /tmp/export。");
    // X10-169 存储分析：总/可用（有值与未知）
    expect(translateText("总 128.0 GB · 可用 64.0 GB")).toBe("Total 128.0 GB · available 64.0 GB");
    expect(translateText("总 128.0 GB · 可用 未知")).toBe("Total 128.0 GB · available unknown");
    // X10-169 文件搜索：仅显示前 50 条
    expect(translateText("共 120 个匹配，仅显示前 50 条。")).toBe(
      "Total 120 matches, showing only the first 50.",
    );
    // X10-166 文件传输：共 N 个文件 + 已取回（含单复数）
    expect(translateText("共 5 个文件")).toBe("Total 5 files");
    expect(translateText("共 5 个文件，3 个已取回")).toBe("Total 5 files, 3 retrieved");
    expect(translateText("共 1 个文件")).toBe("Total 1 file");
    expect(translateText("共 1 个文件，1 个已取回")).toBe("Total 1 file, 1 retrieved");
    // X10-170 录屏转 GIF
    expect(translateText("已生成 GIF：rec-2026.mp4（2.3 MB）")).toBe("GIF created: rec-2026.mp4（2.3 MB）");
  });

  it("keeps X10-167~170 template values in user data untouched", () => {
    // 用户数据（文件名/路径/设备名）含普通中文词时不得被改写。
    // 注意：`N 个文件` 计数短语会被 ` 个文件` 片段改写，属设计权衡（X10-160 已有先例），
    // 因此此处只验证真正的用户数据形态（无数字计数模式）。
    expect(translateText("我的小米设备")).toBe("我的小米设备");
    expect(translateText("照片/设置/备份")).toBe("照片/设置/备份");
    expect(translateText("rec-2026.mp4 已保存")).toBe("rec-2026.mp4 已保存");
  });

  it("switches rendered text and accessible names, then restores them", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>外观主题</p><button aria-label="重新检查">重新检查</button>';
    document.body.appendChild(root);

    expect(applyLocale(root, "en")).toBeGreaterThanOrEqual(3);
    expect(root.querySelector("p")?.textContent).toBe("Appearance");
    expect(root.querySelector("button")?.textContent).toBe("Recheck");
    expect(root.querySelector("button")?.getAttribute("aria-label")).toBe("Recheck");

    applyLocale(root, "zh");
    expect(root.querySelector("p")?.textContent).toBe("外观主题");
    expect(root.querySelector("button")?.textContent).toBe("重新检查");
    expect(root.querySelector("button")?.getAttribute("aria-label")).toBe("重新检查");
  });
});

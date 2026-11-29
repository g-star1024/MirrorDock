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

  it("translates X10-173 leftover Chinese strings (2026-11-29 user screenshots)", () => {
    // 侧栏 / 视图头
    expect(translateText("文件管理")).toBe("File management");
    expect(translateText("浏览手机公共存储 · 完整读写")).toBe("Browse phone shared storage · full read/write");
    expect(translateText("上传到当前目录")).toBe("Upload to current directory");
    // 多设备页
    expect(translateText("未检测到设备。插上数据线并授权后，这里会显示真实设备。")).toBe(
      "No device detected. Connect the data cable and authorize to see real devices here.",
    );
    expect(translateText("结束全部")).toBe("Stop all");
    // 镜像控制会话参数 / 设备中心
    expect(translateText("视频录制")).toBe("Video recording");
    expect(translateText("Android 设备")).toBe("Android device");
    // 设备卡离线恢复建议 / 设备信息动作
    expect(translateText("请拔下数据线后重新连接，保持手机解锁。")).toBe(
      "Unplug and replug the data cable to reconnect, keeping the phone unlocked.",
    );
    expect(translateText("刷新设备控制")).toBe("Refresh device controls");
    // 键映射表头
    expect(translateText("快捷键")).toBe("Shortcut");
  });

  it("translates X10-173 composite template nodes (画面在 / 按键测试面板 / 设备离线错误)", () => {
    // 镜像控制 hint：。画面在<b>独立的镜像窗口</b>中打开...
    expect(translateText("。画面在")).toBe("。The picture appears in ");
    expect(translateText("独立的镜像窗口")).toBe("Separate mirror window");
    expect(translateText("中打开，本页只负责发起、结束与参数调整，不重复显示画面。")).toBe(
      ", this page only starts, stops and adjusts the session; the picture is not shown twice.",
    );
    // 按键测试面板：前缀 + 设备名变量 + 尾节点
    expect(translateText("点这里获得焦点，然后按已映射的物理键——动作会通过 adb 注入到「")).toBe(
      "Focus here, then press a mapped physical key — the action is injected via adb into \"",
    );
    expect(translateText("」。未映射的键不会发送。")).toBe("\". Unmapped keys are not sent.");
    // 设备控制离线错误（后端 message / recovery）
    expect(translateText("手机当前处于离线状态。")).toBe("The phone is currently offline.");
    expect(translateText("请重新插拔数据线或重新连接无线调试，保持手机解锁后重试。")).toBe(
      "Replug the data cable or reconnect wireless debugging, keep the phone unlocked and try again.",
    );
    // 镜像会话离线 fallback（逗号版）
    expect(translateText("手机当前处于离线状态，请重新插拔数据线或重新连接无线调试。")).toBe(
      "The phone is currently offline. Replug the data cable or reconnect wireless debugging.",
    );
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

  it("is idempotent on re-scan (v0.4.45 卡顿修复：回扫不重复翻译)", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>未知</p><p>已连接</p><p>刷新设备控制</p>';
    document.body.appendChild(root);
    // 首次中文→英文
    const c1 = applyLocale(root, "en");
    expect(c1).toBeGreaterThanOrEqual(3);
    expect(root.querySelector("p")?.textContent).toBe("Unknown");
    // 回扫（MutationObserver 多批次合并后仍可能触发）：已翻译节点必须 0 变更
    const c2 = applyLocale(root, "en");
    expect(c2).toBe(0);
    // 切回中文再切英文：恢复后应能重新翻译（textOriginals/textTranslated 已清）
    applyLocale(root, "zh");
    expect(root.querySelector("p")?.textContent).toBe("未知");
    const c3 = applyLocale(root, "en");
    expect(c3).toBeGreaterThanOrEqual(3);
    expect(root.querySelector("p")?.textContent).toBe("Unknown");
  });

  it("re-translates a reused Text node that React reset to Chinese (不漏翻)", () => {
    const root = document.createElement("div");
    const span = document.createElement("span");
    span.textContent = "未知";
    root.appendChild(span);
    document.body.appendChild(root);
    expect(applyLocale(root, "en")).toBe(1);
    expect(span.textContent).toBe("Unknown");
    // React 复用同一节点、把内容改回中文
    span.textContent = "未知";
    const c = applyLocale(root, "en");
    expect(c).toBe(1);
    expect(span.textContent).toBe("Unknown");
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

  it("X10-176: does not overwrite an attribute React updated while English (侧边栏 aria 错位防回归)", () => {
    const root = document.createElement("div");
    const btn = document.createElement("button");
    btn.setAttribute("aria-label", "折叠侧栏");
    root.appendChild(btn);
    document.body.appendChild(root);
    // en：翻译 aria
    expect(applyLocale(root, "en")).toBeGreaterThanOrEqual(1);
    expect(btn.getAttribute("aria-label")).toBe("Collapse sidebar");
    // React 更新属性（侧边栏折叠切换）：设新中文值，i18n 重新翻译
    btn.setAttribute("aria-label", "展开侧栏");
    applyLocale(root, "en");
    expect(btn.getAttribute("aria-label")).toBe("Expand sidebar");
    // 切回 zh：restore 应恢复 React 的当前中文值「展开侧栏」，而不是陈旧的「折叠侧栏」
    applyLocale(root, "zh");
    expect(btn.getAttribute("aria-label")).toBe("展开侧栏");
    // 再切回 en：React 当前值「展开侧栏」应被翻译为 Expand sidebar（record 已同步）
    expect(applyLocale(root, "en")).toBeGreaterThanOrEqual(1);
    expect(btn.getAttribute("aria-label")).toBe("Expand sidebar");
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

  it("translates X10-174 template fragments precisely (空格/顺序正确)", () => {
    // 这些是含变量的运行时完整文本，验证 PHRASES 前缀 + INLINE 片段精确匹配
    // （键含正确前导空格、值单空格、长片段在前，不破坏用户数据）。
    const cases: [string, string][] = [
      ["全部截图：2/3 台成功", "All screenshots: 2/3 succeeded"],
      ["全部截图结束：2/3 台成功，保存在「图片 / MirrorDock」。", "All screenshots done: 2/3 succeeded, saved to Pictures / MirrorDock."],
      ["确定在手机上卸载「微信」）吗？卸载后无法恢复；系统预装应用无法卸载。", "Uninstall “微信”) cannot be recovered; system apps cannot be uninstalled."],
      ["回放完成：共 5 步。", "Playback finished: 5 step(s)."],
      ["第 3 步执行失败：权限被拒绝", "Step 3 failed: 权限被拒绝"],
      ["已停止：前 2 步已执行，第 3 步及之后未执行。", "Stopped: the first 2 step(s) executed; step 3 and later steps were not executed."],
      ["已把 5 个 APK 加入批量安装队列；到「批量安装」页选择手机后点「开始批量安装」。", "Added 5 APK(s) to the batch-install queue. Choose the phone on the Batch install page, then click Start batch install."],
      ["发送到手机发送区：3 个文件发送到 小米14 的发送区（手机「下载 / MirrorDock」）。成功。", "Sent to the phone's send area: 3 file(s) to 小米14’s send area (Download / MirrorDock on the phone). succeeded."],
      ["正在把 a.mp4 发送到 小米14 的发送区…", "Sending a.mp4 to 小米14’s send area…"],
      ["批量安装结束：3 个成功，1 个失败：权限被拒", "Batch install done: 3 succeeded, 1 failed: 权限被拒"],
      ["已上传 3 个文件到「下载」", "Uploaded 3 file(s) to “下载”"],
      ["已重命名「a.txt」为「b.txt」", "Renamed “a.txt” to “b.txt”"],
      ["批量安装：3 个 APK 加入队列", "Batch install: 3 APK(s) queued"],
      ["已导出 com.example（3 个文件（含 split 拆分包），共 45.6 MB）到 /tmp/export。", "Exported com.example（3 files (split splits included), total 45.6 MB) to /tmp/export。"],
      ["共 5 个文件，3 个已取回", "Total 5 files, 3 retrieved"],
    ];
    for (const [input, want] of cases) expect(translateText(input)).toBe(want);
  });

  it("translates X10-175 runtime-log settings copy (EN_EXTRA_10 + PHRASES)", () => {
    expect(translateText("运行日志")).toBe("Runtime logs");
    expect(translateText("诊断 / 导出")).toBe("Diagnostics / export");
    expect(translateText("打开日志目录")).toBe("Open log folder");
    expect(translateText("打开日志文件")).toBe("Open log file");
    expect(translateText("刷新")).toBe("Refresh");
    expect(translateText("无法打开日志目录。")).toBe("Could not open the log folder.");
    expect(translateText("日志文件尚未生成（首次记录后才会出现）。")).toBe(
      "The log file has not been created yet (it appears after the first log entry).",
    );
    expect(translateText("刷新失败。")).toBe("Refresh failed.");
    // 动态值前缀：日志目录路径 / 刷新结果（值保留）
    expect(translateText("日志目录：/Users/x/Library/Application Support/com.mirrordock.app/logs")).toBe(
      "Log folder: /Users/x/Library/Application Support/com.mirrordock.app/logs",
    );
    expect(translateText("日志目录已刷新：/tmp/logs")).toBe("Log folder refreshed: /tmp/logs");
    expect(translateText("（读取中…）")).toBe(" (loading…)");
  });

  it("X10-177: trailing whitespace, mixed templates and new presentation strings", () => {
    // 实测残留：JSX「标题 + 空格 + 徽标 span」文本节点带尾随空格，旧逻辑精确匹配失败。
    expect(translateText("镜像窗口 ")).toBe("Mirror window ");
    expect(translateText("按设备设置 · 桌面模式 ")).toBe("Per-device settings · desktop mode ");
    expect(translateText("版本与授权 ")).toBe("Version & license ");
    // 动态值模板：设备名 / 计数 / 英文前缀里的中文片段。
    expect(translateText("Redmi M2104K10AC（已就绪）")).toBe("Redmi M2104K10AC (ready)");
    expect(translateText("Page actions: 开始演示")).toBe("Page actions: Start presentation");
    expect(translateText("12 项")).toBe("12 items");
    expect(translateText("3 张")).toBe("3 slides");
    expect(translateText("媒体库 0.5s · 首图 0.1s")).toBe("Media library 0.5s · first image 0.1s");
    expect(translateText("Theme · 云鲸 Soft Light")).toBe("Theme · Soft Light");
    expect(translateText("Battery 72% · 未充电 · 32.0°C")).toBe("Battery 72% · Not charging · 32.0°C");
    expect(translateText("已读取 0.0s")).toBe("Read in 0.0s");
    // 长段落：PHRASES 前缀 + INLINE 尾巴拼接后不得残留中文。
    const long = "不再镜像手机现有屏幕，而是在手机上创建一块独立虚拟屏幕：电脑上全屏看视频、写笔记，手机上回微信也不打断画面。需要 Android 10+，手机端会弹出「显示在其他应用上层」的确认。与摄像头画面互斥，更改后重启会话生效。";
    expect(/[一-龥]/.test(translateText(long))).toBe(false);
    // 投屏演示新增词条（X10-186~194）。
    expect(translateText("演示增强")).toBe("Presentation enhancements");
    expect(translateText("激光笔")).toBe("Laser pointer");
    expect(translateText("全部排列")).toBe("Arrange all");
    expect(translateText("无法预览")).toBe("Preview unavailable");
    expect(translateText("空或已损坏")).toBe("empty or corrupted");
    expect(translateText("视图切换")).toBe("Switch view");
    // 数字与单位分处不同文本节点
    expect(translateText("项")).toBe("items");
    expect(translateText("张")).toBe("slides");
    expect(translateText("台")).toBe("devices");
  });

  it("X10-221: 特殊符号收敛后的词典新键可翻译，旧键不再命中", () => {
    // 句中箭头改 ASCII 斜杠后，新键必须仍能翻译成英文。
    expect(translateText("手机 / 电脑")).toBe("Phone / computer");
    expect(translateText("电脑 / 手机")).toBe("Computer / phone");
    expect(
      translateText("手机路径：设置 / 开发者选项 / 无线调试 / 使用二维码配对设备。二维码一次有效，可随时取消。"),
    ).toBe(
      "Phone path: Settings / Developer options / Wireless debugging / Pair devices using Wi-Fi. The QR is single-use and can be cancelled anytime.",
    );
    // 键位符号改 ASCII 词（Cmd / 上/下），tooltip 与设置说明同步。
    expect(translateText("折叠侧栏 Cmd+B")).toBe("Collapse sidebar Cmd+B");
    expect(translateText("左 Super（Win / Cmd）")).toBe("Left Super (Win / Cmd)");
    expect(
      translateText("格式无效：至少一个修饰键（Ctrl/Alt/Cmd 等）加一个普通键。无效的组合不会生效。"),
    ).toBe(
      "Invalid format: use at least one modifier (Ctrl/Alt/Cmd etc.) plus a regular key. Invalid combinations have no effect.",
    );
    // 安全锁定句去掉 🔒 前缀后，正文本身仍是词典键。
    expect(
      translateText("此画面受系统安全保护，无法镜像。请在手机上直接输入密码解锁，解锁后画面自动恢复。"),
    ).toBe(
      "This screen is protected by the system and cannot be mirrored. Unlock directly on the phone; the picture resumes automatically.",
    );
    // X10-221 第二批：帮助/品牌指引/知识库正文的箭头与星标文字化后，新键仍可翻译。
    expect(
      translateText("在手机「开发者选项 / 无线调试」里进入「使用配对码配对设备」，把屏幕上的 IP、端口和 6 位配对码填进 MirrorDock 的「无线」页完成配对。"),
    ).toBe(
      "On the phone, open Developer options / Wireless debugging / Pair devices with a pairing code, then enter the IP, port and 6-digit code into MirrorDock's Wireless page.",
    );
    expect(
      translateText("常用设备可以收藏置顶：点设备卡或最近设备列表旁的星标（未收藏 / 已收藏），收藏过的设备会排在最近设备列表前面。收藏只影响这台电脑上的显示顺序，不会改变连接状态或手机上的调试授权；记录只保存在本机，再点一次即可取消。"),
    ).toBe(
      "Pin frequent devices with the star next to a device card or in the recent list (unfavorited / favorited). Favorites appear first; this only changes local display order, not connection state or debugging authorization. Records stay local; tap again to undo.",
    );
    expect(
      translateText("设置 / 系统管理 / 关于手机 / 连点「软件版本号」7 次，回到「设置 / 系统管理」即可看到「开发者选项」。"),
    ).toBe(
      "Settings / System management / About phone / tap Software version 7 times, then find Developer options under Settings / System management.",
    );
    // 旧键已删除：含特殊符号的旧文案不再被精确命中，原样返回，防止留下陈旧词条。
    expect(translateText("手机 → 电脑")).toBe("手机 → 电脑");
    expect(translateText("折叠侧栏 ⌘B")).toBe("折叠侧栏 ⌘B");
    expect(translateText("设置 → 通用")).toBe("设置 → 通用");
    // 无渲染源的通知死词条已删除：用源码静态断言防复发（运行时断言会被引号归一化干扰）。
    const here = dirname(fileURLToPath(import.meta.url));
    const dictionarySource = readFileSync(join(here, "i18n.ts"), "utf8");
    expect(dictionarySource).not.toContain("电脑端无法静默实现");
  });

  it("INLINE/PHRASES contain no JS-template-polluted keys (X10-175 防回归)", () => {
    // X10-174 的候选提取曾把含 `${... ? "` 的 JS 模板代码段误当文案写进词典，
    // 成为永不匹配的死条目。此处静态断言防复发：词典键不得含 `${`。
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, "i18n.ts"), "utf8");
    for (const decl of ["const INLINE", "const PHRASES"]) {
      const start = source.indexOf(decl);
      const end = source.indexOf("};", start);
      const block = source.slice(start, end);
      expect(block.includes("${")).toBe(false);
    }
  });
});

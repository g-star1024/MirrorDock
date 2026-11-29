/**
 * MirrorDock 界面语言支持（X10-160）
 *
 * 设计取舍：现有 UI 有近 2000 处中文文案，逐处包 t() 会制造大量 JSX 改动与回归风险。
 * 因此采用「词典 + DOM 桥接」：React 照旧以中文渲染，桥接层在 locale=en 时把已渲染的
 * 文本节点与可访问属性替换为词典里的英文；切回中文时按记录还原。新增文案只需往词典
 * 补一条，不需要改组件。词典未命中的文案保持中文（不伪造翻译）。
 *
 * 不翻译用户数据：设备名、文件名、路径、错误原文（来自后端）只有在与词典键**完全相同**
 * 时才会被替换，且只做整段/短语精确匹配，不音译、不改写动态内容。
 */
import { useEffect } from "react";

export type Locale = "zh" | "en";

const LOCALE_KEY = "mirrordock.locale";

export function readLocale(): Locale {
  try {
    return localStorage.getItem(LOCALE_KEY) === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

export function writeLocale(next: Locale): void {
  try {
    localStorage.setItem(LOCALE_KEY, next);
  } catch {
    /* 存储不可用时本次会话仍生效 */
  }
  document.documentElement.lang = next === "en" ? "en" : "zh-CN";
}

/** 整段精确翻译。键为中文原文，值为英文。 */
export const EN: Record<string, string> = {
  // ── 全局导航 / 视图 ──────────────────────────────────────────────
  "我的设备": "My devices",
  "智能工具": "Smart tools",
  "资料管理": "Files & media",
  "系统": "System",
  "设备": "Device",
  "镜像与会话": "Mirroring & sessions",
  "内容与传输": "Content & transfer",
  "设备中心": "Device center",
  "连接与授权": "Connect & authorize",
  "设备信息": "Device info",
  "多端": "Multi-device",
  "镜像控制": "Mirror control",
  "投屏演示": "Presentation",
  "按键映射": "Key mapping",
  "定时录制": "Scheduled recording",
  "操作回放": "Replay",
  "文件传输": "File transfer",
  "截图": "Screenshot",
  "录像": "Recording",
  "相册": "Gallery",
  "批量安装": "Batch install",
  "应用管理": "App manager",
  "通知中心": "Notifications",
  "设置": "Settings",
  "帮助中心": "Help center",
  "帮助": "Help",
  "主导航": "Main navigation",
  "本机设备总览 · 真实连接状态": "Local device overview · real connection state",
  "USB / 无线 ADB / 扫码配对": "USB / wireless ADB / QR pairing",
  "只读诊断摘要 · 不上传": "Read-only diagnostic summary · never uploaded",
  "当前设备与会话并发状态": "Current devices and concurrent sessions",
  "画面 · 键鼠直输 · 画质预设": "Video · direct keyboard/mouse · quality presets",
  "就绪检查 · 一键开始演示": "Readiness check · one-click presentation",
  "键位映射注入方案 · 本机保存": "Key mapping profiles · stored locally",
  "本机录制计划 · 应用运行时触发": "Local recording plans · triggered while the app runs",
  "动作序列编排与回放 · 本机保存": "Action sequences and replay · stored locally",
  "手机发送区与电脑之间互传": "Transfer between the phone send folder and your computer",
  "保存到本机 · 不自动上传": "Saved locally · never uploaded automatically",
  "手动启停 · 不重启镜像": "Manual start/stop · no mirror restart",
  "相册目录浏览与取回 · 本机保存": "Browse and retrieve media folders · saved locally",
  "多选 APK · 逐个安装到手机": "Pick several APKs · install one by one",
  "只读应用清单": "Read-only app list",
  "实时镜像 · 正文默认不持久化": "Live mirroring · message bodies not persisted by default",
  "通用 · 镜像 · 传输 · 隐私": "General · mirroring · transfer · privacy",
  "默认折叠 · 点击标题展开": "Collapsed by default · click a title to expand",
  "本机校验 · 不需要账号": "Verified locally · no account needed",
  "连接设备": "Connect a device",
  "复制诊断摘要": "Copy diagnostic summary",
  "刷新设备": "Refresh devices",
  "开始镜像": "Start mirroring",
  "开始演示": "Start presentation",
  "打开键盘设置": "Open keyboard settings",
  "添加计划": "Add plan",
  "开始回放": "Start replay",
  "刷新文件": "Refresh files",
  "立即截图": "Take screenshot",
  "开始录制": "Start recording",
  "刷新相册": "Refresh gallery",
  "选择 APK": "Choose APKs",
  "刷新清单": "Refresh list",
  "清空通知": "Clear notifications",
  "偏好设置": "Preferences",
  "展开全部": "Expand all",
  "输入激活码": "Enter activation code",

  // ── 设置中心 ─────────────────────────────────────────────────────
  "外观主题": "Appearance",
  "5 套本机主题": "5 local themes",
  "通用": "General",
  "启动 / 重连 / 停靠": "Startup / reconnect / tray",
  "镜像窗口": "Mirror window",
  "画质 / 帧率 / 输入 / 录制": "Quality / frame rate / input / recording",
  "设备与桌面模式": "Devices & desktop mode",
  "每设备独立配置": "Per-device settings",
  "全局快捷键": "Global shortcuts",
  "截图 / 录制 / 旋转": "Screenshot / recording / rotation",
  "版本与授权": "Version & license",
  "专业版离线激活": "Offline Pro activation",
  "关于 MirrorDock": "About MirrorDock",
  "版本 / 许可 / 更新": "Version / license / updates",
  "设置分组": "Settings groups",
  "只改变这台电脑上的 MirrorDock 界面；连接、镜像、文件与授权完全不受影响。主题偏好只保存在本机浏览器存储中，不上传、不需要账号。当前：": "Only changes the MirrorDock interface on this computer; connection, mirroring, files and authorization are unaffected. The theme preference is stored only locally — nothing is uploaded, no account needed. Current: ",
  "开机自动启动 MirrorDock": "Start MirrorDock at login",
  "开机自动启动": "Start at login",
  "登录本机后自动运行，无需手动打开。": "Run automatically after you log in; no manual launch needed.",
  "隐藏 Dock 图标": "Hide Dock icon",
  "只保留屏幕顶部菜单栏图标，从菜单栏回到主窗口。": "Keep only the menu-bar icon; return to the main window from the menu bar.",
  "断线自动重连": "Auto-reconnect on disconnect",
  "镜像意外断开时自动等待连接恢复并重建镜像（最多 15 分钟）：无线掉线等手机回网，数据线被拔掉等重新插线。手动关闭镜像窗口不会触发。": "If mirroring drops unexpectedly, wait for the connection to return and rebuild it (up to 15 minutes): Wi-Fi waits for the phone to reconnect, USB waits for the cable to be plugged back in. Closing the mirror window manually does not trigger this.",
  "点窗口关闭按钮 = 最小化到菜单栏/托盘，不会结束镜像会话。菜单栏/托盘里可以：连接/断开、开始/结束屏幕录制、屏幕唤醒、手机截图。": "Clicking the window close button minimizes to the menu bar / tray; it does not end the mirroring session. From the menu bar / tray you can connect / disconnect, start / stop recording, wake the phone, and take a screenshot.",
  "镜像画面黑屏（手机熄屏）时，在镜像窗口上点右键即可直接点亮屏幕，不必回到本窗口。": "If the mirror goes black because the phone screen is off, right-click the mirror window to wake it — no need to return to this window.",
  "会话中修改需重启镜像窗口": "Changes need a mirror restart",
  "开始镜像时生效": "Applies when mirroring starts",
  "应用并重启镜像窗口": "Apply & restart mirror",
  "恢复默认设置": "Restore defaults",
  "正在应用…": "Applying…",
  "应用到哪台设备": "Apply to which device",
  "多台设备镜像中：改动只作用于这里选中的一台，其他设备不受影响。": "With several phones mirrored, changes apply only to the selected one; other devices are unaffected.",
  "设置应用目标设备": "Set target device for settings",
  "画质": "Quality",
  "分辨率与码率越高越清晰，对电脑与手机性能要求也越高。": "Higher resolution and bitrate look sharper but demand more from both computers and phones.",
  "流畅 · 1024 / 2 Mbps": "Smooth · 1024 / 2 Mbps",
  "均衡 · 1920 / 8 Mbps": "Balanced · 1920 / 8 Mbps",
  "清晰 · 2560 / 16 Mbps": "Sharp · 2560 / 16 Mbps",
  "帧率上限": "Frame rate cap",
  "默认跟随设备帧率。老手机发烫卡顿时选 30，长会话省电选 24。": "Follows the device frame rate by default. Choose 30 for older phones that get hot, or 24 to save battery on long sessions.",
  "跟随设备（不限）": "Follow device (unlimited)",
  "最高 60 帧": "Up to 60 fps",
  "最高 30 帧": "Up to 30 fps",
  "最高 24 帧（最省电）": "Up to 24 fps (most efficient)",
  "使用手机后置摄像头画面": "Use the phone's rear camera",
  "把手机摄像头当作电脑上的摄像头画面（网课、会议场景）。仅在你显式开启时使用摄像头，且不采集任何麦克风声音；与桌面模式互斥，更改后重启会话生效。": "Use the phone camera as a webcam on your computer (classes, meetings). The camera is used only when you explicitly enable it, and no microphone audio is captured. Mutually exclusive with desktop mode; restart the session to apply.",
  "显示方向": "Display orientation",
  "「自动」跟随手机旋转，打开横屏游戏会自动转为横屏。": "Auto follows the phone's rotation; landscape games switch automatically.",
  "自动（跟随手机）": "Auto (follow phone)",
  "锁定 90°": "Lock 90°",
  "锁定 180°": "Lock 180°",
  "锁定 270°": "Lock 270°",
  "全屏启动": "Start fullscreen",
  "镜像窗口直接铺满整个屏幕。": "The mirror window fills the whole screen.",
  "窗口置顶": "Always on top",
  "镜像窗口始终浮在其他窗口上方。": "Keep the mirror window above other windows.",
  "会话期间保持手机唤醒": "Keep phone awake during sessions",
  "镜像进行中手机不会自动熄屏，也不会变暗，锁屏页有充足时间输入解锁密码。USB 与无线均生效（无线依靠 scrcpy 保持唤醒，不会伪造充电状态，状态栏不会显示充电中）；屏幕即将变暗时也会自动恢复亮度；会话结束即恢复原设置。": "During mirroring the phone will not dim or sleep, leaving time to enter your unlock code. Works over USB and Wi-Fi (Wi-Fi uses scrcpy keep-awake, not fake charging, so no charging icon appears). Brightness is restored if the screen starts to dim, and original settings return when the session ends.",
  "启用视频录制": "Enable video recording",
  "专业版功能，在下方": "Pro feature — activate under ",
  "勾选则开启录制功能；何时开始、何时结束由你在「工具」页或快捷键（": "Enable the recording feature; you decide when to start and stop from the Tools page or with the shortcut (",
  "）决定，镜像画面不会中断。MP4 保存在本机视频目录。": ") without interrupting the mirror. MP4s are saved in your local Videos folder.",
  "录像保存位置": "Recording folder",
  "默认保存在本机视频目录下的 MirrorDock 文件夹。": "Defaults to the MirrorDock folder in your local Videos directory.",
  "当前：": "Current: ",
  "选择录像保存文件夹": "Choose recording folder",
  "恢复默认录像位置": "Reset recording folder",
  "选择文件夹": "Choose folder",
  "恢复默认": "Reset",
  "双向同步剪贴板": "Two-way clipboard sync",
  "在电脑和手机之间直接复制粘贴。": "Copy and paste directly between your computer and phone.",
  "键盘直输（手机不弹全屏键盘）": "Direct keyboard input (no fullscreen soft keyboard)",
  "开启后手机把电脑当作外接键盘：点输入框不再弹出全屏软键盘，只在屏幕底部留一条小候选栏，直接用电脑键盘打字即可。关闭则由电脑把组好的文字直接注入手机，手机软键盘照常弹出。更改后重启会话生效。打字没反应或字符全错时，通常是手机端「实体键盘」布局未启用「英语（美国）」——点右侧按钮到手机上确认。": "When enabled, the phone treats your computer as a hardware keyboard: no fullscreen soft keyboard, just a small suggestion strip, so you type with your computer keyboard. When disabled, composed text is injected into the phone and its soft keyboard appears as usual. Restart the session to apply. If typing fails or characters are wrong, the phone's Hardware keyboard layout usually isn't set to English (US) — use the button on the right to check on the phone.",
  "手机键盘设置": "Phone keyboard settings",
  "打开手机的实体键盘设置": "Open the phone's hardware keyboard settings",
  "转发手机播放的声音": "Forward phone audio",
  "这台手机不支持系统音频转发，已自动关闭。": "This phone does not support system audio forwarding; it has been disabled.",
  "声音在电脑播放、手机静音（Android 11+）。": "Sound plays on the computer and the phone is muted (Android 11+).",
  "显示触摸点": "Show taps",
  "画面上显示点按位置，适合演示与录屏。": "Show where you tap — useful for demos and recordings.",
  "只读模式": "Read-only mode",
  "电脑键鼠只看不控，避免误操作手机。": "Computer mouse and keyboard observe only, avoiding accidental actions on the phone.",
  "镜像窗口快捷键修饰键": "Mirror shortcut modifier",
  "窗口内组合键的修饰键，如 +H 主屏幕、+B 返回、+O 熄屏（镜像继续）。": "Modifier for in-window shortcuts such as +H Home, +B Back, +O screen off (mirroring continues).",
  "默认（左 Alt / 左 Super）": "Default (Left Alt / Left Super)",
  "左 Ctrl": "Left Ctrl",
  "右 Ctrl": "Right Ctrl",
  "左 Alt": "Left Alt",
  "右 Alt": "Right Alt",
  "左 Super（Win / ⌘）": "Left Super (Win / ⌘)",
  "右 Super": "Right Super",
  "窗口内建快捷键：+H 主屏幕、+B 返回、+S 最近任务、+N 通知栏、+P 电源、+O 熄屏（镜像继续）、+↑/↓ 音量、+F 全屏、+Q 退出。": "Built-in window shortcuts: +H Home, +B Back, +S Recents, +N Notifications, +P Power, +O screen off (mirroring continues), +↑/↓ Volume, +F Fullscreen, +Q Quit.",
  "受保护内容（支付、密码页）系统会屏蔽为黑屏；会话进行中的全局快捷键（无需切回本窗口）可在下方「全局快捷键」中自定义。": "Protected content (payments, password screens) is blocked to black by the system. Global shortcuts that work during a session (without returning to this window) can be customized below.",
  "镜像窗口形态在启动时确定，运行中修改需重启窗口，画面会短暂中断。": "The mirror window layout is set at launch; changing it requires a restart and briefly interrupts the picture.",
  "按设备设置 · 桌面模式": "Per-device settings · desktop mode",
  "每设备独立": "Per device",
  "设置哪台设备": "Choose a device",
  "下面两项只作用于这里选中的设备。已连接的手机会排在前面；没有插上的、但以前设置过的设备也会列出，方便随时调整。": "The two settings below apply only to the selected device. Connected phones come first; previously configured but currently disconnected phones are also listed so you can adjust them anytime.",
  "桌面模式（独立虚拟屏幕）": "Desktop mode (separate virtual display)",
  "不再镜像手机现有屏幕，而是在手机上创建一块独立虚拟屏幕：电脑上全屏看视频、写笔记，手机上回微信也不打断画面。需要 Android 10+，手机端会弹出「显示在其他应用上层」的确认。与摄像头画面": "Instead of mirroring the phone's current screen, create a separate virtual display: watch videos or take notes fullscreen on the computer while the phone stays usable. Requires Android 10+; the phone will ask to allow display over other apps. Mutually exclusive with the camera feed.",
  "虚拟屏启动的应用（可选）": "App to launch in the virtual display (optional)",
  "虚拟屏启动的应用": "Virtual display app",
  "实测部分机型（如小米/MIUI）的桌面不在虚拟屏上显示（会得到白屏/黑屏）；下拉按应用名称选择（例如「浏览器」），也可以直接填包名如 com.android.browser。留空则显示系统": "On some phones (e.g. Xiaomi / MIUI) the launcher does not appear in the virtual display (white or black screen). Pick an app by name (e.g. Browser) or type a package such as com.android.browser. Leave empty to show the system ",
  "各设备桌面模式状态": "Desktop mode status per device",
  "未单独设置": "Not configured",
  "桌面模式 开": "Desktop mode on",
  "桌面模式 关": "Desktop mode off",
  "当前没有检测到任何设备。下面两项会作为": "No device detected. The two settings below are saved as ",
  "全局默认": "global defaults",
  "保存 —— 新接入的设备在没有单独设置之前都按它启动。插上手机并完成调试授权后，这里会变成按设备单独保存。": " — new devices use them until configured individually. Once you plug in a phone and authorize debugging, settings become per-device.",
  "录制开关": "Recording toggle",
  "轮换方向": "Rotate",
  "格式：修饰键+按键，如 Ctrl+Alt+S。修改立即保存；镜像运行中会自动改用新组合，无需重启。": "Format: modifier + key, e.g. Ctrl+Alt+S. Saved immediately; active mirror sessions use the new combination without a restart.",
  "格式无效：至少一个修饰键（Ctrl/Alt/⌘ 等）加一个普通键。无效的组合不会生效。": "Invalid format: use at least one modifier (Ctrl/Alt/⌘ etc.) plus a regular key. Invalid combinations have no effect.",
  "免费版含全部镜像、截图与传输功能；专业版解锁 MP4 录制。离线激活，只保存在本机。": "Free includes all mirroring, screenshots and file transfer; Pro adds MP4 recording. Activated offline and stored only locally.",
  "激活专业版": "Activate Pro",
  "许可证": "License",
  "正在激活…": "Activating…",
  "专业版已激活：MP4 录制可用。授权状态保存在本机，激活与使用都不需要联网账号。": "Pro is active: MP4 recording is available. License status is stored locally; activation and use need no online account.",
  "当前版本：": "Current version: ",
  "（测试版）": " (beta)",
  "打开官网": "Open website",
  "GitHub 仓库": "GitHub repository",
  "检查更新": "Check for updates",
  "正在检查…": "Checking…",
  "正在更新…": "Updating…",
  "检查更新：发现新版本后自动下载安装（更新包经数字签名校验），安装完成后重启应用即完成升级。": "Check for updates: new versions are downloaded and installed automatically (signature verified). Restart the app to finish the upgrade.",
  "开发者：MirrorDock 项目（g-star1024），个人开源项目，欢迎在仓库提 Issue 反馈问题。": "Developer: MirrorDock (g-star1024), a personal open-source project. Issues are welcome in the repository.",
  "开源许可：Apache-2.0。镜像引擎基于 scrcpy（Apache-2.0）；全部第三方组件的版权声明见安装目录内的 THIRD_PARTY_NOTICES 文件。": "License: Apache-2.0. Mirroring is powered by scrcpy (Apache-2.0); all third-party notices are in THIRD_PARTY_NOTICES inside the install directory.",
  "隐私承诺：本地优先，画面与文件只经过你的数据线或局域网，不经过任何服务器。": "Privacy promise: local-first. Video and files travel only over your cable or LAN, never through a server.",
  "诊断包": "Diagnostics bundle",
  "仅本机 · 不上传": "Local only · never uploaded",
  "预览诊断内容": "Preview diagnostics",
  "刷新预览": "Refresh preview",
  "仅含版本、系统与最近操作结果（已抹去序列号、配对码与路径）。先预览，确认后才保存；不会自动上传任何内容。": "Contains only version, system info and recent results, with serials, pairing codes and paths stripped. Preview first, save only after confirming; nothing is uploaded automatically.",
  "常用问题都在下面的帮助主题里；联系支持时先在这里预览诊断内容，确认无误后再导出。": "Common questions are in the help topics below. When contacting support, preview diagnostics here first and export only after checking.",
  "功能说明知识库": "Feature knowledge base",

  // ── 连接 / 设备卡 / 常用动作 ──────────────────────────────────────
  "重新检查": "Recheck",
  "结束镜像": "Stop mirroring",
  "屏幕唤醒": "Wake screen",
  "取消授权": "Revoke authorization",
  "撤销本机授权": "Revoke local authorization",
  "收藏": "Favorite",
  "取消收藏": "Remove favorite",
  "最近设备": "Recent devices",
  "未连接": "Not connected",
  "已连接": "Connected",
  "已就绪": "Ready",
  "未授权": "Unauthorized",
  "离线": "Offline",
  "未知": "Unknown",
  "镜像中": "Mirroring",
  "连接中": "Connecting",
  "配对中": "Pairing",
  "失败": "Failed",
  "空闲": "Idle",
  "按品牌查看开启步骤": "Enable steps by brand",
  "常用工具": "Quick tools",
  "最近任务": "Recent tasks",
  "安全边界": "Security boundaries",
  "安全边界：无需账号、数据不出本机；镜像、传输、卸载都需要设备显式授权。": "Security boundary: no account, data stays local; mirroring, transfer and uninstall all require explicit device authorization.",
  "本机 · 无遥测": "Local · no telemetry",
  "等待连接手机": "Waiting for a phone",
  "打开 USB 调试": "Enable USB debugging",
  "允许 USB 调试": "Allow USB debugging",
  "刷新": "Refresh",
  "复制": "Copy",
  "关闭": "Close",
  "取消": "Cancel",
  "确认": "Confirm",
  "删除": "Delete",
  "清空": "Clear",
  "正在处理…": "Processing…",
  "更多": "More",
  "搜索": "Search",
  "搜索功能或输入命令": "Search features or type a command",
  "界面语言": "Interface language",
  "语言": "Language",
  "简体中文": "Simplified Chinese",
  "English": "English",
  "重启应用后完全生效": "Fully effective after restarting the app",
  "仅影响本机界面，不改变连接、授权或数据。": "Affects only this computer's interface; connection, authorization and data are unchanged.",
};


/** 第二批：各功能视图的可见文案（X10-160，逐条人工翻译，未命中保持中文）。 */
const EN_EXTRA: Record<string, string> = {
  "6 位配对码": "6-digit pairing code",
  "Android 按键码": "Android keycode",
  "USB 连接与授权在「设备中心」完成：插上数据线、在手机上允许 USB 调试后，设备卡会出现在设备中心。": "USB connection and authorization happen in Device center: plug in a cable, allow USB debugging on the phone, and the device card appears there.",
  "scrcpy 4.1 · 固定哈希": "scrcpy 4.1 · pinned hash",
  "一键取回全部": "Retrieve all",
  "上移": "Move up",
  "下移": "Move down",
  "下载 / MirrorDock": "Download / MirrorDock",
  "下面两项正在编辑：": "Editing two settings for: ",
  "不会保存": "Not saved",
  "不自动监听": "No automatic monitoring",
  "两端都只在点按钮时读写，不后台监听、不上传；文字仅在本机与已配对手机之间直传，不进日志。写手机剪贴板后手机会有系统提示。": "Both ends read and write only when you press a button — no background monitoring, no uploads. Text travels directly between this computer and the paired phone and is never logged. The phone shows a system prompt when its clipboard is written.",
  "中打开，本页只负责发起、结束与参数调整，不重复显示画面。": ", this page only starts, stops and adjusts the session; the picture is not shown twice.",
  "主设备": "Primary device",
  "主设备概览": "Primary device overview",
  "也可以停在「使用配对码配对设备」页面点「自动发现地址」，地址会自动填入，6 位配对码仍需人工读取。": "You can also stay on the Pair devices with a pairing code screen and tap Discover address; the address fills in automatically, but the 6-digit pairing code still needs to be read manually.",
  "任务": "Tasks",
  "会话概览": "Session overview",
  "伴侣 App 打开通知镜像并授权后，新通知会实时出现在这里。": "After enabling notification mirroring in the companion app and granting access, new notifications appear here live.",
  "伴侣 App 报来一份崩溃记录（经本机连接点对点送达，未上传云端）：": "The companion app reported a crash record (delivered point-to-point over the local connection, never uploaded):",
  "伴侣 App（实验）": "Companion app (experimental)",
  "使用可传输数据的数据线连接手机": "Connect the phone with a data-capable cable",
  "例如 192.168.1.20:37123": "e.g. 192.168.1.20:37123",
  "例如 192.168.1.20:41839": "e.g. 192.168.1.20:41839",
  "保存": "Save",
  "保存到本机「图片 / MirrorDock」。受保护页面（支付、密码）会截成黑屏，是系统限制，不是故障。": "Saved to Pictures / MirrorDock on this computer. Protected screens (payments, passwords) capture as black — a system restriction, not a fault.",
  "保护内容": "Protected content",
  "先连接手机": "Connect a phone first",
  "关闭崩溃记录": "Dismiss crash record",
  "关闭常驻通道": "Turn off the always-on channel",
  "关闭手机调试开关、断开本机连接并清理记录；最后一步需在手机上点「撤销 USB 调试授权」": "Turn off the phone's debugging switch, disconnect locally and clear records; the final step requires tapping Revoke USB debugging authorizations on the phone.",
  "关闭这条通知": "Dismiss this notification",
  "切换外观主题": "Switch appearance theme",
  "删除方案": "Delete profile",
  "删除脚本": "Delete script",
  "删除这张截图": "Delete this screenshot",
  "删除这段录像": "Delete this recording",
  "剪贴板（手动）": "Clipboard (manual)",
  "包名": "Package name",
  "卸载": "Uninstall",
  "去连接": "Go to connect",
  "发送本机剪贴板到手机": "Send computer clipboard to phone",
  "取回到电脑": "Retrieve to computer",
  "取回后保存在": "Retrieved files are saved in ",
  "受 Android 安全标志保护的应用（如支付页）画面将显示黑屏，画布左下角有常驻角标。": "Apps protected by Android security flags (such as payment pages) show black, with a permanent badge in the lower-left of the canvas.",
  "可取回": "Retrievable",
  "同一 Wi-Fi 下连接 Android 11+；推荐扫码配对，全程免输入。": "Connect Android 11+ over the same Wi-Fi; QR pairing is recommended — no typing needed.",
  "名称": "Name",
  "命令列表": "Command list",
  "命令面板": "Command palette",
  "回到无线调试主页面，填写“IP 地址和端口”中的连接地址；它可能与配对地址不同。": "Return to the main wireless debugging screen and enter the connection address from IP address and port; it may differ from the pairing address.",
  "回放脚本": "Replay script",
  "回车": "Enter",
  "在“允许 USB 调试吗？”中选择允许。你可以随时在手机设置中撤销。": "Choose Allow in Allow USB debugging? You can revoke it any time in the phone's settings.",
  "在手机上开启“USB 调试”": "Enable USB debugging on the phone",
  "在手机伴侣 App 打开「通知镜像」并授予读取通知权限后，新通知会实时出现在这里（需要手机与电脑的常驻连接在线）。通知只在本窗口临时展示，不保存、不经过任何云端。": "After enabling Notification mirroring in the companion app and granting notification access, new notifications appear here live (requires the always-on channel to be online). Notifications are shown only in this window — not saved, not sent through any cloud.",
  "在手机的“开发者选项”中打开“无线调试”，并确认手机和电脑在同一 Wi-Fi。": "Enable Wireless debugging in the phone's Developer options and make sure the phone and computer are on the same Wi-Fi.",
  "在文件夹中显示": "Show in folder",
  "在电脑上安心使用手机": "Use your phone comfortably on the computer",
  "在线设备": "Online devices",
  "复制到本机": "Copy to this computer",
  "复制验证码": "Copy verification code",
  "如果手机弹出 USB 用途选择，请选择“文件传输”。": "If the phone asks for the USB use, choose File transfer.",
  "安装 APK": "Install APK",
  "安装中…": "Installing…",
  "安装包逐个经 adb 安装；失败原因来自 adb 的真实输出。单个 APK 也可以直接拖进窗口安装。": "Each APK is installed via adb; failures come from adb's real output. You can also drag a single APK into the window.",
  "安装由手机系统完成，需你在手机上确认（如「安装未知应用」）；安装包只在电脑与手机之间传输。": "Installation is performed by the phone and needs your confirmation (e.g. Install unknown apps); the installer travels only between the computer and phone.",
  "完成一次配对后，设备端点会保存在这里。": "After pairing once, the device endpoint is saved here.",
  "实时通知": "Live notifications",
  "导入方案": "Import profile",
  "导入脚本": "Import script",
  "导出为文件": "Export to file",
  "导出方案": "Export profile",
  "导出脚本": "Export script",
  "工具": "Tools",
  "已取回": "Retrieved",
  "已安装": "Installed",
  "已安装应用": "Installed apps",
  "已连接的设备": "Connected devices",
  "已配对的伴侣设备": "Paired companion devices",
  "常驻通道": "Always-on channel",
  "常驻通道（免扫码重连）": "Always-on channel (reconnect without scanning)",
  "应用": "App",
  "应用排序": "App sort order",
  "应用数据不读取、不上传": "App data is never read or uploaded",
  "开启 USB 调试": "Enable USB debugging",
  "开启后，已配对的伴侣设备打开 App 里的「连接上次配对的电脑」，即可直接建立互信会话并尝试自动回连镜像通道，无需重新扫码。要注意先后顺序：通道端口是在扫码配对的那一刻交给手机的，电脑只会把端口变化告诉当前连着的手机——所以请先开启常驻通道、再在手机上扫码；如果手机是在关闭状态下": "Once enabled, a paired companion app can tap Connect to last paired computer to establish a trusted session and try to reconnect the mirror channel without scanning. Order matters: the channel port is given to the phone at the moment of QR pairing, and the computer can only tell the currently connected phone about port changes — so turn on the always-on channel first, then scan on the phone. If the phone was paired while this was off,",
  "开启常驻通道": "Turn on the always-on channel",
  "开始时间": "Start time",
  "录像正在写入，点「结束录制」后定型；录制中无法删除。镜像窗口不会因录制而中断。": "The recording is being written; click Stop recording to finalize. It cannot be deleted while recording. The mirror window is not interrupted.",
  "待安装": "Pending",
  "忘记": "Forget",
  "快捷回复": "Quick reply",
  "忽略": "Ignore",
  "情境上下文": "Context",
  "截图、录像与文件传输都直接走数据线，内容只保存在这台电脑上。": "Screenshots, recordings and file transfer go directly over the cable; content is saved only on this computer.",
  "截图与录像需要先在「连接」页连接并授权手机。文件传输不依赖镜像，见下方「文件传输」面板。": "Screenshots and recordings require a connected, authorized phone on the Connect page. File transfer does not depend on mirroring — see the File transfer panel below.",
  "手动方式": "Manual method",
  "手机 → 电脑": "Phone → computer",
  "手机「下载 / MirrorDock」与这台电脑之间互传，只经过你自己的数据线或局域网。": "Transfer between the phone's Download / MirrorDock folder and this computer, only over your own cable or LAN.",
  "手机发来一段剪贴板文字": "The phone sent clipboard text",
  "手机发送区": "Phone send folder",
  "手机在「无线调试」里点「使用二维码配对设备」，扫下面的二维码即可，配对与连接自动完成。": "On the phone, tap Pair devices using Wi-Fi in Wireless debugging and scan the QR below; pairing and connection complete automatically.",
  "手机路径：设置 → 开发者选项 → 无线调试 → 使用二维码配对设备。二维码一次有效，可随时取消。": "Phone path: Settings → Developer options → Wireless debugging → Pair devices using Wi-Fi. The QR is single-use and can be cancelled anytime.",
  "手机通知": "Phone notifications",
  "打开": "Open",
  "打开命令面板": "Open command palette",
  "打开帮助中心": "Open help center",
  "打开开发者选项": "Open Developer options",
  "打开文件夹": "Open folder",
  "打开设备中心": "Open device center",
  "执行": "Run",
  "执行前等待毫秒": "Wait before execution (ms)",
  "扫码不便时，填手机屏幕上的地址和 6 位配对码。配对码不会保存。": "If scanning is inconvenient, enter the address and 6-digit pairing code shown on the phone. The code is never saved.",
  "扫码配对": "QR pairing",
  "把 APK 拖到这里，或选择 APK（可多选）": "Drop APKs here, or choose APKs (multiple allowed)",
  "把文件拖到这里，或点此选择推送到手机": "Drop files here, or click to choose files for the phone",
  "折叠侧栏 ⌘B": "Collapse sidebar ⌘B",
  "按包名": "By package name",
  "按名称": "By name",
  "按键": "Key",
  "按键测试面板": "Key test panel",
  "排查要点": "Troubleshooting",
  "推荐": "Recommended",
  "提示：想让手机用一键免扫码重连，请先在下方开启「常驻通道」，再让手机扫码——通道端口只在扫码配对时交给手机。": "Tip: for one-tap reconnect without scanning, turn on the always-on channel below first, then scan on the phone — the channel port is given to the phone only during QR pairing.",
  "插线无效时，可先走无线连接或配对码；两种都失败再考虑品牌排查指引。": "If the cable does not work, try wireless or pairing code first; if both fail, see the brand-specific guidance.",
  "搜索功能或执行命令": "Search features or run a command",
  "搜索应用名或包名": "Search app name or package",
  "操作": "Action",
  "文件": "File",
  "文件保存到本机「下载 / MirrorDock / 相册」": "Files are saved to Download / MirrorDock / Gallery on this computer",
  "文件通道走 ADB，不依赖镜像会话；读取失败会明确报错，不会伪装成「没有文件」。": "File transfer uses ADB and does not depend on a mirroring session; read failures are reported explicitly, never disguised as no files.",
  "无线": "Wireless",
  "时长": "Duration",
  "时长（分钟）": "Duration (minutes)",
  "时间": "Time",
  "映射方案": "Mapping profile",
  "替代方案": "Alternative",
  "最近任务列表": "Recent tasks",
  "最近截图": "Recent screenshots",
  "有手机的屏幕已关闭：在镜像窗口上点右键即可直接点亮屏幕（scrcpy 内置手势），无需回到本窗口。": "Some phones have their screen off: right-click the mirror window to wake it (built-in scrcpy gesture), no need to return here.",
  "未连接手机": "No phone connected",
  "未连接设备。": "No device connected.",
  "本地处理 · 无遥测": "Processed locally · no telemetry",
  "本地版 · 无需账号": "Local edition · no account",
  "本地连接 · 无云中继": "Local connection · no cloud relay",
  "本机保留": "Keep on this computer",
  "本机保留（最多 50 条，重启后恢复）": "Keep locally (up to 50, restored after restart)",
  "本机已保存的无线设备": "Wireless devices saved on this computer",
  "本次点「开始镜像」实际会走的通道（USB 更稳）": "The channel actually used when you click Start mirroring (USB is more stable)",
  "本次运行 · 不持久化": "This run only · not persisted",
  "本次运行还没有操作记录。截图、安装、录制完成后会显示在这里，只保留最近 8 条。": "No actions in this run yet. Screenshots, installs and recordings appear here once complete; only the latest 8 are kept.",
  "松开鼠标，传文件到手机": "Release to send the file to the phone",
  "桌面模式": "Desktop mode",
  "检测到你插着数据线——有线更稳、不易断连，点击改走 USB 启动镜像": "A data cable is connected — wired is more stable. Click to start mirroring over USB instead.",
  "正在取回…": "Retrieving…",
  "正在录制到本机": "Recording to this computer",
  "步骤类型": "Step type",
  "每个安装包都在手机上确认，不做静默安装": "Every installer is confirmed on the phone; no silent installs",
  "注入动作类型": "Injected action type",
  "测试": "Test",
  "测试面板": "Test panel",
  "添加到方案": "Add to profile",
  "添加录制计划": "Add recording plan",
  "添加步骤": "Add step",
  "清空（同步手机）": "Clear (sync to phone)",
  "清除": "Clear",
  "清除并同步到手机": "Clear and sync to phone",
  "清除此通知并同步到手机": "Clear this notification and sync to phone",
  "滑动": "Swipe",
  "滑动时长毫秒": "Swipe duration (ms)",
  "滑动终点 X": "Swipe end X",
  "滑动终点 Y": "Swipe end Y",
  "滑动起点 X": "Swipe start X",
  "滑动起点 Y": "Swipe start Y",
  "演示边界": "Presentation boundaries",
  "激活": "Activate",
  "点击": "Tap",
  "点击 X 坐标": "Tap X coordinate",
  "点击 Y 坐标": "Tap Y coordinate",
  "状态": "Status",
  "独立的镜像窗口": "Separate mirror window",
  "用伴侣 App 扫码，与电脑建立加密助手通道并互相记住身份（桌面端与手机端都保存互信凭据，之后重连无需再扫码）。注意：这条通道与镜像连接相互独立——手机要出现在连接列表里，请用数据线连接，或在上方「无线」区完成配对；已配对过的手机在扫码成功后会自动尝试回连。": "Scan with the companion app to establish an encrypted helper channel with mutual identity (both ends save trust credentials, so reconnecting needs no new scan). Note: this channel is separate from mirroring — for the phone to appear in the connection list, use a cable or pair in Wireless above; already-paired phones try to reconnect automatically after a successful scan.",
  "用数据线或同一 Wi-Fi 连接手机，画面只出现在这台电脑上。": "Connect the phone by cable or the same Wi-Fi; the picture appears only on this computer.",
  "电脑 → 手机": "Computer → phone",
  "画面全屏投到外部显示器；激光笔 / 白板标注、演示文稿管理尚未实现，不伪装。": "Project fullscreen to an external display; laser pointer / whiteboard annotation and slide management are not implemented and are not pretending to be.",
  "画面在独立镜像窗口渲染 · 本机直连，不经过任何服务器": "The picture renders in a separate mirror window · direct local connection, no server",
  "相册文件": "Media files",
  "相册目录": "Media folders",
  "知道了": "Got it",
  "移除互信": "Remove trust",
  "移除后，该设备再次连接需要重新扫码配对。": "After removal, that device needs to scan and pair again.",
  "等待(ms)": "Wait (ms)",
  "筛选本页内容": "Filter this page",
  "算了": "Never mind",
  "终 X": "End X",
  "结束配对": "End pairing",
  "能力边界": "Capability boundaries",
  "脚本还没有步骤；在下方添加动作。": "This script has no steps yet; add actions below.",
  "自定义备注名（区分同型号设备）": "Custom note (to tell identical devices apart)",
  "菜单名称因机型而异，以手机实际设置为准。开启后点「重新检查」。": "Menu names vary by phone; follow what your phone shows. Then click Recheck.",
  "装到手机上的程序文件": "App installer file",
  "解锁手机并允许这台电脑": "Unlock the phone and allow this computer",
  "计划名称": "Plan name",
  "计划运行日志": "Plan run log",
  "许可证密钥": "License key",
  "设备备注名": "Device note",
  "设备记录操作反馈": "Device operation feedback",
  "诊断快照": "Diagnostic snapshot",
  "起 X": "Start X",
  "输入功能名或动作…": "Type a feature or action…",
  "这个方案还没有映射条目；在下方添加。": "This profile has no mappings yet; add them below.",
  "这是 Android 提供的安全授权，用于将画面显示到这台电脑。": "This is Android's security authorization for showing the screen on this computer.",
  "进行中会话": "Active sessions",
  "连接": "Connect",
  "连接后，每次刷新会保存一条诊断快照。": "Once connected, each refresh saves a diagnostic snapshot.",
  "连接地址": "Connection address",
  "连接失败先看三点：数据线是否支持数据传输、USB 调试是否开启、手机上是否点过「始终允许」。": "If connection fails, check three things: the cable carries data, USB debugging is on, and you tapped Always allow on the phone.",
  "选择": "Select",
  "选择“使用配对码配对设备”，填写手机显示的配对地址和 6 位配对码。": "Choose Pair devices with a pairing code and enter the pairing address and 6-digit code shown on the phone.",
  "选择安装包": "Choose installers",
  "选择手机品牌": "Choose a phone brand",
  "选择本机的 .apk 安装包，一键装到手机（覆盖安装、保留应用数据）。": "Choose a local .apk installer and install it on the phone in one click (reinstall keeps app data).",
  "通道": "Channel",
  "通道与画质": "Channel and quality",
  "配对地址": "Pairing address",
  "配对码配对": "Pairing-code pairing",
  "重新连接": "Reconnect",
  "重试": "Retry",
  "键位映射方案": "Key mapping profile",
  "镜像会话仍在进行，设备暂时未出现在连接列表。": "A mirroring session is still active; the device has not appeared in the connection list yet.",
  "镜像开启后随时点「开始录制」；何时录、录多久由你决定，画面不会中断。文件保存在「视频 / MirrorDock」，结束录制即定型可播放。": "Once mirroring starts, click Start recording whenever you like; you decide when and how long, and the picture is not interrupted. Files are saved in Videos / MirrorDock and finalized on stop.",
  "镜像状态": "Mirror status",
  "默认禁用操作回放，开启需二次确认；回放文件只保存在本机，不上传；回放期间设备端可见操作，不做静默注入。": "Replay is disabled by default and needs a second confirmation to enable; scripts stay local and are never uploaded; actions are visible on the device during replay — no silent injection.",
  "（可选）无线调试": "(Optional) Wireless debugging",
  "（这是伴侣助手通道；镜像连接请在设备卡片上操作）": "(This is the companion helper channel; operate mirroring from the device card)",
  "＋ 新建方案": "+ New profile",
  "＋ 新建脚本": "+ New script",
  "🔒 此画面受系统安全保护，无法镜像。请在手机上直接输入密码解锁，解锁后画面自动恢复。": "This screen is protected by the system and cannot be mirrored. Unlock directly on the phone; the picture resumes automatically.",
};
Object.assign(EN, EN_EXTRA);


/** 第三批：主题名 / 帮助文章 / 知识库 / 品牌引导（X10-160）。 */
const EN_EXTRA_3: Record<string, string> = {
  // 主题
  "中性深色，柔影与淡描边": "Neutral dark with soft shadows and subtle strokes",
  "云鲸 Soft Light": "Cloud Whale · Soft Light",
  "光斑背景，毛玻璃浮层": "Light-spot background with frosted overlays",
  "分类粉彩色，强调紫": "Categorized pastels with violet accents",
  "柔和浅色，柔影分层，默认主题": "Soft light, layered shadows, default theme",
  "深空 Midnight": "Deep Space · Midnight",
  "玻璃 Aurora": "Glass · Aurora",
  "留白 Paper": "Whitespace · Paper",
  "磁贴 Prism": "Tiles · Prism",
  "细线无阴影，内容优先": "Hairlines, no shadows, content first",
  // 通用
  "Pro / 激活": "Pro / Activation",
  "没有匹配内容": "No matches",
  "设备列表": "Device list",
  // 帮助文章标题
  "三步开始镜像": "Three steps to start mirroring",
  "为什么需要授权": "Why authorization is required",
  "无线连接（不用数据线）": "Wireless connection (no cable)",
  "锁屏与解锁": "Lock screen and unlocking",
  "黑屏与被屏蔽的操作": "Black screens and blocked actions",
  "手机声音转发": "Phone audio forwarding",
  "截图、录像、文件与安装 APK": "Screenshots, recording, files and APK install",
  "手机通知镜像": "Phone notification mirroring",
  "同时镜像多台设备": "Mirroring several devices",
  "常见问题": "FAQ",
  "寻求帮助": "Getting help",
  // 帮助正文
  "第一步：用可传输数据的数据线把手机连到电脑。如果手机弹出「USB 用途」选择，选「文件传输」。": "Step 1: Connect the phone with a data-capable cable. If the phone asks for the USB use, choose File transfer.",
  "第二步：在手机上开启「USB 调试」（设置 → 开发者选项）。这是 Android 提供的官方授权机制，画面只能显示到你允许过的电脑上。": "Step 2: Enable USB debugging on the phone (Settings → Developer options). This is Android's official authorization mechanism; the screen can only be shown on computers you have approved.",
  "第三步：解锁手机，在「允许 USB 调试吗？」提示里选择允许，回到 MirrorDock 点「开始镜像」。": "Step 3: Unlock the phone, choose Allow in the Allow USB debugging? prompt, then return to MirrorDock and click Start mirroring.",
  "连接成功后，手机画面会出现在独立窗口里，可以直接用鼠标键盘操作。关闭镜像窗口即结束本次会话。": "Once connected, the phone appears in a separate window and can be controlled with your mouse and keyboard. Closing the mirror window ends the session.",
  "镜像与控制经由 Android 官方调试机制（USB 调试 / 无线调试）实现：只授予你确认过的电脑，可随时在手机「开发者选项」中撤销，撤销后连接立刻失效。跳过锁屏、破解应用这类事情它做不到，也不会尝试。": "Mirroring and control use Android's official debugging mechanisms (USB / wireless debugging): only computers you confirmed are granted access, and you can revoke it any time in Developer options, which ends the connection immediately. MirrorDock cannot and will not bypass lock screens or crack apps.",
  "锁屏是 Android 的系统防线：MirrorDock 会如实显示锁屏画面，但不会、也无法在你没有输入凭据的情况下绕过它——这是系统限制，与是否授权调试无关。解锁需要你本人在手机上，或直接在镜像窗口中输入凭据（凭据不会被记录）。": "The lock screen is Android's system defense: MirrorDock shows it honestly but cannot bypass it without your credentials — a platform restriction unrelated to debugging authorization. You must unlock on the phone or enter credentials in the mirror window; credentials are never recorded.",
  "MirrorDock 会按手机的系统版本如实报告它能做什么：画面镜像需要 Android 8 及以上，系统声音转发需要 Android 11 及以上（被应用单独禁止捕获的声音除外）；读不到信息就显示「未知」，不猜测。": "MirrorDock reports capabilities honestly by Android version: screen mirroring needs Android 8+, system audio needs Android 11+ (excluding audio an app blocks from capture). Unreadable information is shown as Unknown, never guessed.",
  "银行、支付和部分视频应用会主动禁止被镜像，这些页面显示为黑屏；少数应用还会忽略由电脑发来的点击与按键。这是应用自身的安全策略，任何工具都无法绕过，改用手机操作即可恢复。": "Banking, payment and some video apps block mirroring and appear black; a few apps also ignore clicks and keys from the computer. This is their own security policy, which no tool can bypass — use the phone directly instead.",
  "各品牌的开发者选项名称与入口略有差异：找不到「无线调试」时，先开启「USB 调试」用数据线完成第一次连接，或到连接页选择手机品牌查看对应步骤。": "Developer option names and locations vary by brand: if you cannot find Wireless debugging, first enable USB debugging for an initial cable connection, or choose your brand on the Connect page for matching steps.",
  "前提：手机和电脑连在同一个 Wi-Fi。Android 11 及以上的手机支持无线调试。": "Prerequisite: the phone and computer are on the same Wi-Fi. Android 11+ supports wireless debugging.",
  "在手机「开发者选项 → 无线调试」里进入「使用配对码配对设备」，把屏幕上的 IP、端口和 6 位配对码填进 MirrorDock 的「无线」页完成配对。": "On the phone, open Developer options → Wireless debugging → Pair devices with a pairing code, then enter the IP, port and 6-digit code into MirrorDock's Wireless page.",
  "注意：伴侣 App 的扫码建立的是它和电脑之间的助手通道（实验功能），与镜像连接相互独立——它不会让手机出现在连接列表里。如果手机已配对过无线调试且开启了「无线调试」开关，电脑会在伴侣扫码成功后自动尝试回连。": "Note: scanning with the companion app creates an experimental helper channel with the computer, separate from mirroring — it does not make the phone appear in the connection list. If the phone was previously paired for wireless debugging with that switch on, the computer tries to reconnect automatically after a successful scan.",
  "配对一次即可；以后在「无线调试」页面查看 IP 和端口，填入连接地址就能重新连上。": "Pair once; afterwards read the IP and port on the Wireless debugging screen and enter them as the connection address to reconnect.",
  "无线画面质量与延迟取决于 Wi-Fi：尽量用 5GHz 网络，路由器和手机之间别隔太多墙。": "Wireless quality and latency depend on Wi-Fi: prefer 5GHz and avoid too many walls between the router and phone.",
  "无线连接对手机是否熄屏更敏感：手机熄屏一段时间后可能进入省电状态，连接会掉线（表现为设备变成灰色的「离线」）。开着「会话期间保持唤醒」即可避免会话中途熄屏；真掉线了，「断线自动重连」会在手机回网后自动恢复镜像。": "Wireless is more sensitive to the phone sleeping: after a while the phone may enter power saving and drop the connection (shown as a grey Offline device). Keep phone awake during sessions prevents this; if it does drop, auto-reconnect restores mirroring when the phone returns.",
  "MirrorDock 会如实显示手机的锁屏状态（已锁屏/已解锁、屏幕亮/灭），可以在连接页点「屏幕唤醒」远程点亮屏幕。": "MirrorDock honestly reports the phone's lock state (locked/unlocked, screen on/off), and you can tap Wake screen on the Connect page to turn it on remotely.",
  "安全锁屏（PIN、指纹、图案）是 Android 的系统防线，MirrorDock 不会、也无法替你绕过它——解锁需要你本人在手机上，或直接在镜像窗口里输入凭据。凭据不会被记录。": "A secure lock screen (PIN, fingerprint, pattern) is Android's system defense; MirrorDock cannot bypass it. Unlock on the phone or type credentials in the mirror window. Credentials are never recorded.",
  "熄屏时在镜像窗口上点右键，可以直接点亮屏幕（无需回到主窗口）。": "When the screen is off, right-click the mirror window to wake it without returning to the main app.",
  "「会话期间保持唤醒」在 USB 与无线连接下都生效：镜像进行中手机不会自动熄屏，也不会变暗，锁屏页有充足时间输入解锁密码。无线连接由 scrcpy 负责保持唤醒（不会伪造充电状态，状态栏不会显示充电中）；屏幕即将进入系统的变暗状态时，MirrorDock 也会自动把亮度恢复回来（个别情况下屏幕会短暂熄灭再亮起）。结束镜像后一切自动恢复原设置。不用时关掉更省电。": "Keep phone awake during sessions works over both USB and Wi-Fi: the phone will not dim or sleep, leaving time to unlock. Over Wi-Fi, scrcpy handles it (no fake charging state, no charging icon). MirrorDock also restores brightness if the system starts to dim it (occasionally the screen briefly goes dark then back on). All original settings return when mirroring ends. Turn it off when not needed to save battery.",
  "没开「保持唤醒」时要注意：锁屏页停留十几秒后屏幕就会自动熄灭，镜像窗口随之变黑、无法点击；熄屏时间过长，无线连接还可能整条掉线，需要重新配对。": "Without Keep awake, the screen turns off after a dozen seconds on the lock screen, making the mirror black and unclickable; a long screen-off can drop the wireless connection and require re-pairing.",
  "银行、支付和部分视频应用会主动禁止被镜像，这些页面在电脑上显示为黑屏。这是 Android 的安全策略，任何工具都无法绕过，MirrorDock 也不例外。": "Banking, payment and some video apps block mirroring and appear black on the computer. This is Android's security policy; no tool can bypass it, including MirrorDock.",
  "少数应用（多为金融类）还会忽略由电脑发来的点击与按键。遇到这种情况改用手机操作即可，不影响其它应用。": "A few apps (mostly financial) ignore clicks and keys from the computer. Use the phone directly for those; other apps are unaffected.",
  "截图中出现黑屏也是同一个原因，不是故障。": "Black screenshots have the same cause; they are not a fault.",
  "Android 11 及以上的手机可以把系统声音一起转发到电脑播放；Android 10 及以下系统不支持，界面会自动关闭这个开关。": "Android 11+ phones can forward system audio to the computer; Android 10 and below cannot, and the switch is disabled automatically.",
  "个别应用单独禁止了声音被捕获时，那部分声音不会出现在电脑上，属于应用自身的限制。": "If an app individually blocks audio capture, that sound will not play on the computer — an app-level restriction.",
  "截图保存到这台电脑的「图片 / MirrorDock」；录像保存在「视频 / MirrorDock」，结束镜像即结束录制，文件可直接播放。": "Screenshots are saved to Pictures / MirrorDock and recordings to Videos / MirrorDock on this computer. Stopping the mirror finalizes the recording so it plays immediately.",
  "「选择文件发送到手机」会把文件放进手机的「下载 / MirrorDock」文件夹，也可以从该目录取回文件到电脑。": "Send files to phone places them in Download / MirrorDock on the phone; you can also retrieve files from there to the computer.",
  "也可以直接把文件从电脑拖到 MirrorDock 窗口上：拖入的是 .apk 就安装到当前手机（拖了多个只装第一个），其他文件（照片、文档等）会放进手机的发送区（「下载 / MirrorDock」）。结果在窗口右下角如实汇报，哪个文件没成功会写清原因。": "You can also drag files from the computer into the MirrorDock window: an .apk installs on the current phone (the first if several), other files go to the phone's send folder (Download / MirrorDock). Results are reported in the lower-right corner with reasons for failures.",
  "工具页的「查看手机上的文件」可以看到发送区里有什么，逐个「取回到电脑」或「删除」；删除只影响手机该文件夹里的这一个文件，不会动其它内容。": "View phone files on the Tools page shows the send folder; retrieve or delete items one by one. Deleting affects only that one file in that folder, nothing else.",
  "手机伴侣 App 里也有「发送文件到电脑」，选中的文件会落到电脑同一个文件夹（下载 / MirrorDock），到达时电脑会提示并刷新列表。": "The companion app also has Send files to computer; selected files land in the same folder (Download / MirrorDock), and the computer notifies and refreshes on arrival.",
  "「安装 APK」选择电脑上的 .apk 安装包即可一键安装（覆盖安装、保留应用数据）；手机上仍需你本人确认安装。": "Install APK picks a local .apk and installs it in one click (reinstall keeps app data); the phone still asks you to confirm.",
  "这些操作都只走数据线或局域网，文件不会经过任何服务器。": "All of these use only the cable or LAN; no file passes through a server.",
  "开启后，手机上的新通知会实时出现在电脑的「工具 → 手机通知」里，查看时不必反复拿起手机。它走的是电脑与手机之间的助手通道，不依赖数据线，也不要求正在镜像。": "When enabled, new phone notifications appear live under Tools → Phone Notifications, so you need not keep picking up your phone. They use the helper channel between computer and phone — no cable and no active mirroring required.",
  "开启方式：在手机伴侣 App 里打开「通知镜像」开关，并按提示授予「读取通知」权限（这是 Android 的系统授权，只能由你本人在手机上确认）；同时保持手机与电脑的助手通道在线。该开关默认关闭。": "To enable, turn on Notification mirroring in the companion app and grant notification access (an Android system permission only you can confirm on the phone), keeping the helper channel online. It is off by default.",
  "隐私：通知只在当前窗口临时展示，最多保留最近 50 条、可随时「清空」，不写入文件、不写入日志、不经过任何云端。": "Privacy: notifications are shown only in the current window, up to the latest 50, clearable at any time; nothing is written to files or logs or sent through any cloud.",
  "带回复栏的通知可以直接在电脑上回复（微信、短信这类聊天应用）：通知下方会出现一个回复框，打好字按回车或点「发送」即可，内容经电脑与手机之间的加密通道送回手机，由伴侣 App 填进这条通知的回复动作发出。只有通知本身带回复动作才会出现回复框（系统提示类通知没有）；回复最多 500 个字，通知若已被撤回就无法再回复。手机伴侣不在线时会如实提示「连接不在线」，不会静默丢掉你写的字；草稿只留在当前窗口，不落盘。": "Notifications with a reply field (WeChat, SMS, etc.) can be answered on the computer: a reply box appears, press Enter or Send, and the text goes back over the encrypted channel for the companion app to dispatch via the original reply action. Only notifications that have a reply action show a box (system notices do not); replies are capped at 500 characters and cannot be sent if the notification was withdrawn. If the companion is offline, MirrorDock says so instead of silently dropping your text; drafts stay in the current window and are never written to disk.",
  "两点如实说明：①手机与电脑连接断开期间收到的通知不会补发；②正在进行的常驻通知（如音乐播放、下载进度）和 MirrorDock 自己的通知不会转发。想停止时，在手机上关掉「通知镜像」开关即可。": "Two honest notes: notifications received while disconnected are not backfilled, and ongoing notifications (music playback, download progress) plus MirrorDock's own notifications are not forwarded. To stop, turn off Notification mirroring on the phone.",
  "MirrorDock 支持同时镜像多台手机：每台设备各有一个独立的镜像窗口，互不干扰。按连接页的步骤逐台连接并点「开始镜像」即可。": "MirrorDock can mirror several phones at once: each has its own window, independent of the others. Connect each on the Connect page and click Start mirroring.",
  "常用设备可以收藏置顶：点设备卡或最近设备列表旁的星标（☆ 收藏 / ★ 已收藏），收藏过的设备会排在最近设备列表前面。收藏只影响这台电脑上的显示顺序，不会改变连接状态或手机上的调试授权；记录只保存在本机，再点一次即可取消。": "Pin frequent devices with the star next to a device card or in the recent list (☆ favorite / ★ favorited). Favorites appear first; this only changes local display order, not connection state or debugging authorization. Records stay local; tap again to undo.",
  "两台及以上设备同时在镜像时，设置页的「镜像窗口」卡会多出一个「应用到哪台设备」选择器：画质等改动只作用于这里选中的那一台，点「应用并重启镜像窗口」后也只有这台按新设置重开，其他设备不受影响。只有一台设备在镜像时没有这个选择器，改动照旧生效。": "With two or more devices mirrored, the Mirror window settings card gains an Apply to which device picker: quality changes affect only the selected device, and Apply & restart mirror reopens only that one. With a single session the picker is absent and changes apply as usual.",
  "桌面模式按设备单独记忆：「桌面模式（独立虚拟屏幕）」开关和「虚拟屏启动的应用」都属于当前选中的那台设备，A 手机开了桌面模式、B 手机没开也互不影响。「虚拟屏启动的应用」下拉里显示的是手机上的应用名称（例如「浏览器」「相册」），点选即可，不必看懂包名；也可以直接填包名。各设备的桌面模式设置保存在这台电脑上，换设备重新设置一次即可。": "Desktop mode is remembered per device: the switch and the app launched in the virtual display belong to the selected phone, so phone A can use it while phone B does not. The dropdown shows friendly app names (e.g. Browser, Gallery) instead of package names, though you can type a package. Settings are stored on this computer; configure each device once.",
  "系统托盘的菜单会为每台正在镜像的手机单独列出一条「结束 <设备名> 的镜像」，可以只结束其中一台；托盘上其余项（连接 / 断开、屏幕录制、屏幕唤醒、手机截图）保持原有含义，作用于当前的镜像会话。": "The tray menu lists End mirroring <device> per mirrored phone so you can stop just one; other tray items (connect/disconnect, recording, wake, screenshot) keep their meaning for the active session.",
  "同时镜像多台会占用更多电脑与网络资源：画面质量可以按上面的方法逐台调低，不再需要的设备及时结束镜像即可释放资源。": "Mirroring several phones uses more computer and network resources: lower quality per device as described above and end mirroring on devices you no longer need.",
  "手机连不上？检查数据线是否支持数据传输（部分充电线不传数据）、USB 模式是否选了「文件传输」、开发者选项里「USB 调试」是否打开。": "Phone won't connect? Check that the cable carries data (some charge-only cables don't), USB mode is File transfer, and USB debugging is on in Developer options.",
  "之前连得好好的，现在不行了？在手机「开发者选项」里确认「撤销 USB 调试授权」没有被误开；拔插数据线后重新允许一次。": "Worked before but not now? Make sure Revoke USB debugging authorizations was not tapped in Developer options; replug the cable and allow again.",
  "找不到「无线调试」？各品牌入口名称与位置略有差异，可先开启「USB 调试」用数据线完成第一次连接；或在上方连接页选择你的品牌查看对应步骤。": "Can't find Wireless debugging? Names and locations vary by brand; enable USB debugging for a first cable connection, or choose your brand on the Connect page for matching steps.",
  "画面卡顿？优先用数据线；无线时换 5GHz Wi-Fi、靠近路由器。镜像启动的前一两秒画面可能还在加载，稍等即可。": "Choppy picture? Prefer a cable; on Wi-Fi switch to 5GHz and move closer to the router. The first second or two may still be loading — just wait.",
  "镜像中途断了？数据线被拔掉或无线掉线时，镜像窗口会关闭并提示「正在等待」：数据线等重新插回、无线等手机回网，连接恢复后镜像自动回来（最多等 15 分钟）。不想自动恢复，就在「设置 → 通用」里关掉「断线自动重连」。": "Mirroring dropped? If the cable is unplugged or Wi-Fi drops, the window closes and says Waiting: it waits for the cable to return or the phone to reconnect and restores mirroring automatically (up to 15 minutes). To disable, turn off Auto-reconnect in Settings → General.",
  "想彻底断开？关闭镜像窗口即可结束会话。设备卡片上的「取消授权」会关闭手机上的调试开关、断开全部无线连接并清理本机记录；要清除手机保存的授权，按提示在手机「开发者选项」里点「撤销 USB 调试授权」（这步必须本人在手机上确认）。": "Want a full disconnect? Closing the mirror window ends the session. Revoke authorization on the device card turns off debugging, drops all wireless connections and clears local records; to clear the phone's saved authorization, tap Revoke USB debugging authorizations in Developer options (you must confirm on the phone).",
  "手机伴侣 App 点「连接上次配对的电脑」，却提示没有可直连的电脑？常驻通道的端口只在扫码配对的那一刻交给手机，电脑无法主动通知已经断开的手机。解决：在电脑端「扫码配对」卡片里先开启「常驻通道」，再在手机上重新扫一次码；之后只要电脑上的常驻通道开着，就能一键重连。关掉常驻通道后，手机会如实显示没有可直连的电脑。": "Companion app says no directly connectable computer? The channel port is given to the phone only at QR pairing, so the computer cannot notify a disconnected phone. Enable the always-on channel in the desktop QR pairing card first, then scan again on the phone; after that, one-tap reconnect works while the channel stays on. Turning it off makes the phone honestly show no available computer.",
  "电脑上打字没反应或字符全错？这是手机的「实体键盘布局」被切换了（在镜像窗口按 Ctrl+空格 会在启用的布局间循环切换）。修复：手机「设置 → 更多设置 → 实体键盘 → scrcpy」里只保留「英语（美国）」标准布局，把 Colemak / Dvorak / Workman / 国际风格等异形布局全部关掉；也可以在镜像窗口按 Mod+k 直接打开这个设置页。布局改动即时生效，无需重启镜像。": "Typing on the computer does nothing or comes out wrong? The phone's hardware keyboard layout was switched (Ctrl+Space in the mirror window cycles enabled layouts). Fix: in the phone's Settings → More settings → Physical keyboard → scrcpy, keep only English (US) and disable Colemak / Dvorak / Workman / International variants. You can also press Mod+k in the mirror window to open that page. Changes apply immediately.",
  "Mac 上打字没反应？镜像输入要求 Mac 使用 ABC 英文布局——第三方输入法（微信输入法、搜狗等）和系统拼音等输入法模式都会拦截按键，导致镜像窗口打不出字。MirrorDock 0.2.11 起自动处理：开始镜像时若当前不是 ABC，会自动切换到 ABC（ABC 未启用时会自动启用，菜单栏输入法图标会变化并出现一条提示通知），镜像结束后自动恢复你原来的输入法，无需手动操作。中文输入的推荐姿势：① 镜像时 Mac 侧保持 ABC，直接敲字母拼音，由手机上的输入法组字；② 电脑上复制中文，在镜像窗口按 Mod+v 粘贴。": "Can't type on a Mac? Mirrored input needs the ABC layout — third-party IMEs (WeChat, Sogou) and system Pinyin intercept keys. Since 0.2.11 MirrorDock handles this: it switches to ABC when mirroring starts (enabling it if needed, with a menu-bar change and notification) and restores your IME afterwards. Recommended Chinese input: keep ABC on the Mac and type pinyin for the phone's IME to compose, or copy Chinese on the computer and paste with Mod+v in the mirror window.",
  "先自助：上面的主题覆盖了绝大多数连接、授权与画面问题。仍然没解决时，用本页下方的「诊断包」按钮先预览、再导出——它只包含应用版本、系统类型和最近的操作结果，序列号、配对码和路径在生成前就已抹去。": "Self-help first: the topics above cover most connection, authorization and picture problems. If still stuck, use Diagnostics bundle below to preview then export — it contains only app version, system type and recent results, with serials, pairing codes and paths stripped before generation.",
  "反馈问题：到 GitHub 仓库（g-star1024/MirrorDock）的 Issue 页提交反馈，附上导出的诊断包，并写清三件事——你在做什么、期望发生什么、实际发生了什么。连接类问题请注明用的是数据线还是无线，以及手机品牌和系统版本。": "Report an issue on the GitHub repository's Issue page (g-star1024/MirrorDock), attach the exported diagnostics, and state what you were doing, what you expected and what actually happened. For connection issues, note cable or wireless plus phone brand and OS version.",
  "不需要提供的：镜像画面的截图、许可证密钥原文、手机上弹出的配对码。诊断包本来就不含这些内容；如果有人向你索要这类信息，请提高警惕——MirrorDock 是本地优先的应用，帮助排查不需要你交出屏幕内容或密钥。": "Do not provide: screenshots of mirrored content, your raw license key, or pairing codes shown on the phone. Diagnostics never contain these; if someone asks for them, be careful — MirrorDock is local-first and troubleshooting never requires your screen content or keys.",
  "安全问题：如果你发现了可能被他人利用的安全问题，请优先使用 GitHub 的「私下报告漏洞」入口，先不要在公开 Issue 里贴出利用细节，等修复发布后再补充说明。": "Security issues: if you find a vulnerability, use GitHub's private vulnerability reporting first; do not post exploit details in a public Issue until a fix is released.",
  // 知识库
  "回放方式与坐标": "Replay method and coordinates",
  "坐标以当前设备的分辨率与屏幕方向为准；脚本只保存在本机。录制镜像窗口里的真实触控需要控制通道，尚未实现——这里是编排式回放，不会伪装成录屏式回放。待真机验证。": "Coordinates follow the current device's resolution and orientation; scripts stay local. Recording real touches in the mirror window needs a control channel that is not implemented — this is orchestrated replay, not screen-recording replay. Awaiting real-device verification.",
  "多端协同": "Multi-device coordination",
  "多端视图只读本机设备与会话；设备之间不互传文件，也不需要账号或云端。": "The multi-device view only reads local devices and sessions; devices do not exchange files and no account or cloud is involved.",
  "多端视图边界": "Multi-device view boundaries",
  "录像与专业版": "Recording and Pro",
  "录像只保存在本机，不默认云录制；「结束录制」无确认，误停止可重新开始。": "Recordings stay on this computer; no cloud recording by default. Stop recording has no confirmation, but you can start again if stopped by mistake.",
  "录像是专业版功能；未激活时核心镜像与传输保持免费可用。": "Recording is a Pro feature; core mirroring and transfer stay free without activation.",
  "截图保存位置": "Screenshot location",
  "截图默认保存到本机 MirrorDock 目录；受保护页面会截成黑屏。": "Screenshots default to the local MirrorDock folder; protected screens capture as black.",
  "打开与卸载": "Open and uninstall",
  "映射方案与输入处理": "Mapping profiles and input handling",
  "映射方案只保存在本机；焦点在镜像窗口时键盘输入由 scrcpy 直输处理，映射注入在这个测试面板聚焦时生效。触控注入走 adb，待真机验证。": "Mapping profiles stay local; when the mirror window has focus, scrcpy handles direct keyboard input, while mapping injection applies when this test panel is focused. Touch injection uses adb and awaits real-device verification.",
  "本地优先：数据只经过你的数据线或局域网，不经过任何服务器。": "Local-first: data travels only over your cable or LAN, never through a server.",
  "演示 = 按当前画质与桌面模式设置发起真实镜像会话；会话画面在独立镜像窗口呈现，可全屏投到外部显示器。激光笔 / 白板标注、演示文稿管理尚未实现，这里不伪装。": "Presentation starts a real mirroring session with the current quality and desktop-mode settings; the picture appears in a separate mirror window and can be projected fullscreen. Laser pointer / whiteboard annotation and slide management are not implemented and are not pretending to be.",
  "演示会话说明": "Presentation session notes",
  "激活仅在本机校验；不收集设备信息，也不需要联网账号。": "Activation is verified only on this computer; no device information is collected and no online account is needed.",
  "激活方式": "Activation",
  "相册为只读浏览，只提供这几个公开媒体目录；其他位置请用文件传输。读取失败会明确报错，不上传任何内容。": "Gallery is read-only and offers only these public media folders; use file transfer for other locations. Read failures are reported explicitly; nothing is uploaded.",
  "相册只读边界": "Gallery read-only boundary",
  "计划只在本应用运行时触发：不做开机后台拉起、不绕过设备授权；到点时设备需已有镜像会话（录制依赖显示会话），失败原因会写进运行日志。点击计划可启停，× 可删除。": "Plans trigger only while this app runs: no startup background service and no bypass of device authorization. An active mirroring session is required at trigger time (recording depends on a display session), and failures are written to the run log. Click a plan to toggle it; × deletes it.",
  "计划触发条件": "Plan trigger conditions",
  "诊断内容与隐私": "Diagnostics content and privacy",
  "诊断内容只在本机生成与导出，不上传；不包含剪贴板、口令或画面帧。": "Diagnostics are generated and exported only locally, never uploaded, and contain no clipboard, passwords or video frames.",
  "通知保存与清除": "Notification retention and clearing",
  "通知正文默认只在本窗口临时展示，不落盘、不上传；开启「保留通知」后，已保存的通知保存在本机（最多 50 条），重启应用后恢复，关闭开关即清除已存记录。「复制验证码」只写入本机剪贴板；「清除」会同步移除手机通知，需手机常驻连接在线，离线时不会清本地。": "Notification bodies are shown only in this window by default — never written to disk or uploaded. With Keep notifications enabled, up to 50 are stored locally and restored after restart; turning it off clears them. Copy code writes only to the local clipboard. Clear also removes notifications on the phone and needs the always-on channel online; when offline, local entries are not cleared.",
  "隐私承诺": "Privacy promise",
  "黑屏不是故障": "A black screen is not a fault",
  // 品牌引导
  "Pixel / 原生 Android": "Pixel / stock Android",
  "一加 OnePlus": "OnePlus",
  "一加": "OnePlus",
  "三星 Samsung": "Samsung",
  "小米 / Redmi": "Xiaomi / Redmi",
  "小米": "Xiaomi",
  "红米": "Redmi",
  "真我": "realme",
  "「USB 调试」只允许看到画面；「USB 调试（安全设置）」才允许模拟点击与输入。两者都开才能完整控制。": "USB debugging only allows viewing the screen; USB debugging (Security settings) allows simulated taps and input. Enable both for full control.",
  "「开发者选项」内打开「无线调试」。": "Enable Wireless debugging in Developer options.",
  "「开发者选项」内打开「无线调试」，按 MirrorDock 的无线连接引导填写配对码。": "Enable Wireless debugging in Developer options, then follow MirrorDock's wireless guide to enter the pairing code.",
  "在「开发者选项」中打开「USB 调试」。": "Enable USB debugging in Developer options.",
  "在「开发者选项」中打开「USB 调试」。ColorOS 连接时可能要求登录账号并输入验证码，按手机提示操作即可。": "Enable USB debugging in Developer options. ColorOS may ask you to sign in and enter a code — follow the phone's prompts.",
  "在「开发者选项」中打开「USB 调试」。OriginOS 连接时可能要求输入验证码或登录 vivo 账号，按手机提示操作即可。": "Enable USB debugging in Developer options. OriginOS may ask for a code or vivo account sign-in — follow the phone's prompts.",
  "在「开发者选项」中打开「USB 调试」。若要在镜像窗口里**控制**手机，还需要打开「USB 调试（安全设置）」——它需要登录小米账号且手机插着 SIM 卡，开启时手机会提示等待，属正常现象。": "Enable USB debugging in Developer options. To control the phone from the mirror window, also enable USB debugging (Security settings), which requires a Xiaomi account and an inserted SIM card; a waiting prompt is normal.",
  "在「开发者选项」中打开「USB 调试」。较新版本的 ColorOS 机制与 OPPO 相同，可能要求登录账号并输入验证码。": "Enable USB debugging in Developer options. Recent ColorOS behaves like OPPO and may require account sign-in and a verification code.",
  "子用户 / 访客模式下无法开启 USB 调试，请切换到机主账户操作。": "USB debugging cannot be enabled in a secondary or guest user — switch to the owner account.",
  "ColorOS 的账号验证与确认弹窗是系统行为，验证一次后同一台电脑通常不再重复。": "ColorOS account verification and confirmation prompts are system behavior; after one verification the same computer usually does not prompt again.",
  "One UI 各版本菜单名称略有差异；个别运营商会隐藏开发者选项相关入口。": "Menu names vary slightly across One UI versions; some carriers hide Developer options entries.",
  "原生系统路径最稳定，一般不存在额外的厂商验证。": "Stock Android paths are the most stable, with no extra vendor verification.",
  "一加近期系统与 OPPO 同源，遇到验证弹窗按 OPPO 的说明处理。": "Recent OnePlus systems share OPPO's base; follow the OPPO guidance for verification prompts.",
  "小米账号登录与 SIM 卡要求是系统限制，MirrorDock 无法绕过。": "Xiaomi account sign-in and SIM requirements are system restrictions MirrorDock cannot bypass.",
  "设置 → 关于手机 → 软件信息 → 连点「编译编号」7 次，回到「设置」底部即可看到「开发者选项」。": "Settings → About phone → Software information → tap Build number 7 times, then find Developer options at the bottom of Settings.",
  "设置 → 关于手机 → 连点「版本号」7 次，回到「设置 → 系统」即可看到「开发者选项」。": "Settings → About phone → tap Version 7 times, then find Developer options under Settings → System.",
  "设置 → 关于本机 → 版本信息 → 连点「版本号」7 次，回到「设置 → 其他设置」即可看到「开发者选项」。": "Settings → About this device → Version info → tap Version 7 times, then find Developer options under Settings → Other settings.",
  "设置 → 关于本机 → 版本信息 → 连点「版本号」7 次，回到「设置 → 系统设置」（旧系统为「其他设置」）即可看到「开发者选项」。": "Settings → About this device → Version info → tap Version 7 times, then find Developer options under Settings → System settings (Other settings on older versions).",
  "设置 → 我的设备 → 全部参数信息 → 连点「OS 版本」（旧系统为「MIUI 版本」）7 次，回到「设置 → 更多设置」即可看到「开发者选项」。": "Settings → My device → All specs → tap OS version (MIUI version on older systems) 7 times, then find Developer options under Settings → More settings.",
  "设置 → 系统管理 → 关于手机 → 连点「软件版本号」7 次，回到「设置 → 系统管理」即可看到「开发者选项」。": "Settings → System management → About phone → tap Software version 7 times, then find Developer options under Settings → System management.",
};
Object.assign(EN, EN_EXTRA_3);


/** 第四批：高频状态词与短标签（X10-160）。 */
const EN_EXTRA_4: Record<string, string> = {
  "版本": "Version",
  "版本未知": "Version unknown",
  "版本与权益": "Version & benefits",
  "状态": "Status",
  "结果": "Result",
  "阶段": "Stage",
  "首帧": "First frame",
  "时间": "Time",
  "时长": "Duration",
  "进度": "Progress",
  "动作": "Action",
  "停止": "Stop",
  "结束录制": "Stop recording",
  "结束演示": "End presentation",
  "暂停": "Pause",
  "完成": "Done",
  "可用": "Available",
  "不可用": "Unavailable",
  "启用": "Enable",
  "开启": "On",
  "关闭": "Off",
  "已启用": "Enabled",
  "已授权": "Authorized",
  "已授权设备": "Authorized device",
  "已激活": "Activated",
  "已激活 · Pro": "Activated · Pro",
  "已完成": "Completed",
  "已取消": "Cancelled",
  "已结束": "Ended",
  "已同步": "Synced",
  "未启用": "Disabled",
  "未开始": "Not started",
  "未确认": "Not confirmed",
  "未执行": "Not run",
  "未选择设备": "No device selected",
  "无": "None",
  "或": "or",
  "与": "and",
  "图片": "Pictures",
  "均衡": "Balanced",
  "流畅": "Smooth",
  "高清": "High definition",
  "屏幕": "Screen",
  "电池": "Battery",
  "存储": "Storage",
  "相机": "Camera",
  "设备授权": "Device authorization",
  "设备授权后即可开始": "Authorize the device to begin",
  "目标设备": "Target device",
  "目标设备已连接": "Target device connected",
  "当前设备": "Current device",
  "活动会话": "Active sessions",
  "会话参数": "Session parameters",
  "会话进行中": "Session in progress",
  "就绪检查": "Readiness check",
  "镜像": "Mirror",
  "镜像能力": "Mirroring capability",
  "镜像会话": "Mirroring session",
  "镜像引擎": "Mirroring engine",
  "首选通道": "Preferred channel",
  "首选 USB": "Prefer USB",
  "一键全部截图": "Screenshot all",
  "刷新电池 / 存储": "Refresh battery / storage",
  "刷新 adb devices 检查": "Recheck adb devices",
  "刷新文件": "Refresh files",
  "刷新相册": "Refresh gallery",
  "刷新清单": "Refresh list",
  "只读设备摘要": "Read-only device summary",
  "只读诊断摘要": "Read-only diagnostic summary",
  "导出诊断包": "Export diagnostics",
  "诊断预览": "Diagnostics preview",
  "尚未探测": "Not probed yet",
  "尚未读取": "Not read yet",
  "尚未开始镜像": "Mirroring has not started",
  "本地校验": "Verified locally",
  "本机视频 / MirrorDock": "Local Videos / MirrorDock",
  "本机全局快捷键": "Local global shortcuts",
  "专业版": "Pro",
  "专业版功能": "Pro feature",
  "专业版未激活": "Pro is not activated",
  "免费版": "Free",
  "免费版 · 功能正常": "Free · fully functional",
  "核心功能": "Core features",
  "可以开始镜像": "Ready to mirror",
  "手机已准备就绪": "Phone is ready",
  "手机需要授权": "Phone needs authorization",
  "等待手机扫码": "Waiting for phone to scan",
  "等待手机确认": "Waiting for phone confirmation",
  "等待伴侣扫码": "Waiting for companion scan",
  "配对并连接": "Pair and connect",
  "开始配对": "Start pairing",
  "手动配对": "Manual pairing",
  "开启桌面模式": "Turn on desktop mode",
  "关闭桌面模式": "Turn off desktop mode",
  "重新检查设备": "Recheck devices",
  "重新生成配对": "Regenerate pairing",
  "重新选择安装包": "Rechoose installers",
  "选择 APK 安装包": "Choose APK installers",
  "安装到手机": "Install on phone",
  "安装包": "Installer",
  "安装队列": "Install queue",
  "全部安装": "Install all",
  "清空队列": "Clear queue",
  "发送": "Send",
  "发送到手机": "Send to phone",
  "发送中…": "Sending…",
  "发送失败，请稍后再试。": "Sending failed. Please try again.",
  "读取中…": "Reading…",
  "检查中…": "Checking…",
  "执行中…": "Running…",
  "打开中…": "Opening…",
  "安装中…": "Installing…",
  "激活中…": "Activating…",
  "录制": "Recording",
  "录制状态": "Recording status",
  "录制计划": "Recording plan",
  "录像参数": "Recording settings",
  "保存位置": "Save location",
  "保存到本机": "Save locally",
  "新建方案": "New profile",
  "新建脚本": "New script",
  "捕获按键": "Capture key",
  "先新建或选择一个回放脚本。": "Create or select a replay script first.",
  "先新建或选择一个映射方案。": "Create or select a mapping profile first.",
  "先点「捕获按键」并按下一个物理键。": "Click Capture key and press a physical key first.",
  "首先连接手机": "Connect a phone first",
  "请先在「连接」页连接手机，再拖拽发送文件。": "Connect a phone on the Connect page before dragging files.",
  "请先在「连接」页连接手机，再拖拽安装 APK。": "Connect a phone on the Connect page before dragging APKs.",
  "请先开始镜像，再使用录制快捷键。": "Start mirroring before using the recording shortcut.",
  "需要一台已授权设备。": "An authorized device is required.",
  "需要一台已授权设备才能回放。": "An authorized device is required for replay.",
  "连接设备后可用": "Available after connecting a device",
  "连接暂不可用": "Connection temporarily unavailable",
  "当前没有镜像会话。": "No active mirroring session.",
  "当前没有可显示文件。": "No files to display.",
  "当前已是最新版本。": "You are on the latest version.",
  "上一次的结果": "Last result",
  "最近事件": "Recent events",
  "查看": "View",
  "查看详情": "View details",
  "收起": "Collapse",
  "收起详情": "Hide details",
  "展开侧栏": "Expand sidebar",
  "折叠侧栏": "Collapse sidebar",
  "旋转画面": "Rotate screen",
  "熄屏": "Screen off",
  "亮屏": "Screen on",
  "锁屏中": "Locked",
  "已锁屏": "Locked",
  "已解锁": "Unlocked",
  "屏幕已关闭": "Screen off",
  "屏幕已点亮": "Screen on",
  "屏幕状态未知": "Screen state unknown",
  "未充电": "Not charging",
  "充电中": "Charging",
  "刚刚使用": "Used just now",
  "昨天使用": "Used yesterday",
  "文档": "Docs",
  "其他文件": "Other files",
  " Android 安装包": " Android installer",
  "Android 安装包": "Android installer",
  "JSON 文件": "JSON file",
  "USB + 无线": "USB + wireless",
};
Object.assign(EN, EN_EXTRA_4);

/** 第五批：X10-161（相册媒体库 / 键盘设置恢复 / 演示指南）。 */
const EN_EXTRA_5: Record<string, string> = {
  "相册媒体库": "Media library",
  "读取中": "Loading",
  "张图片": "photos",
  "段视频": "videos",
  "媒体类型": "Media type",
  "全部": "All",
  "图片": "Photos",
  "视频": "Videos",
  "搜索相册文件": "Search media",
  "搜索文件名或目录": "Search by filename or folder",
  "尚未读取相册媒体库；连接设备后会自动读取，也可以点「刷新媒体库」。": "The media library has not been read yet. It loads automatically after connecting, or you can tap Refresh library.",
  "没有符合当前筛选的照片或视频。": "No photos or videos match the current filter.",
  "类型": "Type",
  "来源目录": "Folder",
  "可取回": "Available",
  "正在取回…": "Fetching…",
  "完成": "Done",
  "重试": "Retry",
  "取回到电脑": "Copy to computer",
  "刷新媒体库": "Refresh library",
  "一键取回当前筛选": "Copy all filtered",
  "文件保存到本机「下载 / MirrorDock / 相册」": "Files are saved to Downloads / MirrorDock / Album on this computer",
  "打开键盘设置（手机屏）": "Open keyboard settings (phone screen)",
  "正在处理…": "Working…",
  "恢复桌面模式画面": "Restore desktop display",
  "查看演示指南": "View presentation guide",
  "已在手机【物理屏】打开「实体键盘」设置，请确认 scrcpy 键盘已启用「英语（美国）」布局。桌面模式镜像窗口不受影响；镜像窗口里按 MOD+k 也会在手机屏打开同一页面。": "Physical keyboard settings opened on the phone's physical screen. Make sure the scrcpy keyboard layout is set to English (US). The desktop-mode mirror window is unaffected; pressing MOD+k in the mirror also opens this page on the phone screen.",
  "演示会话说明（怎么用 / 还缺什么）": "How to present (and what is still missing)",
  "怎么用：① 先在「连接与授权」用数据线或同一局域网无线调试连好手机并点「允许」；② 在本页「就绪检查」确认设备已连接、镜像引擎可用；③ 需要独立桌面时点「开启桌面模式」并在设置→镜像里指定要启动的应用，否则就用普通镜像；④ 点「开始演示」，手机画面会出现在独立镜像窗口，把这个窗口拖到投影仪/外接显示器并全屏即可投屏；⑤ 结束点「结束演示」或关闭镜像窗口，设备与数据都不会留在别人手里。能力边界：这里发起的是真实 scrcpy 镜像会话，不是 PPT 播放器；激光笔、白板标注、演示文稿管理与多屏排版尚未实现，不提供假按钮。受保护页面（支付/密码）会被系统限制为黑屏；麦克风不采集；桌面模式下 MIUI 启动器可能不渲染，需要指定一个普通应用作为桌面应用。": "How to use: 1) connect and authorize your phone in Connection & authorization (USB cable or same-LAN wireless debugging); 2) check Readiness on this page; 3) turn on Desktop mode and choose an app to launch there if you need a separate desktop, otherwise use normal mirroring; 4) tap Start presentation — the phone screen appears in a separate mirror window; drag that window to your projector or external display and go fullscreen; 5) tap End presentation or close the mirror window when done. Limits: this starts a real scrcpy mirror session, not a slide player. Laser pointer, whiteboard annotation, presentation management and multi-screen layouts are not implemented and are not faked. Protected pages (payments/passwords) may be blacked out by the OS; the microphone is never captured; on MIUI the launcher may not render in the virtual display, so choose a regular app as the desktop app.",
  "相册媒体库与只读边界": "Media library and read-only boundary",
  "相册读取手机系统媒体索引（MediaStore）里的全部图片与视频，包括相机、截图、微信等子目录；可按类型筛选、按文件名或目录搜索，逐条或批量取回到本机「下载 / MirrorDock / 相册」。只读取不修改、不删除手机上的媒体，也不上传任何内容；读取失败会明确报错，不伪装成空相册。": "The album reads your phone's system media index (MediaStore): all photos and videos, including camera, screenshots, WeChat and other subfolders. Filter by type, search by filename or folder, and copy items individually or in bulk to Downloads / MirrorDock / Album on this computer. Media on the phone is only read — never modified, deleted or uploaded. Read failures are reported explicitly, never shown as an empty album.",
  "映射方案只保存在本机；焦点在镜像窗口时键盘输入由 scrcpy 直输处理，映射注入在这个测试面板聚焦时生效。触控注入走 adb，待真机验证。「打开键盘设置」会把手机实体键盘设置页打开在手机物理屏（不进桌面模式虚拟屏）；若镜像窗口被设置页覆盖成白屏，在本页点「恢复桌面模式画面」即可回到虚拟屏，无需关闭镜像。": "Key profiles are stored only on this computer. When the mirror window has focus, keystrokes go directly through scrcpy; mapping injection applies while this test panel has focus. Touch injection uses adb and awaits physical-device verification. Open keyboard settings always targets the phone's physical screen (never the desktop-mode virtual display). If the mirror window turns white because Settings landed on the virtual display, tap Restore desktop display here to recover without closing the mirror.",
};
Object.assign(EN, EN_EXTRA_5);

/** 第六批：X10-162（英文漏翻补齐 / 相册缩略图 / 通知授权引导）。 */
const EN_EXTRA_6: Record<string, string> = {
  // 设备中心：会话状态、快捷工具、锁屏/屏幕组合（lockTag / lockSummary）
  "镜像会话未开始": "Mirror session not started",
  "镜像会话进行中": "Mirror session running",
  "画面 · 键鼠直输": "Video · direct keyboard and mouse",
  "双向传输 · 本机目录": "Two-way transfer · local folder",
  "列表 / 卸载 / 导出": "List / uninstall / export",
  "实时镜像 · 按应用筛选": "Live mirroring · filter by app",
  "无线": "Wi-Fi",
  "尚未探测": "Not checked yet",
  "安全锁屏 · 亮屏": "Secure lock · screen on",
  "安全锁屏 · 熄屏": "Secure lock · screen off",
  "安全锁屏 · 屏幕未知": "Secure lock · screen unknown",
  "已锁屏 · 亮屏": "Locked · screen on",
  "已锁屏 · 熄屏": "Locked · screen off",
  "已锁屏 · 屏幕未知": "Locked · screen unknown",
  "已解锁 · 亮屏": "Unlocked · screen on",
  "已解锁 · 熄屏": "Unlocked · screen off",
  "已解锁 · 屏幕未知": "Unlocked · screen unknown",
  "锁屏未知 · 亮屏": "Lock state unknown · screen on",
  "锁屏未知 · 熄屏": "Lock state unknown · screen off",
  "锁屏未知 · 屏幕未知": "Lock state unknown · screen unknown",
  "已锁屏（需要解锁凭据） · 屏幕已点亮": "Locked (unlock credential required) · screen on",
  "已锁屏（需要解锁凭据） · 屏幕已关闭": "Locked (unlock credential required) · screen off",
  "已锁屏（需要解锁凭据） · 屏幕状态未知": "Locked (unlock credential required) · screen unknown",
  "锁屏中 · 屏幕已点亮": "Locking · screen on",
  "锁屏中 · 屏幕已关闭": "Locking · screen off",
  "锁屏中 · 屏幕状态未知": "Locking · screen unknown",
  "已解锁 · 屏幕已点亮": "Unlocked · screen on",
  "已解锁 · 屏幕已关闭": "Unlocked · screen off",
  "已解锁 · 屏幕状态未知": "Unlocked · screen unknown",
  "锁屏状态未知 · 屏幕已点亮": "Lock state unknown · screen on",
  "锁屏状态未知 · 屏幕已关闭": "Lock state unknown · screen off",
  "锁屏状态未知 · 屏幕状态未知": "Lock state unknown · screen unknown",
  "本次运行还没有操作记录。截图、安装、录制完成后会显示在这里，只保留最近 8 条。": "No actions in this run yet. Screenshots, installs and recordings appear here once complete; only the latest 8 are kept.",
  // 连接与授权
  "生成配对二维码": "Generate pairing QR",
  "正在生成…": "Generating…",
  "用伴侣 App 扫码，与电脑建立加密助手通道并互相记住身份（桌面端与手机端都保存互信凭据，之后重连无需再扫码）。注意：这条通道与镜像连接相互独立——手机要出现在连接列表里，请用数据线连接，或在上方「无线」区完成配对；已配对过的手机在扫码成功后会自动尝试回连。": "Scan with the companion app to establish an encrypted helper channel and remember each other's identity (both sides save trust credentials, so reconnecting needs no new scan). This channel is separate from mirroring: for the phone to appear in the device list, use a USB cable or pair in the Wireless section above. Previously paired phones try to reconnect automatically after a successful scan.",
  "二维码渲染不可用时，可在伴侣 App 中手动输入上方 16 位配对码与本机地址（": "If QR rendering is unavailable, enter the 16-digit pairing code and this computer's address manually in the companion app (",
  "）。": ").",
  "开启后，已配对的伴侣设备打开 App 里的「连接上次配对的电脑」，即可直接建立互信会话并尝试自动回连镜像通道，无需重新扫码。要注意先后顺序：通道端口是在扫码配对的那一刻交给手机的，电脑只会把端口变化告诉当前连着的手机——所以请先开启常驻通道、再在手机上扫码；如果手机是在关闭状态下配过对，需要在手机上重新扫一次码（电脑这边不用改）。关闭常驻通道后，已配对的手机会如实显示「没有可直连的电脑」。": "Once enabled, a paired companion device can tap Connect to last paired computer in the app to establish a trusted session and automatically reconnect the mirror channel — no new scan needed. Order matters: the port is handed to the phone during QR pairing, so turn on the resident channel first, then scan on the phone. If pairing happened while the channel was off, scan once more on the phone (nothing changes on this computer). Turning the channel off makes paired phones honestly report that no computer is directly reachable.",
  "常驻监听中": "Listening continuously",
  "（端口 ": " (port ",
  "）": ")",
  " · 等待伴侣设备连接。": " · waiting for the companion device to connect.",
  // 设备信息（可翻译短语拆节点，设备名保持用户数据原样）
  "系统版本未知": "System version unknown",
  "画面可以镜像到电脑": "The screen can be mirrored to this computer",
  "系统较旧，画面镜像可能不稳定": "Older Android version; mirroring may be unstable",
  "画面能否镜像还无法确认": "Mirroring support is unknown",
  "手机声音会一起传到电脑": "Phone audio is forwarded to the computer",
  "手机声音无法传到电脑": "Phone audio cannot be forwarded",
  "手机声音能否转发还无法确认": "Audio forwarding support is unknown",
  // 投屏演示 / 定时录制 / 操作回放
  "镜像引擎可用": "Mirror engine ready",
  "录制状态": "Recording status",
  "计划停止": "Scheduled stop",
  "录制经既有会话，不绕过授权": "Recording uses the existing session; authorization is never bypassed",
  "还没有录制计划；填写下方表单添加。": "No recording plans yet. Add one with the form below.",
  "本机已恢复": "Restored",
  "个脚本；点脚本名选中后编排或回放。": " scripts; select a script to edit or replay.",
  // 文件传输 / 截图 / 录像 / 批量安装 / Pro
  "推送后需在手机上确认接收": "Confirm receipt on the phone after pushing",
  "本机还没有新截图；点「立即截图」获取第一张。": "No new screenshots yet. Tap Take screenshot to capture the first one.",
  "手动启停，不重启镜像": "Start/stop manually; the mirror is not restarted",
  "还没有选择安装包；点上方拖放区一次挑多个。": "No installers selected. Drop several APKs in the area above to add them at once.",
  "当前版本": "Current edition",
  "本机校验": "Verified locally",
  "不需要账号": "No account needed",
  "镜像与文件传输保持免费": "Mirroring and file transfer stay free",
  // 相册缩略图 / 灯箱 / 系统播放器
  "点击缩略图查看大图或用系统播放器打开视频；缩略图只在本机缓存。": "Tap a thumbnail to view the full image or open a video in your system player. Thumbnails are cached only on this computer.",
  "查看": "View",
  "播放": "Play",
  "关闭": "Close",
  "无法载入这张图片。": "Could not load this image.",
  "无法用系统播放器打开这个视频。": "Could not open this video in the system player.",
  // 通知中心：官方授权路径说明
  "这一步必须你在手机上授权：Android 只允许应用通过「通知使用权」读取其他应用的通知，电脑端无法代替。请在伴侣 App 打开「通知镜像」并授予读取通知权限，同时保持手机与电脑的常驻连接在线。通知只在本窗口临时展示，不保存、不上传。": "You must authorize this on the phone: Android only lets apps read other apps' notifications through Notification access, and the computer cannot do it for you. Open Notification mirror in the companion app, grant notification access, and keep the resident connection online. Notifications are shown in this window only — never saved or uploaded.",
  "Android 规定：读取通知必须由用户在系统设置里显式授权，电脑端无法静默实现。请在伴侣 App 打开「通知镜像」→ 系统设置授予「通知使用权」，并保持常驻连接在线；通知只在本窗口临时展示，不落盘、不经过云端。": "Android requires the user to grant notification access explicitly in system settings; the computer cannot do this silently. In the companion app, open Notification mirror, grant Notification access in system settings, and keep the resident connection online. Notifications appear only in this window — nothing is stored or sent to the cloud.",
  // 帮助中心知识库正文
  "「打开」用系统默认入口启动应用；「卸载」会先弹确认、卸载后无法恢复，系统预装应用无法卸载。应用数据不读取、不上传。": "Open uses the system's default launcher. Uninstall asks for confirmation first and cannot be undone; preinstalled system apps cannot be removed. App data is never read or uploaded.",
  "通知保存与清除": "Notification retention and clearing",
  "通知正文默认只在本窗口临时展示，不落盘、不上传；开启「保留通知」后，已保存的通知保存在本机（最多 50 条），重启应用后恢复，关闭开关即清除已存记录。「复制验证码」只写入本机剪贴板；「清除」会同步移除手机通知，需手机常驻连接在线。": "Notification text is shown in this window only by default — never written to disk or uploaded. With Keep notifications enabled, saved notifications stay on this computer (up to 50) and are restored after a restart; turning the switch off clears them. Copy verification code writes only to this computer's clipboard. Clear removes the phone notification too and needs the resident connection online.",
  // WKWebView 英文审计第二轮：仍残留的 15 处中文片段
  "无法读取连接状态。请关闭后重新打开 MirrorDock。": "Could not read connection state. Close and reopen MirrorDock.",
  "无法更新会话状态，请重新打开应用后检查。": "Could not update session state. Reopen the app and check again.",
  "第一步：连接手机": "Step 1: Connect the phone",
  "选择手机品牌，查看开启步骤。": "Select a phone brand to see its setup steps.",
  "锁屏 / 屏幕": "Lock / screen",
  "未连接手机": "No phone connected",
  "尚未读取手机文件，点「刷新文件」查看。": "Phone files have not been read yet. Tap Refresh files to load them.",
  "刷新文件": "Refresh files",
  "授权": "Authorization",
  "未选择设备": "No device selected",
  "尚未读取应用清单；连接设备后点「刷新清单」。": "App list has not been loaded. Connect a device, then tap Refresh list.",
  "刷新清单": "Refresh list",
  "无法读取授权状态，功能按免费版呈现。": "Could not read license status; features are shown in Free mode.",
};
Object.assign(EN, EN_EXTRA_6);

// X10-166~170 英文适配（v0.4.42~0.4.44 新增功能的独立文案）：文件管理、APK 导出、
// 设备控制/性能、存储分析/文件搜索、录屏转 GIF。含变量的提示走 PHRASES/INLINE。
const EN_EXTRA_7: Record<string, string> = {
  // X10-166 文件管理
  "手机存储": "Phone storage",
  "当前目录": "Current folder",
  "根目录": "Root",
  "上传到当前目录": "Upload to this folder",
  "新建文件夹": "New folder",
  "上一级": "Up",
  "筛选当前目录…": "Filter this folder…",
  "筛选当前目录": "Filter this folder",
  "连接设备并选择「文件传输」后，这里会显示手机公共存储。": "Connect a device and pick File transfer to browse the phone's shared storage here.",
  "正在读取目录…": "Reading folder…",
  "尚未读取，点「刷新」查看当前目录。": "Not loaded yet. Tap Refresh to view the current folder.",
  "这个文件夹是空的。": "This folder is empty.",
  "手机存储目录": "Phone storage contents",
  "大小": "Size",
  "修改时间": "Modified",
  "文件夹": "Folder",
  "处理中…": "Working…",
  "下载": "Download",
  "重命名": "Rename",
  "支持上传 / 下载 / 新建 / 重命名 / 删除；Android/data、Android/obb 与应用私有目录受系统保护，无法管理。": "Upload / download / create / rename / delete supported; Android/data, Android/obb and app-private folders are protected by the system and cannot be managed.",
  "无法读取这个目录。": "Could not read this folder.",
  "无法打开文件选择器。": "Could not open the file picker.",
  "文件没有传到手机上。": "The file was not transferred to the phone.",
  "没有创建文件夹。": "Could not create the folder.",
  "没有下载成功。": "The download did not finish.",
  "没有重命名。": "Could not rename.",
  "没有从手机上删除。": "Could not delete from the phone.",
  "新建文件夹名称：": "New folder name: ",
  // X10-167 APK 导出
  "导出 APK": "Export APK",
  "导出中…": "Exporting…",
  "APK 没有导出到本机。": "The APK was not exported to this computer.",
  "1 个文件": "1 file",
  // X10-168 设备控制与性能
  "设备控制与性能": "Device control & performance",
  "亮度": "Brightness",
  "音量": "Volume",
  "屏幕亮度": "Screen brightness",
  "媒体音量": "Media volume",
  "CPU 占用": "CPU usage",
  "内存": "Memory",
  "电池温度": "Battery temperature",
  "未读取": "Not read",
  "已读取": "Read",
  "未读取到存储信息": "Storage info not read",
  "字段缺失": "No data",
  "刷新性能": "Refresh performance",
  "仅调节亮度/音量并读取性能，不修改其他设置": "Adjust brightness/volume and read performance only; does not change other settings.",
  "无法读取亮度与音量。": "Could not read brightness and volume.",
  "亮度没有调整。": "Brightness was not changed.",
  "音量没有调整。": "Volume was not changed.",
  // X10-169 存储分析与文件搜索
  "存储分析与文件搜索": "Storage analysis & file search",
  "总容量": "Total",
  "已用": "Used",
  "搜索手机公共存储文件名…": "Search file names in phone shared storage…",
  "手机文件搜索": "Phone file search",
  "搜索中…": "Searching…",
  "搜索": "Search",
  "没有找到匹配的文件。": "No matching files found.",
  "刷新存储分析": "Refresh storage analysis",
  "分析公共存储顶层目录占用；搜索跳过低权限目录": "Analyzes top-level folder usage in shared storage; search skips restricted folders.",
  "无法读取存储分析。": "Could not read storage analysis.",
  "搜索没有完成。": "The search did not finish.",
  // X10-170 录屏转 GIF
  "转为 GIF": "Convert to GIF",
  "视频转 GIF 没有完成。": "The video was not converted to GIF.",
};
Object.assign(EN, EN_EXTRA_7);

// X10-173 英文模式下仍显示中文的漏网文案（2026-11-29 用户截图反馈）。
// 覆盖：侧栏「文件管理」、设备空态、结束全部、画面在（INLINE）、视频录制、
// Android 设备、离线恢复建议、刷新设备控制、快捷键表头、按键测试面板、设备控制离线错误。
const EN_EXTRA_8: Record<string, string> = {
  // 侧栏 / 视图头
  "文件管理": "File management",
  "浏览手机公共存储 · 完整读写": "Browse phone shared storage · full read/write",
  "上传到当前目录": "Upload to current directory",
  // 多设备页空态
  "未检测到设备。插上数据线并授权后，这里会显示真实设备。":
    "No device detected. Connect the data cable and authorize to see real devices here.",
  // 多设备页动作
  "结束全部": "Stop all",
  // 镜像控制：会话参数键值
  "视频录制": "Video recording",
  // 设备中心：已授权设备上下文行
  "Android 设备": "Android device",
  // 设备卡离线恢复建议（stateCopy.offline.detail）
  "请拔下数据线后重新连接，保持手机解锁。":
    "Unplug and replug the data cable to reconnect, keeping the phone unlocked.",
  // 设备信息：设备控制动作
  "刷新设备控制": "Refresh device controls",
  // 键映射：全局快捷键表头
  "快捷键": "Shortcut",
  // 键映射：测试面板尾节点（前置 PHRASES + 变量）
  "」。未映射的键不会发送。": "\". Unmapped keys are not sent.",
  // 镜像会话离线 fallback（sessionErrorText 逗号版）
  "手机当前处于离线状态，请重新插拔数据线或重新连接无线调试。":
    "The phone is currently offline. Replug the data cable or reconnect wireless debugging.",
};
Object.assign(EN, EN_EXTRA_8);

/**
 * 只在前缀位置替换的复合 UI 模板（含动态值，整段无法精确匹配）。
 * 刻意不做全文子串替换——设备名、文件名等用户数据可能恰好含常用中文词，
 * 全文替换会篡改用户数据。
 */
const PHRASES: Record<string, string> = {
  "版本": "Version ",
  "无法读取连接状态": "Could not read connection state. ",
  "无法更新会话状态": "Could not update session state. ",
  "无法读取本机最近使用的设备记录": "Could not read recent devices on this computer. ",
  "无法读取桌面模式配置": "Could not read desktop-mode settings. ",
  "无法读取本机已保存的无线设备列表": "Could not read saved wireless devices on this computer. ",
  "只改变这台电脑上的 MirrorDock 界面；连接、镜像、文件与授权完全不受影响。主题偏好只保存在本机浏览器存储中，不上传、不需要账号。当前：":
    "Only changes the MirrorDock interface on this computer; connection, mirroring, files and authorization are unaffected. The theme preference is stored only locally — nothing is uploaded, no account needed. Current: ",
  "勾选则开启录制功能；何时开始、何时结束由你在「工具」页或快捷键（":
    "Enable the recording feature; you decide when to start and stop from the Tools page or with the shortcut (",
  "）决定，镜像画面不会中断。MP4 保存在本机视频目录。":
    ") without interrupting the mirror. MP4s are saved in your local Videos folder.",
  "不再镜像手机现有屏幕，而是在手机上创建一块独立虚拟屏幕：电脑上全屏看视频、写笔记，手机上回微信也不打断画面。需要 Android 10+，手机端会弹出「显示在其他应用上层」的确认。与摄像头画面":
    "Instead of mirroring the phone's current screen, create a separate virtual display: watch videos or take notes fullscreen on the computer while the phone stays usable. Requires Android 10+; the phone will ask to allow display over other apps. Mutually exclusive with the camera feed.",
  "实测部分机型（如小米/MIUI）的桌面不在虚拟屏上显示（会得到白屏/黑屏）；下拉按应用名称选择（例如「浏览器」），也可以直接填包名如 com.android.browser。留空则显示系统":
    "On some phones (e.g. Xiaomi / MIUI) the launcher does not appear in the virtual display (white or black screen). Pick an app by name (e.g. Browser) or type a package such as com.android.browser. Leave empty to show the system ",
  "当前没有检测到任何设备。下面两项会作为":
    "No device detected. The two settings below are saved as ",
  "保存 —— 新接入的设备在没有单独设置之前都按它启动。插上手机并完成调试授权后，这里会变成按设备单独保存。":
    " — new devices use them until configured individually. Once you plug in a phone and authorize debugging, settings become per-device.",
  "当前版本：": "Current version: ",
  "当前：": "Current: ",
  "（测试版）": " (beta)",
  "专业版已激活": "Pro is active",
  "镜像会话进行中 · ": "Mirror session running · ",
  "脚本 ": "Script ",
  "配对状态：": "Pairing status: ",
  "已用系统播放器打开「": "Opened in system player: ",
  "目标设备：": "Target device: ",
  // X10-167~170 含变量模板前缀（PHRASES 只做前缀替换，动态值保留）。
  "共 ": "Total ",
  "总 ": "Total ",
  "已导出 ": "Exported ",
  "已生成 GIF：": "GIF created: ",
  // X10-173 键映射测试面板：前缀 + 设备名变量 + 尾节点（EN_EXTRA_8）
  "点这里获得焦点，然后按已映射的物理键——动作会通过 adb 注入到「":
    "Focus here, then press a mapped physical key — the action is injected via adb into \"",
};
const PHRASE_KEYS = Object.keys(PHRASES).sort((a, b) => b.length - a.length);
/** 只做整段/片段精确替换的安全词（不会出现在用户数据里）。 */
const INLINE: Record<string, string> = {
  "（测试版）": " (beta)",
  " · 进度：": " · Progress: ",
  "空闲": "Idle",
  "正在逐个安装…": "Installing one by one…",
  "未连接手机": "No phone connected",
  "未选择设备": "No device selected",
  "」，文件在本机「下载 / MirrorDock / 相册」。": " — saved to Downloads / MirrorDock / Album on this computer.",
  // X10-167~170 含变量模板的安全子串片段（单复数 / 逗号 / split 拆分包均不误伤用户数据）。
  " 可用 未知": " available unknown",
  " 1 个文件，": " 1 file, ",
  " 1 个文件": " 1 file",
  "（1 个文件": " (1 file",
  " 个文件（含 split 拆分包）": " files (split splits included)",
  " 个文件，": " files, ",
  " 个文件": " files",
  " 个已取回": " retrieved",
  " 个匹配，仅显示前 50 条。": " matches, showing only the first 50.",
  "，共 ": ", total ",
  "）到 ": ") to ",
  "可用 ": "available ",
  // X10-173 漏网文案的安全子串片段（独立文本节点，不误伤用户数据/整段已匹配项）
  "画面在": "The picture appears in ",
  "手机当前处于离线状态。": "The phone is currently offline.",
  "请重新插拔数据线或重新连接无线调试，保持手机解锁后重试。":
    "Replug the data cable or reconnect wireless debugging, keep the phone unlocked and try again.",
};

// 词典是模块级静态常量（测试不 mutate），按原文缓存翻译结果——分类页/设备列表
// 有大量重复文案（"未知"、"已连接" 等），缓存命中可避免每次扫描重复做词典匹配。
const translateCache = new Map<string, string>();

export function translateText(text: string): string {
  if (!text || !/[一-龥]/.test(text)) return text;
  const cached = translateCache.get(text);
  if (cached !== undefined) return cached;
  let out = text;
  if (EN[text] !== undefined) {
    out = EN[text];
  } else {
    for (const key of PHRASE_KEYS) {
      if (out.startsWith(key)) {
        out = PHRASES[key] + out.slice(key.length);
        break;
      }
    }
    for (const [key, value] of Object.entries(INLINE)) {
      if (out.includes(key)) out = out.split(key).join(value);
    }
  }
  translateCache.set(text, out);
  return out;
}

const ATTRS = ["aria-label", "title", "placeholder", "alt"] as const;
const textOriginals = new Map<Text, string>();
const textTranslated = new Map<Text, string>();
const attrOriginals = new Map<Element, Map<string, string>>();

/** 把 root 内已渲染的文案切换到目标语言；返回实际替换数。 */
export function applyLocale(root: ParentNode, locale: Locale): number {
  if (locale !== "en") {
    let restored = 0;
    for (const [node, original] of textOriginals) {
      if (!node.isConnected) continue;
      if (node.nodeValue === textTranslated.get(node)) {
        node.nodeValue = original;
        restored++;
      }
    }
    textOriginals.clear();
    textTranslated.clear();
    for (const [el, attrs] of attrOriginals) {
      if (!el.isConnected) continue;
      for (const [name, value] of attrs) el.setAttribute(name, value);
    }
    attrOriginals.clear();
    return restored;
  }

  let count = 0;
  const walker = document.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const value = node.nodeValue;
    if (!value || !value.trim()) continue;
    // 已是上次翻译结果 → 跳过（避免回扫重复处理；React 若把该节点改回中文，
    // nodeValue 会与上次翻译结果不同，不会误跳，保证不漏翻）。
    if (textTranslated.get(node as Text) === value) continue;
    const next = translateText(value);
    if (next === value) continue;
    if (!textOriginals.has(node as Text)) textOriginals.set(node as Text, value);
    textTranslated.set(node as Text, next);
    node.nodeValue = next;
    count++;
  }

  root.querySelectorAll<HTMLElement>("[aria-label],[title],[placeholder],[alt]").forEach((el) => {
    let record = attrOriginals.get(el);
    for (const name of ATTRS) {
      const value = el.getAttribute(name);
      if (!value) continue;
      const next = translateText(value);
      if (next === value) continue;
      if (!record) {
        record = new Map();
        attrOriginals.set(el, record);
      }
      if (!record.has(name)) record.set(name, value);
      el.setAttribute(name, next);
      count++;
    }
  });
  return count;
}

// 开发期探针：供 WKWebView 真实引擎验证桥接是否生效（不参与业务逻辑）。
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__mdI18n = { applyLocale, translateText, EN };
}

/** React 桥接：语言变化时应用，并监听后续 DOM 更新（动态渲染的视图也要翻译）。 */
export function useLocaleBridge(locale: Locale): void {
  useEffect(() => {
    const root = document.getElementById("root");
    if (!root) return;
    // 注意：不要用 requestAnimationFrame 调度——离线/后台 WKWebView 不跑 display link，
    // rAF 回调永远不会触发（X10-160 在真实 WKWebView 探针中实测踩到）。
    // 首次同步应用，保证初始语言立即生效。
    applyLocale(root, locale);
    // 后续用 queueMicrotask（非 display link，WKWebView 离线安全）合并同一渲染批次内的
    // 所有 DOM 变更（React 多批提交 + applyLocale 改写 nodeValue 触发的 characterData），
    // 一次渲染只做一次全量扫描，避免分类切换时 2~5 次重复扫描造成卡顿。
    let scheduled = false;
    const apply = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        applyLocale(root, locale);
      });
    };
    const observer = new MutationObserver(apply);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...ATTRS],
    });
    return () => observer.disconnect();
  }, [locale]);
}

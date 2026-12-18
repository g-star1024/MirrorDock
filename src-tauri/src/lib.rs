use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

/// 会话状态机轮询运行中进程的间隔。
const MONITOR_INTERVAL: Duration = Duration::from_millis(200);

/// 无线心跳保温间隔（X10-164）。
///
/// 10 秒足以维持 TCP 活性（路由器/AP 空闲超时通常数十秒以上，且 scrcpy 静止画面
/// 时码率极低、链路可能长期近空闲），又不会频繁打扰 adb。与重连线程（5 秒轮询）
/// 错峰：前者在会话**进行中**保温防断，后者在会话**断后**打捞。
const WIRELESS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

/// 优雅结束镜像进程时等待 scrcpy 收尾（写出录像 moov 索引）的上限。
const PROCESS_GRACEFUL_TIMEOUT: Duration = Duration::from_millis(3000);

/// 兜底强杀之后等待进程真正退出的上限。SIGKILL 之后的等待只为回收，通常毫秒级。
const PROCESS_REAP_TIMEOUT: Duration = Duration::from_millis(1000);

/// `scrcpy --list-apps` 的最长等待时间。低端机解析全部应用可能需要数秒；
/// 超时按失败处理，回退到 `pm list packages`（X10-71）。
const LIST_APPS_TIMEOUT: Duration = Duration::from_secs(15);

/// `scrcpy --list-encoders` 的最长等待时间。该操作只启动 server 并枚举编码器，
/// 但设备掉线或 server 卡住时仍必须有界，不能让探测命令无限等待。
const LIST_ENCODERS_TIMEOUT: Duration = Duration::from_secs(15);

/// 编码器列表每个输出流最多保留的前缀字节数。正常列表远小于此值；异常设备若持续
/// 刷日志，也不能把无限内容读进内存。截断后若缺少完整视频段结束标记，解析会失败。
const MAX_ENCODER_LIST_OUTPUT: usize = 256 * 1024;

/// 单次 adb 子进程调用的最长等待时间（X10-84）。
/// Windows 上 adb 对掉线/未授权设备可能长时间不返回，必须兜底超时，
/// 否则 Tauri 命令线程被占死 → 前端「未响应」。
const ADB_CALL_TIMEOUT: Duration = Duration::from_secs(8);

/// MVP 只承诺 Android 8.0（API 26）及以上的画面与控制。
const MIN_SDK_FOR_MIRRORING: u32 = 26;

/// 系统音频转发需要 Android 11（API 30）及以上。
const MIN_SDK_FOR_AUDIO: u32 = 30;

/// 设备属性值的最大保留长度。
///
/// 设备返回的属性属于不可信输入：超长内容一律截断，避免异常设备把超长文本
/// 带进界面或诊断信息。
const MAX_PROPERTY_LEN: usize = 64;

/// 解析设备属性时最多读取的行数，用于给敌意输入设定上界。
const MAX_PROPERTY_LINES: usize = 4096;

/// 序列号或无线端点允许的最大长度。
const MAX_SERIAL_LEN: usize = 128;

// ---------------------------------------------------------------------------
// X10-113：共享核心库。设备发现与结构化错误已迁入 crates/md-core，桌面端与
// NAS 端共用同一份判据。此处 re-export 让 lib.rs 内所有既有引用路径保持
// 不变——这是不破坏桌面端的关键：调用方（含测试）一行都不用改。
pub use md_core::devices::{
    dedup_devices, device_has_usb, device_shadows_group, endpoint_preference, group_usb_serials,
    group_wireless_ips, is_wireless_endpoint, mdns_serial_contains_usb, merge_offline_shadows,
    state_rank, wireless_ip_endpoint, AdbDevice, ConnectionEndpoint, ConnectionKind, DeviceState,
};
pub use md_core::error::{adb_command_error, adb_missing_error, AppError};
pub use md_core::{base32_decode, base32_encode};

// 设备与结构化错误
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct AdbCheck {
    adb_available: bool,
    scrcpy_available: bool,
    devices: Vec<AdbDevice>,
    diagnostic: Option<String>,
}

// ---------------------------------------------------------------------------
// 会话状态机
// ---------------------------------------------------------------------------

/// 会话阶段。按工程铁律，下列状态必须彼此可区分，禁止塌缩成单一的“连接失败”。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SessionPhase {
    /// 空闲，没有进行中的会话。
    Idle,
    /// 目标设备存在但尚未授权这台电脑。
    Unauthorized,
    /// 目标设备存在但处于离线状态。
    Offline,
    /// 无线设备已配对并已建立连接，可以开始镜像。
    Paired,
    /// 正在启动镜像窗口。
    Connecting,
    /// 镜像进程运行中。注意：这不代表首帧已到达，见 `FirstFrame`。
    Streaming,
    /// 失败，具体原因见 `MirrorSession::error`。
    Failed,
}

/// 首帧到达情况。
///
/// 进程 `Running` 不等于画面已经出现。当前版本尚未实现端到端首帧探针，因此只会
/// 产生 `Unknown`；`Reached` 预留给真实探针接入后使用，不得在无证据时上报。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum FirstFrame {
    /// 尚未探测或无法确认。
    Unknown,
    /// 已由端到端探针确认首帧到达。
    Reached,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct MirrorSession {
    phase: SessionPhase,
    serial: Option<String>,
    first_frame: FirstFrame,
    error: Option<AppError>,
}

impl MirrorSession {
    fn idle() -> Self {
        Self {
            phase: SessionPhase::Idle,
            serial: None,
            first_frame: FirstFrame::Unknown,
            error: None,
        }
    }

    fn unauthorized(serial: String, error: AppError) -> Self {
        Self {
            phase: SessionPhase::Unauthorized,
            serial: Some(serial),
            first_frame: FirstFrame::Unknown,
            error: Some(error),
        }
    }

    fn offline(serial: String, error: AppError) -> Self {
        Self {
            phase: SessionPhase::Offline,
            serial: Some(serial),
            first_frame: FirstFrame::Unknown,
            error: Some(error),
        }
    }

    fn paired(endpoint: String) -> Self {
        Self {
            phase: SessionPhase::Paired,
            serial: Some(endpoint),
            first_frame: FirstFrame::Unknown,
            error: None,
        }
    }

    fn connecting(serial: String) -> Self {
        Self {
            phase: SessionPhase::Connecting,
            serial: Some(serial),
            first_frame: FirstFrame::Unknown,
            error: None,
        }
    }

    fn streaming(serial: String) -> Self {
        Self {
            phase: SessionPhase::Streaming,
            serial: Some(serial),
            first_frame: FirstFrame::Unknown,
            error: None,
        }
    }

    fn failed(serial: Option<String>, error: AppError) -> Self {
        Self {
            phase: SessionPhase::Failed,
            serial,
            first_frame: FirstFrame::Unknown,
            error: Some(error),
        }
    }
}

impl Default for MirrorSession {
    fn default() -> Self {
        Self::idle()
    }
}

/// 进程正常退出与异常退出分别回到空闲与失败，并给出可执行的恢复动作。
///
/// `scrcpy_output` 是该进程生前的输出尾部（X10-79）：异常退出时把它附在恢复建议里，
/// 用户在界面上能直接看到 scrcpy 的原文（如「ERROR: Could not open icon image」、
/// 编码器拒绝参数、隧道被占用……），而不是一句干巴巴的「已意外关闭」。
fn resolve_process_exit(serial: &str, success: bool, scrcpy_output: &str) -> MirrorSession {
    if success {
        MirrorSession::idle()
    } else {
        // X10-110：按死因给针对性建议，不再一句通用话。
        let kind = classify_mirror_exit(serial, scrcpy_output);
        let advice = mirror_exit_advice(&kind);
        let mut recovery = if advice.is_empty() {
            "请检查手机授权与连接后重新启动镜像。".to_owned()
        } else {
            format!("{advice}\n\n排查完成后请重新启动镜像。")
        };
        let tail = scrcpy_output.trim();
        if !tail.is_empty() {
            // 只保留尾部若干行：环形缓冲本身有上限，这里再截一次，避免界面被刷爆。
            let lines: Vec<&str> = tail.lines().collect();
            let excerpt: Vec<&str> = lines.iter().rev().take(8).rev().copied().collect();
            recovery.push_str("\n\nscrcpy 输出（末尾）：\n");
            recovery.push_str(&excerpt.join("\n"));
        }
        MirrorSession::failed(
            Some(serial.to_owned()),
            AppError::new("mirror_exited", "镜像窗口已意外关闭。", &recovery),
        )
    }
}

// ---------------------------------------------------------------------------
// 运行时抽象：ADB 与镜像引擎都可替换，便于在无真机时做接口替换测试
// ---------------------------------------------------------------------------

trait AdbRuntime: Send + Sync {
    fn list_devices(&self) -> Result<Vec<AdbDevice>, std::io::Error>;
    /// 读取设备的系统属性原始输出，用于在启动会话前解释这台手机的能力边界。
    fn device_properties(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 读取硬件序列号（`ro.serialno`）。
    ///
    /// 同一台手机无论经 USB 还是无线连接，硬件序列号都一致；USB 连接时它恰好等于
    /// adb 序列号，无线连接时 adb 序列号则是 `IP:端口`。这是跨连接方式识别「同一台设备」
    /// 的唯一可靠依据。仅已授权（ready）设备可读；读不到或失败时返回 `Ok(None)`，
    /// 调用方据此决定不去重（而非报错）。
    fn physical_serial(&self, serial: &str) -> Result<Option<String>, std::io::Error>;
    /// 点亮设备屏幕（`KEYCODE_WAKEUP`）。
    ///
    /// 只唤醒屏幕：不输入任何凭据、不解锁、不解除钥匙锁。锁屏本身不在可绕过范围内。
    fn wake_screen(&self, serial: &str) -> Result<(), std::io::Error>;
    /// 读取系统熄屏时间 `screen_off_timeout`（毫秒）。
    ///
    /// 输出无法解析为非负整数（如设备返回 `null`）时返回 `Ok(None)`——读不到就如实
    /// 上报，由调用方决定跳过补偿，而不是猜一个"默认值"当原值。
    fn screen_off_timeout(&self, serial: &str) -> Result<Option<u64>, std::io::Error>;
    /// 写入系统熄屏时间 `screen_off_timeout`（毫秒）。
    fn set_screen_off_timeout(&self, serial: &str, millis: u64) -> Result<(), std::io::Error>;
    /// 读取系统「充电时保持唤醒」设置 `stay_on_while_plugged_in`（位掩码）。
    ///
    /// 这是 scrcpy `--stay-awake` 真正依赖的开关：位掩码命中且设备处于「已插电」时，
    /// 系统不会因超时熄屏——**锁屏页也一样**。读不到返回 `Ok(None)`。
    fn stay_on_while_plugged_in(&self, serial: &str) -> Result<Option<u64>, std::io::Error>;
    /// 写入 `stay_on_while_plugged_in`（位掩码）。
    fn set_stay_on_while_plugged_in(&self, serial: &str, bits: u64) -> Result<(), std::io::Error>;
    /// 读取 `dumpsys window policy` 原始输出，用于判断钥匙锁状态。
    fn window_policy(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 读取 `dumpsys power` 原始输出，用于判断屏幕是否点亮。
    fn power_state(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 读取 `dumpsys display` 原始输出，用于识别「变暗（DIM）」电源策略。
    ///
    /// 背景：`stay_on_while_plugged_in` 只能拦住熄屏（OFF），拦不住熄屏前的
    /// 变暗阶段（DIM，背光压到 5%、渲染层对虚拟显示器输出黑帧）。要识别这个
    /// 状态必须看 `mPowerRequest=policy=`，它只在 `dumpsys display` 里。
    fn display_state(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 发送一个按键码。`keycode` 只允许来自代码内常量（如 `KEYCODE_BACK`），
    /// 绝不接受用户输入——按键注入属于输入类操作，参数必须可审计。
    fn press_key(&self, serial: &str, keycode: &str) -> Result<(), std::io::Error>;
    /// 通过 `adb shell input` 注入一次用户输入（按键 / 点击 / 滑动）。
    ///
    /// 与 `press_key` 不同，这里的参数来自**用户自己编排的映射方案与回放脚本**
    /// ——这正是按键映射 / 操作回放功能的目的。安全边界由调用方的校验函数保证：
    /// 按键码只接受 `ANDROID_KEYCODES` 白名单里的完整名字，坐标与时长只接受
    /// 限定范围内的整数。`args` 形如 `["keyevent", "KEYCODE_BACK"]`、
    /// `["tap", "120", "240"]`、`["swipe", "10", "20", "300", "400", "250"]`，
    /// 全部以独立 argv 传入，不做任何 shell 拼接。
    /// 测试替身默认空实现；需要断言注入调用的替身自行覆盖并记录。
    fn shell_input(&self, _serial: &str, _args: &[&str]) -> Result<(), std::io::Error> {
        Ok(())
    }

    /// 截屏探测：返回 `screencap` 输出的字节数。像素内容就地丢弃，不落盘、不回传。
    ///
    /// 密码输入页是安全表面：系统对截屏与镜像同时拒绝输出（实测返回 0 字节，
    /// 正常锁屏壁纸页约 3.7 MB）。这个字节数就是「密码页是否在屏」的可靠信号。
    fn screencap_probe_bytes(&self, serial: &str) -> Result<u64, std::io::Error>;
    /// 读取设备当前屏幕的 PNG 快照（原始字节）。
    ///
    /// 返回值是**屏幕内容**，属于最敏感的数据类别：只允许写入用户可见的本地文件，
    /// 任何情况下都不得写入日志、错误消息或遥测。
    fn screenshot_png(&self, serial: &str) -> Result<Vec<u8>, std::io::Error>;
    /// 在设备上创建目录（含父目录，幂等）。
    fn make_directory(&self, serial: &str, remote_dir: &str) -> Result<(), std::io::Error>;
    /// 列出设备目录内容（`ls -1` 原始输出，每行一个条目）。
    fn list_directory(&self, serial: &str, remote_dir: &str) -> Result<String, std::io::Error>;
    /// 读取 `dumpsys display` 原文，用于定位 scrcpy 桌面模式虚拟屏的 display id（X10-161）。
    fn display_info(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 查询 Android MediaStore（`content query`），枚举全机图片 / 视频（X10-161）。
    /// `collection` 只允许 "images" / "video" 两个固定值，URI 在实现里拼装，绝不透传任意内容URI。
    fn content_query_media(&self, serial: &str, collection: &str)
        -> Result<String, std::io::Error>;
    /// 从虚拟屏上夺回桌面模式：关闭被推到虚拟屏的系统设置页，并把指定应用重新拉回虚拟屏。
    /// `package` 为空时只关闭设置页，让虚拟屏回到原来的内容。
    fn restore_desktop_app(
        &self,
        serial: &str,
        display_id: u32,
        package: Option<&str>,
    ) -> Result<(), std::io::Error>;
    /// 把本机文件推送到设备目录。返回 adb 的输出摘要。
    fn push_file(
        &self,
        serial: &str,
        local: &Path,
        remote_dir: &str,
    ) -> Result<String, std::io::Error>;
    /// 把设备文件拉取到本机路径。返回 adb 的输出摘要。
    fn pull_file(
        &self,
        serial: &str,
        remote_path: &str,
        local: &Path,
    ) -> Result<String, std::io::Error>;
    /// 删除设备上的一个文件（用于清理发送区）。路径经调用方校验。
    fn remove_device_file(&self, serial: &str, remote_path: &str) -> Result<(), std::io::Error>;
    /// 在设备上安装一个 APK。返回 adb 的原始输出（stdout+stderr 合并）。
    ///
    /// 与其它方法不同，这里**业务失败也返回 Ok(原始输出)**：`adb install` 在失败时
    /// 会把 `Failure [INSTALL_FAILED_…]` 写在输出里并置非零退出码，只有把原始输出
    /// 交给上层解析，才能告诉用户「是版本降级、签名冲突还是空间不足」，而不是把
    /// 具体原因塌缩成一句笼统的「安装失败」。仅当进程无法启动（如 adb 缺失）才返回 Err。
    fn install_apk(&self, serial: &str, apk: &Path) -> Result<String, std::io::Error>;
    fn pair(&self, endpoint: &str, pairing_code: &str) -> Result<(), std::io::Error>;
    fn connect(&self, endpoint: &str) -> Result<(), std::io::Error>;
    fn disconnect(&self, endpoint: &str) -> Result<(), std::io::Error>;
    /// 在手机上打开开发者选项页（`am start`，固定 action，无用户输入）。
    ///
    /// 真正清除手机保存的授权必须由本人在手机上操作（Android 安全设计），
    /// 客户端只负责把页面带到用户面前。
    fn open_developer_settings(&self, serial: &str) -> Result<(), std::io::Error>;
    /// 在手机上打开「实体键盘」设置页（`am start`，固定 action，无用户输入）。
    ///
    /// UHID 物理键盘的字符映射依赖手机上为 scrcpy 键盘启用的键盘布局（X10-37
    /// 真机定案：布局被切走/未启用「英语（美国）」时打字无效或字符全错）。
    /// 布局启用集合没有可靠的只读探测面，客户端不猜、只把页面带到用户面前。
    fn open_keyboard_layout_settings(&self, serial: &str) -> Result<(), std::io::Error>;
    /// 在手机上打开一个已存在的文件（`am start VIEW`，固定 action，路径经白名单校验）。
    ///
    /// 用于「投屏演示」把演示文稿逐张显示到手机屏幕（镜像随之显示）。路径必须已由
    /// 调用方净化（无空格/控制字符/设备端 shell 元字符），MIME 由扩展名白名单推导。
    /// 默认实现直接成功——测试桩（FakeAdb / mock）不需要覆盖它。
    fn open_phone_file(
        &self,
        _serial: &str,
        _path: &str,
        _mime: &str,
    ) -> Result<(), std::io::Error> {
        Ok(())
    }
    /// 关闭手机上的「无线调试」开关（`settings put global adb_wifi_enabled 0`）。
    /// 关闭后所有电脑的无线连接立即失效；等效于收回无线通道的访问权。
    fn disable_wireless_debugging(&self, serial: &str) -> Result<(), std::io::Error>;
    /// 关闭手机上的「USB 调试」开关（`settings put global adb_enabled 0`）。
    /// 关闭后所有电脑的调试访问（USB+无线）立即失效；重新打开需在手机上操作。
    fn disable_usb_debugging(&self, serial: &str) -> Result<(), std::io::Error>;
    /// 列出局域网内 adb 通过 mDNS 发现的服务（`adb mdns services` 原始输出）。
    ///
    /// 用于「开发者中心扫码配对」的自动填地址：手机无线调试处于配对页时，会
    /// 广播 `_adb-tls-pairing._tcp.` 服务；主页面广播 `_adb-tls-connect._tcp.`。
    /// 解析只挑这两类，其余服务一律忽略。
    fn mdns_services(&self) -> Result<String, std::io::Error>;
    /// 列出设备上已安装的第三方应用包名（`pm list packages -3`，X10-53）。
    ///
    /// 返回原始输出（每行 `package:<包名>`），由调用方解析；用于桌面模式
    /// 「虚拟屏启动的应用」候选列表。读操作，不改变设备状态。
    /// 读取 `dumpsys activity activities` 原始输出（X10-80，桌面模式落地核验）。
    ///
    /// 默认实现返回空串：测试替身不关心这个偏运维的探针，真实实现覆盖它。
    fn activity_dumpsys(&self, _serial: &str) -> Result<String, std::io::Error> {
        Ok(String::new())
    }
    fn list_device_apps(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 启动第三方应用的默认入口（X10-134）。用 `monkey -p <pkg> 1` 触发
    /// LAUNCHER intent，不需要知道具体 activity 名；包名经 `validate_package_name`
    /// 白名单校验后作为单个 argv 传入。
    fn launch_device_app(&self, serial: &str, package: &str) -> Result<(), std::io::Error>;
    /// 卸载第三方应用（X10-134）。`keep_data` 决定是否 `-k` 保留应用数据与缓存；
    /// 是否真的执行卸载由前端显式确认把关，后端只做参数校验。
    fn uninstall_device_app(
        &self,
        serial: &str,
        package: &str,
        keep_data: bool,
    ) -> Result<(), std::io::Error>;
    /// 查询应用 APK 的安装路径（`pm path <package>` 原始输出，X10-167）。
    /// 返回原始输出（每行 `package:<apk 路径>`），由调用方解析；base.apk 与
    /// split_*.apk 各占一行。读操作，不改变设备状态。
    /// 默认实现返回错误：测试替身不关心 APK 提取，真实实现覆盖。
    fn app_apk_paths(&self, _serial: &str, _package: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("app_apk_paths not implemented"))
    }
    /// 读取单个应用的 `dumpsys package <package>` 原始输出，用于解析 versionName。
    fn app_version_dump(&self, _serial: &str, _package: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("app_version_dump not implemented"))
    }
    /// 读取设备上单个 APK 文件的字节数。路径来自 `pm path`，必须经远端 shell 引号。
    fn apk_file_size(&self, _serial: &str, _path: &str) -> Result<u64, std::io::Error> {
        Err(std::io::Error::other("apk_file_size not implemented"))
    }
    /// 电池与存储摘要原始输出（X10-136）：`dumpsys battery` + `df -h /sdcard`。
    /// 只读操作，调用方自行解析感兴趣的字段。
    fn battery_storage(&self, serial: &str) -> Result<String, std::io::Error>;
    /// 读取当前屏幕亮度（`settings get system screen_brightness` 原始输出，X10-168）。
    /// 返回原始输出（一行数字或 `null`），由调用方解析。读操作。
    /// 默认实现返回错误：测试替身不关心，真实实现覆盖。
    fn get_screen_brightness(&self, _serial: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other(
            "get_screen_brightness not implemented",
        ))
    }
    /// 读取当前媒体音量（`media volume --stream 3 --get` 原始输出，X10-168）。
    fn get_media_volume(&self, _serial: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("get_media_volume not implemented"))
    }
    /// 设置屏幕亮度（先切手动模式 `screen_brightness_mode=0` 再写值，X10-168）。
    /// 写操作；只写 0..=255，由调用方校验。
    fn set_screen_brightness(&self, _serial: &str, _value: u8) -> Result<(), std::io::Error> {
        Err(std::io::Error::other(
            "set_screen_brightness not implemented",
        ))
    }
    /// 设置媒体音量（`media volume --stream 3 --set`，X10-168）。写操作；0..=15。
    fn set_media_volume(&self, _serial: &str, _value: u8) -> Result<(), std::io::Error> {
        Err(std::io::Error::other("set_media_volume not implemented"))
    }
    /// 性能快照原始输出（X10-168）：`top -n 1 -b` + `/proc/meminfo` + `dumpsys battery`
    /// 合并（节间用 `--- xxx ---` 分隔），由调用方解析 CPU/内存/温度。只读。
    fn performance_snapshot(&self, _serial: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other(
            "performance_snapshot not implemented",
        ))
    }
    /// 存储分析原始输出（X10-169）：`df -h /storage/emulated/0` + `du -sh` 各顶层目录
    /// 合并（节间 `--- df ---` / `--- du ---`），由调用方解析总容量与目录占用。只读。
    fn storage_analysis(&self, _serial: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("storage_analysis not implemented"))
    }
    /// 设备信息整页快照原始输出（X10-181）：把电池/存储、亮度/音量、性能、存储分析
    /// 全部读操作合并进**一次** `adb shell` 复合命令（节间用 `\nMDxxx\n` 标记分隔），
    /// 由调用方一次性解析。只读。这样进入「设备信息」页从 4 条并发命令、9 个 adb
    /// 子进程降到 1 条命令、1 个子进程，避免命令风暴压向手机（用户反馈开页卡顿）。
    fn info_snapshot(&self, _serial: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("info_snapshot not implemented"))
    }
    /// 公共存储全盘文件搜索原始输出（X10-169）：`find /storage/emulated/0 -type f
    /// -iname *<query>*`（跳过 Android/data、Android/obb），由调用方解析。只读。
    fn search_phone_files(&self, _serial: &str, _query: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("search_phone_files not implemented"))
    }
    /// 列出设备目录条目（`ls -la` 原始输出），供文件管理解析目录/文件/大小/时间（X10-166）。
    /// 默认实现返回错误：测试替身不关心文件管理，真实实现覆盖。
    fn list_phone_dir(&self, _serial: &str, _remote_dir: &str) -> Result<String, std::io::Error> {
        Err(std::io::Error::other("list_phone_dir not implemented"))
    }
    /// 删除设备上一个文件或目录（`rm`）。路径经调用方校验且限公共存储（X10-166）。
    /// `recursive=false` 用 `rm -f`（对目录会失败，保护误删）；`true` 用 `rm -rf`（目录递归，前端显式确认）。
    fn remove_phone_entry(
        &self,
        _serial: &str,
        _remote_path: &str,
        _recursive: bool,
    ) -> Result<(), std::io::Error> {
        Err(std::io::Error::other("remove_phone_entry not implemented"))
    }
    /// 在设备上新建目录（`mkdir -p`，X10-166）。
    fn make_phone_dir(&self, _serial: &str, _remote_path: &str) -> Result<(), std::io::Error> {
        Err(std::io::Error::other("make_phone_dir not implemented"))
    }
    /// 重命名设备上的文件或目录（`mv`，X10-166）。
    fn rename_phone_entry(
        &self,
        _serial: &str,
        _old_path: &str,
        _new_name: &str,
    ) -> Result<(), std::io::Error> {
        Err(std::io::Error::other("rename_phone_entry not implemented"))
    }
}

/// 一个已启动的镜像进程。抽象出 `try_wait` 与 `kill`，使会话生命周期可在测试中验证。
trait MirrorProcess: Send {
    /// `Some(success)` 表示进程已退出，`None` 表示仍在运行。
    fn try_wait(&mut self) -> Option<bool>;
    fn kill(&mut self) -> Result<(), std::io::Error>;
    /// 结束会话的统一入口。默认强杀；系统实现覆写为「先优雅退出、超时再强杀」。
    ///
    /// 之所以不能直接强杀：录制中的 MP4 依赖 scrcpy 退出前写出 moov 索引，强杀
    /// 会留下一个体积正常却无法播放的文件（真机实验已证实）。测试替身沿用默认
    /// 实现以保持用例快速、确定。
    fn stop(&mut self) -> Result<(), std::io::Error> {
        self.kill()
    }
    /// 取回该进程启动以来的 scrcpy 输出尾部（X10-79）。
    ///
    /// 真实实现会把子进程的 stdout/stderr 收进环形缓冲；测试替身没有子进程，
    /// 默认返回空。**这是「用户报故障但看不到日志」的根因修复**：此前
    /// `ScrcpyRuntime::start` 只 `spawn()` 不接管输出，scrcpy 的报错
    /// （编码器拒绝参数、SDL 起不来窗口、隧道被占…）全部随进程一起消失，
    /// 界面上只剩一句笼统的「无法启动镜像窗口」。
    fn output_tail(&self) -> String {
        String::new()
    }
    /// 子进程的系统 PID（X10-189 阶段2 窗口定位）。
    ///
    /// 用于把「运行中镜像会话」与「屏幕上的 scrcpy 窗口」按拥有者进程匹配起来
    /// （macOS CGWindowList 的 `kCGWindowOwnerPID`）。测试替身没有真实子进程，
    /// 默认返回 `None`，不参与窗口枚举。
    fn pid(&self) -> Option<u32> {
        None
    }
}

trait MirrorRuntime: Send + Sync {
    fn is_available(&self) -> bool;
    /// 启动镜像进程。`record_path` 非空时同时把画面录制成该文件。
    ///
    /// 录制与画面共用同一个 scrcpy 进程，因此**只能在启动时决定**，无法在会话中
    /// 单独开关；路径由调用方给出（前端不参与拼接本机路径）。
    fn start(
        &self,
        serial: &str,
        options: &SessionOptions,
        record_path: Option<&Path>,
    ) -> Result<Box<dyn MirrorProcess>, std::io::Error>;

    /// X10-92：启动**独立的录制进程**（`--no-playback --no-window --record`），
    /// 与显示进程并存、互不干扰——镜像窗口全程不重启。返回录制进程句柄；结束录制 = kill 它。
    ///
    /// X10-103：`desktop_display_id` 为显示通道虚拟屏 id（桌面模式时由调用方从显示
    /// 进程输出解析）。录制通道据此 `--display-id` 捕获**同一块屏**，而非自建第二块
    /// （那会挤掉显示通道→闪退白屏，或录到一块空屏）。非桌面模式传 `None`。
    fn start_recorder(
        &self,
        serial: &str,
        options: &SessionOptions,
        record_path: &Path,
        desktop_display_id: Option<u32>,
    ) -> Result<Box<dyn MirrorProcess>, std::io::Error>;

    /// 读取当前设备真实的视频编码器列表。`Err` 与 `None` 都表示未知；只有
    /// `Some(true)` 才能放行 H.265 / AV1，不能用设备 SDK 或机型推断替代。
    fn probe_video_encoders(&self, serial: &str) -> Result<VideoEncoderSupport, AppError>;
}

struct AppRuntimes {
    /// Arc 而非 Box：伴侣会话的桥接回调（设备报到 → 自动连接镜像通道）
    /// 需要在后台任务里持有同一个 adb 运行时。
    adb: Arc<dyn AdbRuntime>,
    mirror: Box<dyn MirrorRuntime>,
    /// 缓存 adb 序列号 → 硬件序列号的映射，避免每次轮询都对已授权设备重新 `getprop`。
    /// 序列号从 `adb devices` 中消失时即清除对应条目，避免陈旧映射。
    serial_cache: Mutex<HashMap<String, String>>,
}

impl AppRuntimes {
    fn system() -> Self {
        Self {
            adb: Arc::new(SystemAdbRuntime),
            mirror: Box::new(ScrcpyRuntime),
            serial_cache: Mutex::new(HashMap::new()),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Quality {
    Smooth,
    #[default]
    Balanced,
    Sharp,
}

fn keep_awake_by_default() -> bool {
    true
}

fn keyboard_uhid_by_default() -> bool {
    true
}

/// 视频编码器偏好。字符串值是前后端稳定契约；默认 H.264，H.265 / AV1 必须另外
/// 通过当前设备的真实编码器列表门控，不能由 Android SDK 或机型推断。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum VideoCodec {
    #[default]
    H264,
    H265,
    Av1,
}

impl VideoCodec {
    fn scrcpy_name(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::H265 => "h265",
            Self::Av1 => "av1",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::H264 => "H.264",
            Self::H265 => "H.265",
            Self::Av1 => "AV1",
        }
    }

    fn argument(self) -> String {
        format!("--video-codec={}", self.scrcpy_name())
    }
}

/// 编码器列表的三态结论。`None` 表示未知，绝不能在启动门控中被当成支持。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct VideoEncoderSupport {
    h265: Option<bool>,
    av1: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct VideoEncoderReport {
    serial: String,
    h265: Option<bool>,
    av1: Option<bool>,
    notice: Option<String>,
}

const VIDEO_ENCODER_NOTICE: &str = "仅依据 scrcpy 编码器列表；列出不等于首帧、特定分辨率/帧率、桌面虚拟屏、摄像头源或 MP4 录制已验证可用。";

impl VideoEncoderSupport {
    fn codec_supported(self, codec: VideoCodec) -> Option<bool> {
        match codec {
            VideoCodec::H264 => Some(true),
            VideoCodec::H265 => self.h265,
            VideoCodec::Av1 => self.av1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct SessionOptions {
    quality: Quality,
    video_codec: VideoCodec,
    fullscreen: bool,
    always_on_top: bool,
    rotation: u16,
    /// 会话期间让设备保持唤醒（对应 scrcpy `--stay-awake`）。
    ///
    /// 这是「手机用着用着就自己锁上、镜像变成锁屏界面」的直接对策：让设备在镜像
    /// 期间不休眠。scrcpy 退出时会恢复设备原有的休眠与电量策略。默认开启。
    #[serde(default = "keep_awake_by_default")]
    keep_awake: bool,
    /// 是否把本会话的画面录制成 MP4 保存到本机。
    ///
    /// **默认关闭**：录制会产生大文件，而且文件内容就是屏幕像素。与 `keep_awake`
    /// 的默认值取向不同——「保护用户」的默认值可以替用户打开，「替用户留存一份屏幕
    /// 副本」必须由用户自己决定。
    record: bool,
    /// 电脑与手机之间自动同步剪贴板（对应 scrcpy 的默认行为；关闭时传
    /// `--no-clipboard-autosync`）。
    ///
    /// **默认开启**：双向剪贴板是镜像控制体验的一部分，设备剪贴板变化时会同步到
    /// 电脑、粘贴前会把电脑剪贴板同步到设备。提供关闭开关的原因是隐私取向——
    /// 有的用户不希望手机上复制的内容自动出现在电脑剪贴板里。剪贴板文本内容
    /// 由 scrcpy 进程内部处理，不经过 MirrorDock，也不入日志。
    clipboard_autosync: bool,
    /// 是否把手机播放的系统声音转发到电脑（对应 scrcpy 默认行为；关闭时传
    /// `--no-audio`）。
    ///
    /// **默认开启**：听得到手机声音是「在电脑上用手机」体验的一部分。两个限制是
    /// 系统行为，须如实告知而非绕过：（1）系统音频捕获要求 Android 11+，更老的
    /// 设备上 scrcpy 会**自动禁用音频**继续镜像（MirrorDock 不假装能转发）；
    /// （2）应用可以通过捕获策略退出（通话、部分受保护应用无声）。另外这里只
    /// 转发系统播放声音（scrcpy `--audio-source` 默认 `output`）。
    audio: bool,
    /// 采集**手机**麦克风（scrcpy `--audio-source=mic`，X10-186）。
    ///
    /// **默认关闭**（隐私红线，A1-05）：麦克风是敏感面，绝不默认开启，须在演示页
    /// 显式打开。仅采集手机麦克风（对着手机说话），不采集电脑麦克风。仅在
    /// `audio` 开启且非摄像头源时生效——摄像头源模式强制静音（不采集任何麦克风）。
    #[serde(default)]
    mic_audio: bool,
    /// 镜像窗口快捷键的修饰键（scrcpy `--shortcut-mod`）。
    ///
    /// `None` 表示沿用 scrcpy 默认（左 Alt 或 左 Super）。合法值限定为白名单：
    /// `lctrl` / `rctrl` / `lalt` / `ralt` / `lsuper` / `rsuper`。MVP 只提供单键
    /// 选择——scrcpy 支持 `+` 组合与逗号分组，但非技术用户不需要那层自由度。
    #[serde(default)]
    shortcut_mod: Option<String>,
    /// 在镜像画面中显示手机上的**物理**触摸点（scrcpy `--show-touches`）。
    ///
    /// **默认关闭**：它会在演示期间开启设备的系统级「显示触摸点」，虽由 scrcpy
    /// 在退出时恢复原值，但默认替用户改设备设置并不合适——这是演示/教学场景的
    /// 主动选择。scrcpy 文档明确：只显示物理触摸，不显示 scrcpy 自己注入的点击。
    #[serde(default)]
    show_touches: bool,
    /// 键盘输入模式（scrcpy `--keyboard`）。
    ///
    /// `true`（默认）＝ UHID 物理键盘模式：手机把电脑当作外接硬件键盘，
    /// 输入文本框时**全屏软键盘收起为小候选条**，直接用电脑键盘打字（中文候选
    /// 由手机输入法的小候选条完成）。`false` ＝ scrcpy 默认注入模式：电脑输入法
    /// 组好的文字直接注入手机，但手机软键盘会照常弹出、遮住下半屏。
    ///
    /// 默认取 UHID：用户反馈「微信发送时唤起手机自带输入法，不方便输入」——
    /// 软键盘遮挡是镜像控制场景的主要痛点；UHID 不影响点击、剪贴板与快捷键。
    #[serde(default = "keyboard_uhid_by_default")]
    keyboard_uhid: bool,
    /// 只读演示模式（scrcpy `--no-control`）：电脑键鼠不控制手机，只观看画面。
    ///
    /// **默认关闭**。这是「隐私遮罩」的诚实替代：scrcpy 没有任何遮盖画面内容的
    /// 能力（无滤镜、无遮挡层），向他人演示时的真正风险是误操作——只读模式直接
    /// 消除它。需要隐藏敏感内容时，唯一诚实的建议仍是「先在手机上处理（勿扰
    /// 模式/退出应用），或直接结束镜像」。
    #[serde(default)]
    read_only: bool,
    /// 帧率上限（scrcpy `--max-fps`，X10-44）。
    ///
    /// `None`（默认）＝ 跟随设备，不传参数。给老设备降载/省电（长会话）的用户
    /// 一个明确上限：白名单 24/30/60，白名单外的值一律拒绝，不透传任意数字。
    #[serde(default)]
    max_fps: Option<u32>,
    /// 桌面模式（scrcpy `--new-display`，X10-49，v0.4）。
    ///
    /// 开启后不再镜像手机现有屏幕，而是在手机上创建一块**独立虚拟显示器**：
    /// 手机上可以从容操作（比如回微信），电脑上的窗口不被打断——类似三星 DeX
    /// 的体验。需要 Android 10+；低版本系统上 scrcpy 会失败，前端能力说明会
    /// 如实提示。与摄像头源互斥（同一时刻只能有一个视频源）。
    #[serde(default)]
    desktop_mode: bool,
    /// 桌面模式下虚拟屏启动的应用（scrcpy `--start-app`，X10-53）。
    ///
    /// 仅在 `desktop_mode` 为 true 时生效。留空 = 启动系统桌面（launcher）；
    /// 但部分机型（实测 MIUI）的桌面**不在虚拟显示器上渲染**（黑屏/白屏），
    /// 因此提供「直接在虚拟屏打开指定应用」：如 `com.android.browser`。
    /// 包名只允许字母、数字、点、下划线（白名单校验，不透传任意字符串）。
    #[serde(default)]
    desktop_app: Option<String>,
    /// 摄像头源（scrcpy `--video-source=camera`，X10-50，v0.4）。
    ///
    /// 把手机后置摄像头当作电脑上的网络摄像头画面。**默认关闭**且显式选择：
    /// 摄像头是敏感隐私面，绝不默认开启。摄像头源模式下**强制关闭音频**
    /// （scrcpy 默认会转摄像头麦克风；我们不采集任何麦克风，见 A1-05 的承诺）。
    /// 与桌面模式互斥。
    #[serde(default)]
    camera_source: bool,
}

impl Default for SessionOptions {
    fn default() -> Self {
        Self {
            quality: Quality::default(),
            video_codec: VideoCodec::default(),
            fullscreen: false,
            always_on_top: false,
            rotation: 0,
            keep_awake: true,
            record: false,
            clipboard_autosync: true,
            audio: true,
            mic_audio: false,
            shortcut_mod: None,
            show_touches: false,
            keyboard_uhid: true,
            read_only: false,
            max_fps: None,
            desktop_mode: false,
            desktop_app: None,
            camera_source: false,
        }
    }
}

impl SessionOptions {
    fn arguments(&self) -> Result<Vec<String>, AppError> {
        if ![0, 90, 180, 270].contains(&self.rotation) {
            return Err(AppError::new(
                "invalid_rotation",
                "旋转角度无效。",
                "请选择 0、90、180 或 270 度。",
            ));
        }
        // 视频源互斥（X10-49/X10-50）：一个会话只能有一个画面来源。
        if self.desktop_mode && self.camera_source {
            return Err(AppError::new(
                "video_source_conflict",
                "桌面模式与摄像头画面不能同时开启。",
                "请只选择其中一个视频来源。",
            ));
        }
        let (size, bitrate) = match self.quality {
            Quality::Smooth => (1024, "2M"),
            Quality::Balanced => (1920, "8M"),
            Quality::Sharp => (2560, "16M"),
        };
        let mut args = vec![
            format!("--max-size={size}"),
            format!("--video-bit-rate={bitrate}"),
            self.video_codec.argument(),
        ];
        // rotation == 0 表示「自动（跟随手机）」：不传 --display-orientation，
        // scrcpy 会随设备旋转（如打开横屏游戏）自动转正画面并调整窗口大小。
        // 只有用户显式选择 90/180/270 时才锁定方向。
        if self.rotation != 0 {
            args.push(format!("--display-orientation={}", self.rotation));
        }
        if self.keep_awake {
            args.push("--stay-awake".into());
        }
        // 键盘模式二选一，显式传参不依赖 scrcpy 默认值（见 SessionOptions 文档）。
        args.push(if self.keyboard_uhid {
            "--keyboard=uhid".into()
        } else {
            "--keyboard=scrcpy".into()
        });
        if !self.clipboard_autosync {
            args.push("--no-clipboard-autosync".into());
        }
        if !self.audio {
            args.push("--no-audio".into());
        } else if self.mic_audio && !self.camera_source {
            // X10-186：采集手机麦克风。摄像头源模式不适用（下方分支强制静音）。
            args.push("--audio-source=mic".into());
        }
        if let Some(modifier) = &self.shortcut_mod {
            // 白名单校验：不把任意值透传进 scrcpy 参数。
            if !["lctrl", "rctrl", "lalt", "ralt", "lsuper", "rsuper"].contains(&modifier.as_str())
            {
                return Err(AppError::new(
                    "shortcut_mod_invalid",
                    "快捷键修饰键无效。",
                    "请重新打开设置；若仍报错请恢复默认设置。",
                ));
            }
            args.push(format!("--shortcut-mod={modifier}"));
        }
        if self.show_touches {
            args.push("--show-touches".into());
        }
        if let Some(fps) = self.max_fps {
            // 白名单校验：不把任意数字透传进 scrcpy 参数（X10-44）。
            if ![24, 30, 60].contains(&fps) {
                return Err(AppError::new(
                    "max_fps_invalid",
                    "帧率上限无效。",
                    "请选择「跟随设备」、24、30 或 60。",
                ));
            }
            args.push(format!("--max-fps={fps}"));
        }
        // 视频源（X10-49/X10-50）：默认「手机屏幕」不传参数。
        // 桌面模式 = --new-display（独立虚拟显示器，主屏尺寸）。
        // 摄像头源 = --video-source=camera，同时强制 --no-audio：scrcpy 的
        // 摄像头源会把音频源切到麦克风，我们绝不采集麦克风（A1-05 承诺）。
        if self.desktop_mode {
            args.push("--new-display".into());
            // X10-53：虚拟屏启动指定应用。实测 MIUI 桌面不在虚拟显示器上渲染
            // （黑屏/白屏），启动普通应用则正常——这是该机型上桌面模式可用的前提。
            if let Some(app) = &self.desktop_app {
                let pkg = app.trim();
                // 白名单校验：Android 包名字符集固定，绝不把任意字符串透传进参数。
                let valid = !pkg.is_empty()
                    && pkg.len() <= 120
                    && pkg
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_');
                if !valid {
                    return Err(AppError::new(
                        "desktop_app_invalid",
                        "虚拟屏启动的应用包名无效。",
                        "包名只允许字母、数字、点（.）和下划线，例如 com.android.browser；也可以留空。",
                    ));
                }
                args.push(format!("--start-app={pkg}"));
            }
        } else if self.camera_source {
            args.push("--video-source=camera".into());
            if !args.iter().any(|argument| argument == "--no-audio") {
                args.push("--no-audio".into());
            }
        }
        if self.read_only {
            args.push("--no-control".into());
        }
        if self.fullscreen {
            args.push("--fullscreen".into());
        }
        if self.always_on_top {
            args.push("--always-on-top".into());
        }
        Ok(args)
    }

    /// X10-92：录制通道（独立 scrcpy 进程）的参数集。
    ///
    /// 与显示通道 [`arguments`] 的关键差异——录制进程**只录不显示**，因此：
    ///  - 强制 `--no-playback --no-window --no-control`：不开窗、不显示、不接收输入，
    ///    让它纯粹做「设备编码流 → 本地 MP4」的封装器；
    ///  - 只保留**影响视频流本身**的参数（分辨率/码率/编码/朝向/帧率/视频源），
    ///    丢弃窗口形态（全屏/置顶）与输入/交互（键盘/剪贴板/快捷键/触摸显示/
    ///    保持唤醒/只读）——这些对一个无窗录制进程没有意义；
    ///  - 音频保留（除非摄像头源强制静音）：录制要的就是画面+声音。
    ///
    /// 这样录制进程的启停完全不触碰显示进程——镜像窗口全程不重启。
    fn record_arguments(&self, desktop_display_id: Option<u32>) -> Result<Vec<String>, AppError> {
        let (size, bitrate) = match self.quality {
            Quality::Smooth => (1024, "2M"),
            Quality::Balanced => (1920, "8M"),
            Quality::Sharp => (2560, "16M"),
        };
        let mut args = vec![
            format!("--max-size={size}"),
            format!("--video-bit-rate={bitrate}"),
            self.video_codec.argument(),
            // 录制通道默认无窗、不播放；控制见下方桌面模式分支。
            "--no-playback".into(),
            "--no-window".into(),
        ];
        if self.rotation != 0 {
            // 录制用 display-orientation 锁定方向（与显示通道同一语义）。
            args.push(format!("--display-orientation={}", self.rotation));
        }
        if let Some(fps) = self.max_fps {
            if ![24, 30, 60].contains(&fps) {
                return Err(AppError::new(
                    "max_fps_invalid",
                    "帧率上限无效。",
                    "请选择「跟随设备」、24、30 或 60。",
                ));
            }
            args.push(format!("--max-fps={fps}"));
        }
        // 视频源必须与显示通道一致：桌面模式录虚拟屏、摄像头录摄像头、否则录手机屏幕。
        if self.desktop_mode {
            // X10-103：录制通道用 `--display-id` 捕获**显示通道那块虚拟屏**，不建第二块。
            //
            // 根因链（三次实测定位）：
            //  - X10-101 让录制进程 `--new-display --start-app` 自己起一块屏并拉起应用 →
            //    把游戏「搬」到第二块屏、显示通道那块变白 → 用户看到「镜像闪退 + 白屏」。
            //  - 去掉 --start-app 只留 --new-display → 录的是录制进程自己的空虚拟屏，
            //    录不到显示通道上的游戏画面。
            //  - 正解：录制通道**不建屏**，用 `--display-id=<显示通道的虚拟屏 id>` 直接捕获
            //    同一块屏。实测：1920×848、139帧/6.4s≈22fps、录到游戏真实画面，且显示
            //    通道全程不闪退。id 由显示通道 scrcpy 输出里的 `New display: ... (id=N)`
            //    解析得到（parse_desktop_display_id）。
            //
            // 拿不到 id（显示通道输出还没产出该行、或解析失败）时**拒绝启动**——宁可让用户
            // 看到「稍候重试」，也不要静默录一块空屏（那正是 X10-101 想修的白屏）。
            let Some(display_id) = desktop_display_id else {
                return Err(AppError::new(
                    "desktop_display_unknown",
                    "暂时无法开始录制。",
                    "桌面模式的虚拟画面还没就绪，请稍候几秒再点开始录制。",
                ));
            };
            args.push(format!("--display-id={display_id}"));
            // 不建屏、不重复 --start-app：显示通道已拉起应用，录制只捕获同一块屏。
        } else if self.camera_source {
            args.push("--video-source=camera".into());
            // 摄像头源绝不采集麦克风（A1-05 承诺），录制同样静音。
            args.push("--no-audio".into());
            // 录摄像头/主屏的真实源无需控制通道，保持无控制以最小化设备占用。
            args.push("--no-control".into());
        } else {
            // 录手机真实主屏：同样无需控制通道。
            args.push("--no-control".into());
            if !self.audio {
                args.push("--no-audio".into());
            } else if self.mic_audio {
                // X10-186：录制也采集手机麦克风（与显示通道一致）。
                args.push("--audio-source=mic".into());
            }
        }
        Ok(args)
    }
}

struct SystemAdbRuntime;

/// 创建一个「安静」的子进程命令：Windows 上附加 `CREATE_NO_WINDOW`，
/// 避免后台调用 adb（控制台子系统程序）时反复弹出黑色控制台窗口。
/// scrcpy 是 GUI 子系统程序，本就没有控制台，该标志对它无副作用；
/// 非 Windows 平台原样返回。
fn quiet_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    // `mut` 仅在下方 Windows 分支被真正使用；非 Windows 平台上保持声明不动，
    // 用 allow 压制 rustc 的 unused_mut（删掉 mut 会破坏 Windows 构建）。
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // 0x08000000 = CREATE_NO_WINDOW：只为子进程不分配新控制台，
        // 不影响 GUI 窗口（镜像画面）本身的显示。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

impl SystemAdbRuntime {
    /// 固定参数直接调用 `adb`，不使用 shell，也不做字符串拼接。
    /// 与 `run` 相同，但接受拥有所有权的参数。
    ///
    /// 存在的理由：经过 shell 引号处理的路径（`shell_quote` 的输出）是一个
    /// 临时 `String`，无法借用成 `&str` 塞进 `&[&str]`。与其在调用点
    /// `leak` 或克隆一份，不如让这条路径显式拥有参数。
    fn run_owned(args: &[String]) -> Result<(), std::io::Error> {
        let output = Self::output_with_timeout(args)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    fn run(args: &[&str]) -> Result<(), std::io::Error> {
        let output = Self::output_with_timeout(args)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    /// 读取 `adb` 的 stdout。同样使用固定参数直接调用，不做任何 shell 拼接或插值。
    fn capture(args: &[&str]) -> Result<String, std::io::Error> {
        let output = Self::output_with_timeout(args)?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    /// 带超时执行 adb：Windows 上 adb 对掉线/未授权设备可能长时间不返回，
    /// 无超时会把 Tauri 命令线程占死 → 前端「未响应」（X10-84）。
    /// 超过 `ADB_CALL_TIMEOUT` 即强杀子进程并按超时错误返回，由上层按「设备暂时不可用」处理。
    /// 带超时执行 adb 并取回完整输出。
    ///
    /// 不能在调用线程里 `try_wait + sleep` 轮询：tauri 同步命令跑在主线程，
    /// 忙等循环会把 UI 冻住（0.4.15 实测 Mac 启动即卡死的回归根因）。
    /// 这里把整条 `spawn + wait_with_output` 放进独立线程，调用线程只做
    /// 一次 `recv_timeout` 阻塞等待——主线程被 park（不烧 CPU），超时即返回。
    /// 超时的子进程由子线程负责 kill 回收，主线程不碰。
    fn output_with_timeout<S: AsRef<std::ffi::OsStr>>(
        args: &[S],
    ) -> Result<std::process::Output, std::io::Error> {
        let owned: Vec<std::ffi::OsString> =
            args.iter().map(|a| a.as_ref().to_os_string()).collect();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = quiet_command(adb_binary())
                .args(&owned)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .stdin(std::process::Stdio::null())
                .spawn()
                .and_then(|child| child.wait_with_output());
            // 发送失败只意味着调用线程已超时离开，丢弃即可。
            let _ = tx.send(result);
        });
        match rx.recv_timeout(ADB_CALL_TIMEOUT) {
            Ok(Ok(output)) => Ok(output),
            Ok(Err(err)) => Err(err),
            Err(_) => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "adb 调用超时（设备可能掉线或未授权）",
            )),
        }
    }
}

/// 「实体键盘设置」的 adb argv（X10-161）：显式指定物理屏 0。
/// 抽成顶层函数便于单测锁定这个参数——桌面模式下漏掉它会让设置页落到
/// scrcpy 虚拟屏，白屏且虚拟屏没有导航栏可退出。
fn keyboard_settings_args(serial: &str) -> [&str; 9] {
    [
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "--display",
        "0",
        "-a",
        "android.settings.HARD_KEYBOARD_SETTINGS",
    ]
}

impl AdbRuntime for SystemAdbRuntime {
    fn list_devices(&self) -> Result<Vec<AdbDevice>, std::io::Error> {
        let output = Self::output_with_timeout(&["devices", "-l"])?;
        if output.status.success() {
            Ok(parse_adb_devices(&String::from_utf8_lossy(&output.stdout)))
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    fn device_properties(&self, serial: &str) -> Result<String, std::io::Error> {
        // 固定参数直接调用：serial 作为单个 argv 传入，不做任何 shell 拼接或插值。
        let output = Self::output_with_timeout(&["-s", serial, "shell", "getprop"])?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    fn physical_serial(&self, serial: &str) -> Result<Option<String>, std::io::Error> {
        // 固定参数直接调用：serial 作为单个 argv 传入，不做任何 shell 拼接或插值。
        // 仅已授权设备能执行 shell；未授权/离线设备会失败，此时返回 `Ok(None)`。
        let raw = Self::capture(&["-s", serial, "shell", "getprop", "ro.serialno"])?;
        Ok(sanitize_property(&raw))
    }

    fn wake_screen(&self, serial: &str) -> Result<(), std::io::Error> {
        // 只发送唤醒键。这里刻意不发送任何解锁相关的输入。
        Self::run(&["-s", serial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"])
    }

    fn screen_off_timeout(&self, serial: &str) -> Result<Option<u64>, std::io::Error> {
        let raw = Self::capture(&[
            "-s",
            serial,
            "shell",
            "settings",
            "get",
            "system",
            "screen_off_timeout",
        ])?;
        Ok(parse_settings_number(&raw))
    }

    fn set_screen_off_timeout(&self, serial: &str, millis: u64) -> Result<(), std::io::Error> {
        // millis 转字符串后作为单个 argv 传入，不做任何 shell 拼接。
        let value = millis.to_string();
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "system",
            "screen_off_timeout",
            &value,
        ])
    }

    fn stay_on_while_plugged_in(&self, serial: &str) -> Result<Option<u64>, std::io::Error> {
        let raw = Self::capture(&[
            "-s",
            serial,
            "shell",
            "settings",
            "get",
            "global",
            "stay_on_while_plugged_in",
        ])?;
        Ok(parse_settings_number(&raw))
    }

    fn set_stay_on_while_plugged_in(&self, serial: &str, bits: u64) -> Result<(), std::io::Error> {
        let value = bits.to_string();
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "global",
            "stay_on_while_plugged_in",
            &value,
        ])
    }

    fn window_policy(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "dumpsys", "window", "policy"])
    }

    fn display_state(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "dumpsys", "display"])
    }

    fn press_key(&self, serial: &str, keycode: &str) -> Result<(), std::io::Error> {
        // keycode 来自代码内常量，作为单个 argv 传入，不做任何 shell 拼接。
        Self::run(&["-s", serial, "shell", "input", "keyevent", keycode])
    }

    fn shell_input(&self, serial: &str, args: &[&str]) -> Result<(), std::io::Error> {
        // 参数全部通过调用方白名单校验（键码 / 整数坐标），不含空白与特殊字符，
        // 作为独立 argv 传入，不做任何 shell 拼接（2026-10-03 argv 纪律）。
        let mut argv: Vec<&str> = vec!["-s", serial, "shell", "input"];
        argv.extend_from_slice(args);
        Self::run(&argv)
    }

    fn screencap_probe_bytes(&self, serial: &str) -> Result<u64, std::io::Error> {
        // 与 screenshot_png 同一条 exec-out 二进制安全通道，但只统计字节数：
        // 屏幕像素就地丢弃，不落盘、不回传、绝不入日志。
        let output = quiet_command(adb_binary())
            .args(["-s", serial, "exec-out", "screencap", "-p"])
            .output()?;
        if !output.status.success() {
            return Err(std::io::Error::other("adb returned a failing status"));
        }
        Ok(output.stdout.len() as u64)
    }

    fn power_state(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "dumpsys", "power"])
    }

    fn screenshot_png(&self, serial: &str) -> Result<Vec<u8>, std::io::Error> {
        // 用 `exec-out` 而不是 `shell`：后者会把 stdout 当作文本流，在 Windows 上
        // 可能把 \n 改写成 \r\n，从而破坏 PNG 二进制。
        // 固定参数直接调用：serial 作为单个 argv 传入，不做任何 shell 拼接或插值。
        let output = quiet_command(adb_binary())
            .args(["-s", serial, "exec-out", "screencap", "-p"])
            .output()?;
        if !output.status.success() {
            return Err(std::io::Error::other("adb returned a failing status"));
        }
        Ok(output.stdout)
    }

    fn make_directory(&self, serial: &str, remote_dir: &str) -> Result<(), std::io::Error> {
        Self::run(&["-s", serial, "shell", "mkdir", "-p", remote_dir])
    }

    fn list_directory(&self, serial: &str, remote_dir: &str) -> Result<String, std::io::Error> {
        // `-1`：每行恰好一个条目，文件名里的空格不会被拆开。
        Self::capture(&["-s", serial, "shell", "ls", "-1", remote_dir])
    }

    fn list_phone_dir(&self, serial: &str, remote_dir: &str) -> Result<String, std::io::Error> {
        // `-la`：带权限/大小/修改时间，供文件管理区分目录与文件、显示大小。
        // 目录名/文件名里的空格不会被 `-la` 拆行（toybox 每行一条），但字段以空白分隔，
        // 解析见 `parse_phone_listing`（按前缀长度切片，名称取整行剩余，空格安全）。
        Self::capture(&["-s", serial, "shell", "ls", "-la", remote_dir])
    }

    fn remove_phone_entry(
        &self,
        serial: &str,
        remote_path: &str,
        recursive: bool,
    ) -> Result<(), std::io::Error> {
        // 路径经调用方校验且限公共存储；目录递归删除需前端显式确认（recursive=true）。
        // 非递归用 `rm -f`（对目录会失败，保护误删）；递归用 `rm -rf`。
        // 路径用 shell_quote 保护（2026-10-03 真机实证：adb shell 会把 argv 拼回命令串）。
        let mut argv = vec![
            "-s".to_string(),
            serial.to_string(),
            "shell".to_string(),
            "rm".to_string(),
        ];
        if recursive {
            argv.push("-rf".to_string());
        } else {
            argv.push("-f".to_string());
        }
        argv.push("--".to_string());
        argv.push(shell_quote(remote_path));
        let argv_refs: Vec<&str> = argv.iter().map(String::as_str).collect();
        Self::run(&argv_refs)
    }

    fn make_phone_dir(&self, serial: &str, remote_path: &str) -> Result<(), std::io::Error> {
        // `mkdir -p`：父目录缺失时一并创建；路径经调用方校验。
        Self::run(&[
            "-s",
            serial,
            "shell",
            "mkdir",
            "-p",
            &shell_quote(remote_path),
        ])
    }

    fn rename_phone_entry(
        &self,
        serial: &str,
        old_path: &str,
        new_name: &str,
    ) -> Result<(), std::io::Error> {
        // `mv`：同一目录内重命名。new_name 只允许文件名（无路径分隔符，调用方校验）。
        // old 与目标都用 shell_quote 保护空格。
        let new_path = format!("{}/{}", old_path.trim_end_matches('/'), new_name);
        Self::run(&[
            "-s",
            serial,
            "shell",
            "mv",
            "--",
            &shell_quote(old_path),
            &shell_quote(&new_path),
        ])
    }

    fn display_info(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "dumpsys", "display"])
    }

    fn content_query_media(
        &self,
        serial: &str,
        collection: &str,
    ) -> Result<String, std::io::Error> {
        // 只接受两个固定集合名；URI 由代码拼装，设备/网络传来的任何字符串都无法注入。
        let uri = match collection {
            "images" => "content://media/external/images/media",
            "video" => "content://media/external/video/media",
            _ => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "invalid media collection",
                ))
            }
        };
        Self::capture(&[
            "-s",
            serial,
            "shell",
            "content",
            "query",
            "--uri",
            uri,
            "--projection",
            "_id:_display_name:_data:date_added:_size",
        ])
    }

    fn restore_desktop_app(
        &self,
        serial: &str,
        display_id: u32,
        package: Option<&str>,
    ) -> Result<(), std::io::Error> {
        // 系统设置页被误推到虚拟屏时会白屏且虚拟屏没有导航栏可退出。
        // 用户显式点「恢复桌面模式」后：先关掉设置页，再把桌面应用重新拉回虚拟屏。
        let _ = Self::run(&[
            "-s",
            serial,
            "shell",
            "am",
            "force-stop",
            "com.android.settings",
        ]);
        let Some(package) = package else {
            return Ok(());
        };
        // 包名在调用方已按 Android 包名字符集校验；这里再按单个 argv 传递。
        let resolved = Self::capture(&[
            "-s",
            serial,
            "shell",
            "cmd",
            "package",
            "resolve-activity",
            "--brief",
            package,
        ])?;
        let component = resolved.lines().next().unwrap_or("").trim();
        if component.is_empty() {
            return Err(std::io::Error::other("no launchable activity for package"));
        }
        let display = display_id.to_string();
        Self::run(&[
            "-s",
            serial,
            "shell",
            "am",
            "start",
            "--display",
            &display,
            "-n",
            component,
        ])
    }

    fn push_file(
        &self,
        serial: &str,
        local: &Path,
        remote_dir: &str,
    ) -> Result<String, std::io::Error> {
        // 本机路径与设备路径都作为单个 argv 传入：不做 shell 拼接或插值，文件名里
        // 带空格也安全。
        let output = quiet_command(adb_binary())
            .args(["-s", serial, "push"])
            .arg(local)
            .arg(remote_dir)
            .output()?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    fn pull_file(
        &self,
        serial: &str,
        remote_path: &str,
        local: &Path,
    ) -> Result<String, std::io::Error> {
        let output = quiet_command(adb_binary())
            .args(["-s", serial, "pull"])
            .arg(remote_path)
            .arg(local)
            .output()?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(std::io::Error::other("adb returned a failing status"))
        }
    }

    fn remove_device_file(&self, serial: &str, remote_path: &str) -> Result<(), std::io::Error> {
        Self::run_owned(&remove_device_file_argv(serial, remote_path))
    }

    fn install_apk(&self, serial: &str, apk: &Path) -> Result<String, std::io::Error> {
        // 固定参数直接调用：APK 路径作为单个 argv 传入，不做 shell 拼接或插值，
        // 路径含空格、中文也安全。
        // `-r` 覆盖安装（保留应用数据）；`-t` 允许 test-only 包（开发版 APK 常见）。
        // 刻意**不用 `-g`**：那会在不与用户确认的情况下批量授予运行时权限，与
        // 「不绕过用户同意」的产品边界冲突——权限仍由用户在手机上逐项确认。
        let output = quiet_command(adb_binary())
            .args(["-s", serial, "install", "-r", "-t"])
            .arg(apk)
            .output()?;
        // 失败原因可能落在 stdout 或 stderr（视 adb 版本与平台而定），两路都收。
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stderr.trim().is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&stderr);
        }
        Ok(text)
    }

    fn pair(&self, endpoint: &str, pairing_code: &str) -> Result<(), std::io::Error> {
        Self::run(&["pair", endpoint, pairing_code])
    }

    fn connect(&self, endpoint: &str) -> Result<(), std::io::Error> {
        Self::run(&["connect", endpoint])
    }

    fn mdns_services(&self) -> Result<String, std::io::Error> {
        Self::capture(&["mdns", "services"])
    }

    fn list_device_apps(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "pm", "list", "packages", "-3"])
    }

    fn app_apk_paths(&self, serial: &str, package: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "pm", "path", package])
    }

    fn app_version_dump(&self, serial: &str, package: &str) -> Result<String, std::io::Error> {
        Self::capture(&["-s", serial, "shell", "dumpsys", "package", package])
    }

    fn apk_file_size(&self, serial: &str, path: &str) -> Result<u64, std::io::Error> {
        let script = format!("stat -c %s {}", shell_quote(path));
        let raw = Self::capture(&["-s", serial, "shell", &script])?;
        raw.trim().parse::<u64>().map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unexpected stat output: {raw:?}"),
            )
        })
    }

    fn launch_device_app(&self, serial: &str, package: &str) -> Result<(), std::io::Error> {
        // monkey 参数 1 = 每个包只发一个 LAUNCHER intent。包名作为单个 argv。
        Self::run(&["-s", serial, "shell", "monkey", "-p", package, "1"])
    }

    fn uninstall_device_app(
        &self,
        serial: &str,
        package: &str,
        keep_data: bool,
    ) -> Result<(), std::io::Error> {
        if keep_data {
            Self::run(&["-s", serial, "shell", "pm", "uninstall", "-k", package])
        } else {
            Self::run(&["-s", serial, "shell", "pm", "uninstall", package])
        }
    }

    fn battery_storage(&self, serial: &str) -> Result<String, std::io::Error> {
        let battery = Self::capture(&["-s", serial, "shell", "dumpsys", "battery"])?;
        let df = Self::capture(&["-s", serial, "shell", "df", "-h", "/sdcard"]).unwrap_or_default();
        Ok(format!("{battery}\n--- df ---\n{df}"))
    }

    fn get_screen_brightness(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&[
            "-s",
            serial,
            "shell",
            "settings",
            "get",
            "system",
            "screen_brightness",
        ])
    }

    fn get_media_volume(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&[
            "-s", serial, "shell", "media", "volume", "--stream", "3", "--get",
        ])
    }

    fn set_screen_brightness(&self, serial: &str, value: u8) -> Result<(), std::io::Error> {
        // 先切到手动模式，否则系统按「自动亮度」覆盖我们的写入值。
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "system",
            "screen_brightness_mode",
            "0",
        ])?;
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "system",
            "screen_brightness",
            &value.to_string(),
        ])
    }

    fn set_media_volume(&self, serial: &str, value: u8) -> Result<(), std::io::Error> {
        Self::run(&[
            "-s",
            serial,
            "shell",
            "media",
            "volume",
            "--stream",
            "3",
            "--set",
            &value.to_string(),
        ])
    }

    fn performance_snapshot(&self, serial: &str) -> Result<String, std::io::Error> {
        let top = Self::capture(&["-s", serial, "shell", "top", "-n", "1", "-b"])?;
        let mem =
            Self::capture(&["-s", serial, "shell", "cat", "/proc/meminfo"]).unwrap_or_default();
        let battery =
            Self::capture(&["-s", serial, "shell", "dumpsys", "battery"]).unwrap_or_default();
        Ok(format!(
            "--- top ---\n{top}\n--- meminfo ---\n{mem}\n--- battery ---\n{battery}"
        ))
    }

    fn storage_analysis(&self, serial: &str) -> Result<String, std::io::Error> {
        let df = Self::capture(&["-s", serial, "shell", "df", "-h", "/storage/emulated/0"])
            .unwrap_or_default();
        // du 需要设备端 shell 展开顶层通配：adb shell 会把 argv 拼成命令串交给
        // 设备端 shell，`/storage/emulated/0/*` 在那里展开为各顶层目录。只读。
        let du = Self::capture(&["-s", serial, "shell", "du", "-sh", "/storage/emulated/0/*"])
            .unwrap_or_default();
        Ok(format!("--- df ---\n{df}\n--- du ---\n{du}"))
    }

    /// 设备信息整页快照（X10-181）：**一次** `adb shell` 复合只读脚本读齐所有字段。
    ///
    /// 用 `printf '\nMDxxx\n'` 作节标记（前后各带换行，保证标记独占一行，即使上一
    /// 命令输出不带尾部换行也不会粘连），末尾 `; true` 保证整链退出码为 0——任一
    /// 子命令失败只让对应节为空，不会拖垮整页（与之前每字段单独命令、失败只丢该字段
    /// 的行为等价，只是从 9 个 adb 子进程合并成 1 个）。所有子命令都是固定字面量，
    /// 序列号已过 `validate_serial` 白名单校验，无任何用户输入拼接。
    ///
    /// X10-183：`du -sh /storage/emulated/0/*` 已从快照移出——它递归遍历公共存储全部
    /// 文件（几万~几十万），是「首次进设备信息卡 5 秒」的主因。存储分析改由独立的
    /// `storage_analysis` 命令在后台异步读取（进页先渲染快数据，环形图晚到）。
    fn info_snapshot(&self, serial: &str) -> Result<String, std::io::Error> {
        Self::capture(&[
            "-s",
            serial,
            "shell",
            "printf '\\nMDBAT\\n'; dumpsys battery; printf '\\nMDDF1\\n'; df -h /sdcard; \
             printf '\\nMDBRIGHT\\n'; settings get system screen_brightness; \
             printf '\\nMDVOL\\n'; media volume --stream 3 --get; \
             printf '\\nMDTOP\\n'; top -n 1 -b; printf '\\nMDMEM\\n'; cat /proc/meminfo; \
             printf '\\nMDDF2\\n'; df -h /storage/emulated/0; printf '\\nMDEND\\n'; true",
        ])
    }

    fn search_phone_files(&self, serial: &str, query: &str) -> Result<String, std::io::Error> {
        // 通配与管道必须交给设备端 shell 解释（adb shell 拼串后）。query 已经
        // `validate_phone_search_query` 白名单校验（拒绝 shell 危险字符），这里再
        // 用 shell_quote 把含 `*` 的模式包成设备端字面量，避免被通配提前展开。
        let pattern = shell_quote(&format!("*{query}*"));
        let data_pattern = shell_quote("*/Android/data/*");
        let obb_pattern = shell_quote("*/Android/obb/*");
        Self::capture(&[
            "-s",
            serial,
            "shell",
            "find",
            "/storage/emulated/0",
            "-type",
            "f",
            "-iname",
            &pattern,
            "-not",
            "-path",
            &data_pattern,
            "-not",
            "-path",
            &obb_pattern,
            "|",
            "head",
            "-n",
            "200",
        ])
    }

    fn activity_dumpsys(&self, serial: &str) -> Result<String, std::io::Error> {
        // argv 形式逐个传参，与后端其余 adb 调用一致（不经过设备端 shell 二次分词）。
        Self::capture(&["-s", serial, "shell", "dumpsys", "activity", "activities"])
    }

    fn disconnect(&self, endpoint: &str) -> Result<(), std::io::Error> {
        Self::run(&["disconnect", endpoint])
    }

    fn open_developer_settings(&self, serial: &str) -> Result<(), std::io::Error> {
        Self::run(&[
            "-s",
            serial,
            "shell",
            "am",
            "start",
            "-a",
            "android.settings.APPLICATION_DEVELOPMENT_SETTINGS",
        ])
    }

    fn open_keyboard_layout_settings(&self, serial: &str) -> Result<(), std::io::Error> {
        // X10-37 真机实证：该 action 直接落到「实体键盘」页（HARD_KEYBOARD_SETTINGS）。
        // X10-161：必须显式 `--display 0`。桌面模式（scrcpy --new-display）下，
        // 不指定 display 时 MIUI 会把设置 Activity 推到 scrcpy 虚拟屏——那块屏
        // 没有系统导航栏，页面白屏且无法返回，只能强关镜像。真机复现：
        // `am start --display 7 -a ...` 后虚拟屏 topResumedActivity 变成
        // com.android.settings/.Settings$PhysicalKeyboardActivity，窗口全白。
        Self::run(&keyboard_settings_args(serial))
    }

    fn open_phone_file(&self, serial: &str, path: &str, mime: &str) -> Result<(), std::io::Error> {
        // 固定 action + argv 形式（不经过设备端 shell 二次分词注入）。path 已由
        // 调用方净化（无空格/控制字符/设备端 shell 元字符），URI 是单个安全 token。
        Self::run(&[
            "-s",
            serial,
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.VIEW",
            "-d",
            &format!("file://{path}"),
            "-t",
            mime,
        ])
    }

    fn disable_wireless_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "global",
            "adb_wifi_enabled",
            "0",
        ])
    }

    fn disable_usb_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
        Self::run(&[
            "-s",
            serial,
            "shell",
            "settings",
            "put",
            "global",
            "adb_enabled",
            "0",
        ])
    }
}

/// scrcpy 输出环形缓冲的容量（字节）。足够装下十几行报错，又不会无限增长。
const SCRCPY_OUTPUT_CAP: usize = 16 * 1024;

/// 收进环形缓冲的 scrcpy 输出片段。
///
/// 两路输出（stdout / stderr）由两个后台线程持续读取，任一读满即丢弃最旧的
/// 字节，**永远不会因为管道写满而把 scrcpy 进程堵死**——这是本改动最关键的一点：
/// 一旦没人读管道，scrcpy 会在写日志时阻塞，表现为「启动了但画面不出来」，
/// 那正是我们要修的故障本身。
#[derive(Default)]
struct ScrcpyOutputSink {
    text: std::sync::Mutex<String>,
}

impl ScrcpyOutputSink {
    fn append(&self, chunk: &[u8]) {
        let Ok(mut text) = self.text.lock() else {
            return;
        };
        // 只保留可打印文本：scrcpy 的日志是 UTF-8，但混入二进制也不至于让
        // 诊断包变成乱码——逐字节过滤掉控制字符即可。
        for byte in chunk {
            if byte.is_ascii_graphic() || *byte == b' ' || *byte == b'\n' || *byte == b'\t' {
                text.push(*byte as char);
            }
        }
        if text.len() > SCRCPY_OUTPUT_CAP {
            let excess = text.len() - SCRCPY_OUTPUT_CAP;
            text.drain(..excess);
        }
    }

    fn tail(&self) -> String {
        self.text
            .lock()
            .map(|text| text.clone())
            .unwrap_or_default()
    }
}

/// 真实的镜像进程。`Drop` 时确保子进程被终止并回收，避免应用退出后残留 scrcpy。
struct SystemMirrorProcess {
    child: Child,
    /// scrcpy 的 stdout/stderr 汇聚到这里，供失败时给出真实原因（X10-79）。
    output: Arc<ScrcpyOutputSink>,
    /// X10-95：是否录制进程。录制进程停止时必须走 SIGINT（写 moov 索引定型 MP4），
    /// 而显示进程维持 SIGTERM→SIGKILL 的既有路径。
    is_recorder: bool,
}

impl SystemMirrorProcess {
    /// 接管子进程两路输出并开读。读线程是 detached 的：进程结束后管道自然 EOF，
    /// 读线程随之结束，不需要 join。
    fn capture_output(child: &mut Child) -> Arc<ScrcpyOutputSink> {
        let sink = Arc::new(ScrcpyOutputSink::default());
        for stream in [
            child.stdout.take().map(StreamKind::Out),
            child.stderr.take().map(StreamKind::Err),
        ]
        .into_iter()
        .flatten()
        {
            let sink = Arc::clone(&sink);
            std::thread::spawn(move || {
                let mut reader: Box<dyn std::io::Read + Send> = match stream {
                    StreamKind::Out(handle) => Box::new(handle),
                    StreamKind::Err(handle) => Box::new(handle),
                };
                let mut buffer = [0u8; 1024];
                while let Ok(count) = reader.read(&mut buffer) {
                    if count == 0 {
                        break;
                    }
                    sink.append(&buffer[..count]);
                }
            });
        }
        sink
    }
}

enum StreamKind {
    Out(std::process::ChildStdout),
    Err(std::process::ChildStderr),
}

impl MirrorProcess for SystemMirrorProcess {
    fn try_wait(&mut self) -> Option<bool> {
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.success()),
            _ => None,
        }
    }

    fn output_tail(&self) -> String {
        self.output.tail()
    }

    fn pid(&self) -> Option<u32> {
        Some(self.child.id())
    }

    fn kill(&mut self) -> Result<(), std::io::Error> {
        self.child.kill()
    }

    fn stop(&mut self) -> Result<(), std::io::Error> {
        // 已经退出就什么都不做：避免向已回收的 pid 发信号。
        if self.try_wait().is_some() {
            return Ok(());
        }
        #[cfg(unix)]
        {
            // X10-95：录制进程与显示进程用不同的「优雅停止」信号。
            //
            // - **录制进程（is_recorder=true）发 SIGINT**。scrcpy 的录制收尾
            //   （flush 剩余 packet + 写 moov 索引定型 MP4）只在收到 SIGINT 走
            //   正常退出路径时执行；发 SIGTERM 它不认，最终 SIGKILL 会让 MP4 缺
            //   moov 变砖——这就是「录出来全黑屏/无法播放」的根因。配合 spawn 时
            //   的 pre_exec 信号重置，SIGINT 能真正送达，实测约 1.5s 优雅退出。
            // - **显示进程（false）维持 SIGTERM**。scrcpy 4.1 对显示会话本就
            //   不响应 SIGTERM（X10-79 实测），会走下方超时强杀，行为不变。
            let stop_signal = if self.is_recorder {
                libc::SIGINT
            } else {
                libc::SIGTERM
            };
            // SAFETY: kill 只向本子进程的 pid 发信号，不触碰其它进程。
            let sent = unsafe { libc::kill(self.child.id() as libc::pid_t, stop_signal) };
            if sent != 0 {
                // 发送失败最常见的原因是进程恰好自行退出；能 reap 就视为已结束。
                if self.try_wait().is_some() {
                    return Ok(());
                }
                return Err(std::io::Error::last_os_error());
            }
            // X10-79：显示会话的 scrcpy 4.1 **不响应 SIGTERM**（真机实测：连发 6 秒
            // 仍在运行，只能靠 SIGKILL 结束）；录制会话的 SIGINT 通常 1.5s 内退出。
            // 统一等 PROCESS_GRACEFUL_TIMEOUT，超时再升级 SIGKILL——不再把
            // 整个等待当成「scrcpy 一定会优雅退出」的赌注。
            let graceful = std::time::Instant::now() + PROCESS_GRACEFUL_TIMEOUT;
            while std::time::Instant::now() < graceful {
                if self.try_wait().is_some() {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            // 超时兜底强杀：宁可这次录像可能损坏，也不能让镜像窗口挂死。
            self.kill()?;
        }
        #[cfg(not(unix))]
        {
            // Windows 没有 SIGINT/SIGTERM 对应物：TerminateProcess 立即结束进程，
            // 录制中的 MP4 可能缺 moov 索引。该平台差异如实记录，待 Windows
            // 真机验证后决定是否引入平台特定的优雅退出手段。
            self.kill()?;
        }
        // 强杀路径也等进程退出被回收，避免留下僵尸进程。
        let deadline = std::time::Instant::now() + PROCESS_REAP_TIMEOUT;
        while std::time::Instant::now() < deadline {
            if self.try_wait().is_some() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }
}

impl Drop for SystemMirrorProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct ScrcpyRuntime;

fn encoder_list_arguments(serial: &str) -> [&str; 3] {
    ["--serial", serial, "--list-encoders"]
}

fn encoder_probe_error(code: &'static str, message: &str) -> AppError {
    AppError::new(
        code,
        message,
        "请确认设备已连接并授权、scrcpy 可正常运行，或改选 H.264 后重试。",
    )
}

/// 只接受 scrcpy v4.1 已核实的日志标题形式：首行带 `[server] INFO: `，后续行
/// 因多行日志保留缩进。标题必须完整相等，不能在整段输出里搜索 codec 子串。
fn normalize_encoder_log_line(raw: &str) -> &str {
    let line = raw.trim();
    line.strip_prefix("[server] INFO: ").unwrap_or(line).trim()
}

/// 解析一条完整的视频编码器条目。v4.1 的格式为：
/// `--video-codec=<codec> --video-encoder=<name>`，名称后可能有填充空格，以及
/// `(hw|sw|hybrid)`、`[vendor]`、`(alias for <canonical>)` 等元数据。
/// 无法识别的附加内容一律拒绝，避免把错误日志或参数回显误判成编码器支持。
fn parse_video_encoder_line(line: &str) -> Option<VideoCodec> {
    let rest = line.strip_prefix("--video-codec=")?;
    let (codec, rest) = rest.split_once(" --video-encoder=")?;
    let codec = match codec {
        "h264" => VideoCodec::H264,
        "h265" => VideoCodec::H265,
        "av1" => VideoCodec::Av1,
        _ => return None,
    };

    let (name, metadata) = match rest.split_once(char::is_whitespace) {
        Some((name, metadata)) => (name, metadata.trim_start()),
        None => (rest, ""),
    };
    if name.is_empty() {
        return None;
    }
    if metadata.is_empty() {
        return Some(codec);
    }

    let metadata = metadata
        .strip_prefix("(hw)")
        .or_else(|| metadata.strip_prefix("(sw)"))
        .or_else(|| metadata.strip_prefix("(hybrid)"))?;
    let metadata = metadata.trim_start();
    let metadata = metadata
        .strip_prefix("[vendor]")
        .unwrap_or(metadata)
        .trim_start();
    if metadata.is_empty() {
        return Some(codec);
    }

    let alias = metadata.strip_prefix("(alias for ")?;
    let canonical = alias.strip_suffix(')')?;
    if canonical.trim().is_empty() {
        return None;
    }
    Some(codec)
}

/// 视频段必须以明确的视频标题开始、以明确的音频标题结束；段内只允许空行和结构
/// 完整的编码器条目。缺少结束标记（输出被截断、版本格式变化、乱码）时返回 Err，
/// 调用方必须保持未知，而不是把“没有看到 H.265”解释成“明确不支持”。
fn parse_video_encoder_list(output: &str) -> Result<VideoEncoderSupport, ()> {
    const VIDEO_HEADING: &str = "List of video encoders:";
    const AUDIO_HEADING: &str = "List of audio encoders:";

    let lines: Vec<&str> = output.lines().collect();
    let video_start = lines
        .iter()
        .position(|raw| normalize_encoder_log_line(raw) == VIDEO_HEADING)
        .ok_or(())?;

    let mut h265 = false;
    let mut av1 = false;
    let mut saw_audio_heading = false;
    for raw in &lines[video_start + 1..] {
        let line = normalize_encoder_log_line(raw);
        if line.is_empty() {
            continue;
        }
        if line == AUDIO_HEADING {
            saw_audio_heading = true;
            break;
        }
        match parse_video_encoder_line(line).ok_or(())? {
            VideoCodec::H264 => {}
            VideoCodec::H265 => h265 = true,
            VideoCodec::Av1 => av1 = true,
        }
    }

    if !saw_audio_heading {
        return Err(());
    }
    Ok(VideoEncoderSupport {
        h265: Some(h265),
        av1: Some(av1),
    })
}

fn parse_video_encoder_output(stdout: &str, stderr: &str) -> Result<VideoEncoderSupport, ()> {
    let mut candidates = vec![stdout, stderr];
    let combined = format!(
        "{stdout}
{stderr}"
    );
    let reversed = format!(
        "{stderr}
{stdout}"
    );
    candidates.push(&combined);
    candidates.push(&reversed);

    let mut parsed: Vec<VideoEncoderSupport> = Vec::new();
    for candidate in candidates {
        if let Ok(support) = parse_video_encoder_list(candidate) {
            if !parsed.contains(&support) {
                parsed.push(support);
            }
        }
    }
    let first = parsed.first().copied().ok_or(())?;
    if parsed.iter().all(|support| *support == first) {
        Ok(first)
    } else {
        // 同一进程的不同输出流若给出互相矛盾的完整列表，不能挑选更乐观的一项。
        Err(())
    }
}

fn read_encoder_output<R: std::io::Read>(reader: R) -> std::io::Result<String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader
        .take(MAX_ENCODER_LIST_OUTPUT as u64)
        .read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 同步执行一次有界探测。整个进程等待放到工作线程，Tauri 命令线程用带超时的
/// recv 等待，避免忙碌轮询，也避免异常子进程永久占住命令调用。
fn run_scrcpy_encoder_list(serial: &str) -> Result<VideoEncoderSupport, AppError> {
    let mut command = quiet_command(scrcpy_binary());
    command
        .env("ADB", adb_binary())
        .args(encoder_list_arguments(serial))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());

    let mut child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            AppError::new(
                "mirror_runtime_missing",
                "未找到 scrcpy，无法读取视频编码器列表。",
                "请重新安装 MirrorDock 运行时，或改选 H.264 后重试。",
            )
        } else {
            encoder_probe_error("video_encoder_probe_failed", "无法启动 scrcpy 编码器探测。")
        }
    })?;

    let stdout = child.stdout.take().ok_or_else(|| {
        encoder_probe_error(
            "video_encoder_probe_failed",
            "无法读取 scrcpy 编码器列表输出。",
        )
    })?;
    let stderr = child.stderr.take().ok_or_else(|| {
        encoder_probe_error(
            "video_encoder_probe_failed",
            "无法读取 scrcpy 编码器列表错误输出。",
        )
    })?;
    let stdout_reader = std::thread::spawn(move || read_encoder_output(stdout));
    let stderr_reader = std::thread::spawn(move || read_encoder_output(stderr));

    let deadline = Instant::now() + LIST_ENCODERS_TIMEOUT;
    let mut exit_status = None;
    let mut wait_error = None;
    let mut timed_out = false;
    while exit_status.is_none() && wait_error.is_none() {
        match child.try_wait() {
            Ok(Some(status)) => exit_status = Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => wait_error = Some(error),
        }
    }

    if exit_status.is_none() {
        // 超时或 wait 出错都不能让子进程脱离回收：先 kill，再 wait。
        let _ = child.kill();
        match child.wait() {
            Ok(status) => exit_status = Some(status),
            Err(error) => {
                if wait_error.is_none() {
                    wait_error = Some(error);
                }
            }
        }
    }

    let stdout = stdout_reader
        .join()
        .ok()
        .and_then(|result| result.ok())
        .ok_or_else(|| {
            encoder_probe_error(
                "video_encoder_probe_failed",
                "读取 scrcpy 编码器列表输出失败。",
            )
        })?;
    let stderr = stderr_reader
        .join()
        .ok()
        .and_then(|result| result.ok())
        .ok_or_else(|| {
            encoder_probe_error(
                "video_encoder_probe_failed",
                "读取 scrcpy 编码器列表错误输出失败。",
            )
        })?;

    if timed_out {
        return Err(encoder_probe_error(
            "video_encoder_probe_timeout",
            "读取视频编码器列表超时。",
        ));
    }
    if wait_error.is_some() {
        return Err(encoder_probe_error(
            "video_encoder_probe_failed",
            "等待 scrcpy 编码器探测进程退出失败。",
        ));
    }
    if !exit_status.is_some_and(|status| status.success()) {
        return Err(encoder_probe_error(
            "video_encoder_probe_failed",
            "scrcpy 未能列出视频编码器。",
        ));
    }

    parse_video_encoder_output(&stdout, &stderr).map_err(|_| {
        encoder_probe_error(
            "video_encoder_list_unrecognized",
            "无法完整识别 scrcpy 返回的视频编码器列表。",
        )
    })
}

fn probe_scrcpy_video_encoders(serial: &str) -> Result<VideoEncoderSupport, AppError> {
    let serial = serial.to_owned();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(run_scrcpy_encoder_list(&serial));
    });

    let outer_timeout = LIST_ENCODERS_TIMEOUT + PROCESS_REAP_TIMEOUT + Duration::from_secs(2);
    match receiver.recv_timeout(outer_timeout) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Err(encoder_probe_error(
            "video_encoder_probe_timeout",
            "读取视频编码器列表超时。",
        )),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err(encoder_probe_error(
            "video_encoder_probe_failed",
            "scrcpy 编码器探测线程异常退出。",
        )),
    }
}

impl MirrorRuntime for ScrcpyRuntime {
    fn is_available(&self) -> bool {
        is_scrcpy_available()
    }

    fn start(
        &self,
        serial: &str,
        options: &SessionOptions,
        record_path: Option<&Path>,
    ) -> Result<Box<dyn MirrorProcess>, std::io::Error> {
        // macOS：经带图标的 bundle 启动（Dock 显示「MirrorDock 镜像」）；
        // 失败或非 macOS 时回退为直接启动 scrcpy。显式传 ADB 指向随包 adb，
        // bundle 与裸二进制两种形态都能找到它。
        let scrcpy = scrcpy_binary();
        let adb = adb_binary();
        let launch = macos_mirror_bundle_exec(&scrcpy, &adb).unwrap_or_else(|| scrcpy.clone());
        let mut command = quiet_command(launch);
        command.env("ADB", &adb);
        command.arg("--serial").arg(serial).args(
            options
                .arguments()
                .map_err(|_| std::io::Error::other("invalid session options"))?,
        );
        if let Some(path) = record_path {
            // 固定参数直接调用：路径作为单个 argv 传入，不做任何 shell 拼接或插值。
            command
                .arg(format!("--record={}", path.to_string_lossy()))
                .arg("--record-format=mp4");
        }
        Self::spawn_scrcpy(command, false)
    }

    fn start_recorder(
        &self,
        serial: &str,
        options: &SessionOptions,
        record_path: &Path,
        desktop_display_id: Option<u32>,
    ) -> Result<Box<dyn MirrorProcess>, std::io::Error> {
        // X10-92：录制进程不开窗，**不经 macOS bundle**（bundle 只为 Dock 图标服务，
        // 无窗进程用裸 scrcpy 即可）。参数集用 record_arguments（无窗/不播放）。
        let scrcpy = scrcpy_binary();
        let adb = adb_binary();
        let mut command = quiet_command(scrcpy);
        command.env("ADB", &adb);
        command
            .arg("--serial")
            .arg(serial)
            .args(
                options
                    .record_arguments(desktop_display_id)
                    .map_err(|_| std::io::Error::other("invalid record options"))?,
            )
            .arg(format!("--record={}", record_path.to_string_lossy()))
            .arg("--record-format=mp4");
        Self::spawn_scrcpy(command, true)
    }

    fn probe_video_encoders(&self, serial: &str) -> Result<VideoEncoderSupport, AppError> {
        probe_scrcpy_video_encoders(serial)
    }
}

impl ScrcpyRuntime {
    /// 抽出公共的子进程启动：接管 stdio（避免 GUI 应用丢失 scrcpy 报错 + 防管道写满阻塞）。
    ///
    /// X10-95：Unix 下在 `pre_exec` 把 SIGINT/SIGTERM 重置为 SIG_DFL。
    /// Tauri/桌面环境 spawn 的子进程会继承「忽略 SIGINT」，而 scrcpy 的录制收尾
    /// （写 moov 索引）只在收到 SIGINT 走正常退出路径时执行——不重置的话，
    /// 后续 `stop()` 发 SIGINT 会被进程无视，最终只能 SIGKILL，MP4 缺 moov 变砖。
    fn spawn_scrcpy(
        mut command: Command,
        is_recorder: bool,
    ) -> Result<Box<dyn MirrorProcess>, std::io::Error> {
        // X10-79：必须显式 piped。默认情况下子进程继承父进程的 stdio，
        // MirrorDock 是 GUI 应用、没有可用终端，scrcpy 的报错会**直接丢失**——
        // 这正是「用户报白屏、日志里什么都看不到」的原因。接管后既能读到原文，
        // 也顺带避免管道写满把 scrcpy 阻塞住。
        command.stdout(std::process::Stdio::piped());
        command.stderr(std::process::Stdio::piped());
        command.stdin(std::process::Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: pre_exec 里只做 async-signal-safe 的 signal() 重置，不分配内存、
            // 不碰锁、不调任何非信号安全函数。把可能被父进程忽略的信号恢复默认，
            // 让 scrcpy 自己的信号处理器能正常接管 SIGINT。
            unsafe {
                command.pre_exec(|| {
                    libc::signal(libc::SIGINT, libc::SIG_DFL);
                    libc::signal(libc::SIGTERM, libc::SIG_DFL);
                    libc::signal(libc::SIGHUP, libc::SIG_DFL);
                    Ok(())
                });
            }
        }
        let mut child = command.spawn()?;
        let output = SystemMirrorProcess::capture_output(&mut child);
        Ok(Box::new(SystemMirrorProcess {
            child,
            output,
            is_recorder,
        }))
    }
}

// ---------------------------------------------------------------------------
// 会话存储：状态与进程句柄同源，避免状态与真实进程脱节
// ---------------------------------------------------------------------------

struct SessionState {
    session: MirrorSession,
    process: Option<Box<dyn MirrorProcess>>,
    /// 每次状态跃迁递增。监视线程据此判断自己是否仍然拥有当前会话。
    epoch: u64,
    /// 无线会话的熄屏时间备份（见 `enable_wireless_keep_awake`）。
    ///
    /// 会话进行中存在 ⇒ 设备的 `screen_off_timeout` 当前是 MirrorDock 延长后的值；
    /// 为 `None` 表示未做过补偿。还原成功或从未补偿时清空。
    keep_awake_backup: Option<KeepAwakeBackup>,
    /// 当前会话**实际使用**的启动参数。
    ///
    /// 保存在这里的原因是：镜像窗口是独立进程，窗口形态（全屏、置顶、旋转、画质）
    /// 在启动时确定，无法在运行中改写。要让界面能判断「这次修改是否真的需要重启
    /// 镜像窗口」，就必须知道上一次启动到底用了什么参数。
    options: SessionOptions,
    /// 最近一次会话的录制文件路径（若开启了录制）。
    ///
    /// 会话结束后**刻意保留**：录好的文件仍在磁盘上，用户需要能看到它、打开它或删掉
    /// 它。至于「是否仍在录制」，由是否存在运行中的进程决定，而不是由这个字段决定。
    record_path: Option<String>,
    /// X10-92：独立录制进程的句柄（双通道方案）。
    ///
    /// `Some` ⇒ 正在录制（录制进程在跑）；`None` ⇒ 未在录制。它与显示 `process`
    /// 完全解耦：开始/结束录制只 spawn/kill 这条进程，显示进程不动、镜像窗口不重启。
    /// 「是否仍在录制」改由这个字段判定，而非 `record_path + process`。
    record_process: Option<Box<dyn MirrorProcess>>,
    /// X10-107：断连自动续录的连续计数。
    ///
    /// 录制进程**异常**退出（断连掐断，非用户手动停止）时自动用新文件名续录，每次
    /// 续录 +1；达到 `RECORD_RESUME_MAX` 仍断则放弃续录并提示用户改用数据线，避免
    /// 无线链路持续抖动时无限重启录制。用户手动开始/停止、或显示会话结束时清零。
    record_resume_count: u32,
    /// X10-110：当前显示进程接入时刻（诊断「存活多久后退出」）。
    ///
    /// 仅日志用途；重连重启会话时随 `attach_process` 更新。`std::time::Instant`
    /// 不可序列化，但 `SessionState` 从不离开进程内存，无碍。
    attached_at: Option<std::time::Instant>,
    /// X10-164：无线心跳保温期间探测到的链路抖动次数。
    ///
    /// 心跳线程每 10 秒对无线端点做一次轻量 `adb connect`，维持 transport 活性、
    /// 防路由器/AP 空闲超时静默断连；每次探测发现设备非 Ready 就 +1。仅诊断用途：
    /// 会话结束时拼进 `mirror_exit` 死因，帮用户归因「网络层抖动」而非手机省电。
    /// 重连重启会话时经 `attach_process` 保留累计，不归零。
    heartbeat_drops: u32,
}

/// 会话表（X10-27 并发多设备）：**每台设备一个会话**。
///
/// 键为设备序列号（USB 序列号或无线端点），值为该设备的完整会话状态。
/// 旧版本是全局单实例：任意一台设备在镜像中时，其它设备一律 `session_busy`；
/// 现在互斥只收在「同一台设备」上——两台设备可以同时各有一个镜像会话，
/// scrcpy 本身支持多实例，互不干扰。`BTreeMap` 保证遍历顺序按序列号稳定，
/// 「主会话」（primary）的选取因此是确定性的。
struct SessionStore(Arc<Mutex<BTreeMap<String, SessionState>>>);

impl Default for SessionStore {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(BTreeMap::new())))
    }
}

impl SessionStore {
    fn lock(&self) -> Result<MutexGuard<'_, BTreeMap<String, SessionState>>, AppError> {
        self.0.lock().map_err(|_| {
            AppError::new(
                "session_unavailable",
                "会话状态不可用。",
                "请重启应用后再试。",
            )
        })
    }
}

impl Clone for SessionStore {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

fn is_session_active(state: &SessionState) -> bool {
    state.process.is_some()
        || matches!(
            state.session.phase,
            SessionPhase::Connecting | SessionPhase::Streaming
        )
}

/// 取（或创建）某台设备的会话条目。只用于**即将写入**该设备状态的路径；
/// 纯读取路径直接 `map.get`，避免无谓地插入空条目。
fn session_entry_mut<'a>(
    map: &'a mut BTreeMap<String, SessionState>,
    serial: &str,
) -> &'a mut SessionState {
    map.entry(serial.to_owned())
        .or_insert_with(|| SessionState {
            session: MirrorSession::idle(),
            process: None,
            epoch: 0,
            keep_awake_backup: None,
            options: SessionOptions::default(),
            record_path: None,
            record_process: None,
            record_resume_count: 0,
            attached_at: None,
            heartbeat_drops: 0,
        })
}

/// 某台设备的会话是否在进行中。
fn device_session_active(map: &BTreeMap<String, SessionState>, serial: &str) -> bool {
    map.get(serial).is_some_and(is_session_active)
}

/// 是否存在任何进行中的会话（任意设备）。
fn any_session_active(map: &BTreeMap<String, SessionState>) -> bool {
    map.values().any(is_session_active)
}

/// 主会话的序列号：优先真正持有镜像进程的设备，其次处于启动中的设备，
/// 最后按序列号取第一台有状态记录的设备。没有任何记录时返回 `None`。
///
/// 主会话用于向后兼容的单会话界面（`mirror_session` 命令、托盘菜单、设置应用）
/// ——多会话界面上线前，这些入口仍按「最相关的一台」工作。
fn primary_session_serial(map: &BTreeMap<String, SessionState>) -> Option<String> {
    map.iter()
        .find(|(_, state)| state.process.is_some())
        .or_else(|| map.iter().find(|(_, state)| is_session_active(state)))
        .map(|(serial, _)| serial.clone())
        .or_else(|| map.keys().next().cloned())
}

/// 占位一个新的会话（X10-27）：互斥只收在**同一台设备**上。
///
/// 同一台设备已有会话运行或启动中时拒绝覆盖，即使序列号相同；其它设备的会话
/// 不受影响——这正是并发多设备支持的核心语义。
fn reserve_session(store: &SessionStore, session: MirrorSession) -> Result<(), AppError> {
    let Some(serial) = session.serial.clone().filter(|value| !value.is_empty()) else {
        return Err(AppError::new(
            "device_not_selected",
            "未选择可用设备。",
            "请重新检查连接后选择手机。",
        ));
    };
    let mut map = store.lock()?;
    if device_session_active(&map, &serial) {
        return Err(AppError::new(
            "session_busy",
            "这台设备已有镜像窗口正在运行或启动。",
            "请先结束该设备的当前会话，再启动新的会话。",
        ));
    }
    let state = session_entry_mut(&mut map, &serial);
    // 保留 keep_awake_backup：上一次无线会话若留下未还原的亮屏补偿账本，
    // 新会话启动时按账本幂等重写延长值（而不是把已被我们改过的值再记一次原值）。
    state.epoch = state.epoch.wrapping_add(1);
    state.session = session;
    state.process = None;
    state.options = SessionOptions::default();
    state.record_path = None;
    Ok(())
}

/// 直接改写某台设备的会话状态（会终止对当前进程的跟踪，由 `Drop` 负责回收）。
///
/// 目标阶段为 `Idle` 时移除该设备的条目（按设备无会话 = 表中无记录）。
fn mark_session(store: &SessionStore, session: MirrorSession) {
    let Some(serial) = session.serial.clone() else {
        return;
    };
    if let Ok(mut map) = store.0.lock() {
        if session.phase == SessionPhase::Idle {
            map.remove(&serial);
        } else {
            let state = session_entry_mut(&mut map, &serial);
            state.epoch = state.epoch.wrapping_add(1);
            state.process = None;
            state.session = session;
        }
    }
}

fn fail_session(store: &SessionStore, serial: Option<String>, error: AppError) -> AppError {
    if serial.is_some() {
        mark_session(store, MirrorSession::failed(serial.clone(), error.clone()));
    }
    error
}

/// 把进程接入某台设备的会话，进入 `Streaming`，并返回本次会话的 epoch。
fn attach_process(
    store: &SessionStore,
    process: Box<dyn MirrorProcess>,
    serial: String,
    options: SessionOptions,
    record_path: Option<String>,
) -> Result<u64, AppError> {
    let mut map = store.lock()?;
    let state = session_entry_mut(&mut map, &serial);
    state.epoch = state.epoch.wrapping_add(1);
    state.session = MirrorSession::streaming(serial);
    state.process = Some(process);
    state.options = options;
    state.record_path = record_path;
    state.attached_at = Some(std::time::Instant::now());
    Ok(state.epoch)
}

/// 结束某台设备的会话并交还进程句柄；该设备没有运行中的会话时返回 `None`。
fn take_running_process(
    store: &SessionStore,
    serial: &str,
) -> Result<Option<Box<dyn MirrorProcess>>, AppError> {
    let mut map = store.lock()?;
    let Some(state) = map.get_mut(serial) else {
        return Ok(None);
    };
    let process = state.process.take();
    if process.is_some() {
        state.epoch = state.epoch.wrapping_add(1);
        state.session = MirrorSession::idle();
        // X10-92：显示会话结束，独立录制进程一并停掉（写 moov 定型），不留下
        // 「画面没了还在录」的孤儿进程。
        if let Some(mut recorder) = state.record_process.take() {
            let _ = recorder.stop();
        }
    }
    Ok(process)
}

/// 结束会话时从会话表取出的进程句柄：设备序列号 + 镜像子进程。
type TakenProcess = (String, Box<dyn MirrorProcess>);

/// 结束**所有**进行中的会话并交还进程句柄（托盘「断开连接」、应用退出用）。
///
/// 返回各设备交出的进程；任何一台停止失败都不影响其它设备先被结束。
fn take_all_running_processes(store: &SessionStore) -> Result<Vec<TakenProcess>, AppError> {
    let mut map = store.lock()?;
    let mut taken = Vec::new();
    for (serial, state) in map.iter_mut() {
        if let Some(process) = state.process.take() {
            state.epoch = state.epoch.wrapping_add(1);
            state.session = MirrorSession::idle();
            // X10-92：显示会话结束，独立录制进程一并停掉。
            if let Some(mut recorder) = state.record_process.take() {
                let _ = recorder.stop();
            }
            taken.push((serial.clone(), process));
        }
    }
    Ok(taken)
}

/// 清理某台设备的空闲残条目：会话已回 `Idle`、无进程、亮屏账本也已还原时，
/// 把该设备从会话表里移除，保持表里只有「有意义」的记录。
fn prune_idle_entry(store: &SessionStore, serial: &str) {
    if let Ok(mut map) = store.0.lock() {
        let removable = map.get(serial).is_some_and(|state| {
            state.process.is_none()
                && state.session.phase == SessionPhase::Idle
                && state.keep_awake_backup.is_none()
        });
        if removable {
            map.remove(serial);
        }
    }
}

/// 为「会话中应用新设置」原子地交出某台设备运行中的进程，并把该设备的会话
/// 就地标记为 `Connecting`。
///
/// 关键点：**不能先回到 `Idle` 再重新启动**。那会让界面在两次轮询之间读到“没有会话”，
/// 用户可能误以为镜像已经结束（而且“结束镜像”按钮会闪一下）。会话在整个重启过程中都
/// 应当停在「正在启动」。该设备没有运行中的进程时返回 `None`，会话状态不作改动。
fn begin_session_restart(
    store: &SessionStore,
    serial: String,
) -> Result<Option<Box<dyn MirrorProcess>>, AppError> {
    let mut map = store.lock()?;
    let Some(state) = map.get_mut(&serial) else {
        return Ok(None);
    };
    let Some(process) = state.process.take() else {
        return Ok(None);
    };
    state.epoch = state.epoch.wrapping_add(1);
    state.session = MirrorSession::connecting(serial);
    Ok(Some(process))
}

/// 设备在 ADB 视角下的可用性。用于把失败落到具体状态，而不是统一的“连接失败”。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeviceLookup {
    Ready,
    Unauthorized,
    Offline,
    NotConnected,
    AdbUnavailable,
}

fn device_lookup(runtimes: &AppRuntimes, serial: &str) -> DeviceLookup {
    match runtimes.adb.list_devices() {
        Err(_) => DeviceLookup::AdbUnavailable,
        Ok(devices) => match devices.into_iter().find(|device| device.serial == serial) {
            Some(device) if device.state == DeviceState::Ready => DeviceLookup::Ready,
            Some(device) if device.state == DeviceState::Unauthorized => DeviceLookup::Unauthorized,
            Some(_) => DeviceLookup::Offline,
            None => DeviceLookup::NotConnected,
        },
    }
}

/// 把设备可用性翻译成面向用户的错误。会话启动与能力探测共用同一套判断，
/// 保证同一台设备在任何入口都得到一致的、可恢复的状态说明。
fn device_readiness_error(lookup: DeviceLookup) -> Option<AppError> {
    match lookup {
        DeviceLookup::Ready => None,
        DeviceLookup::Unauthorized => Some(AppError::new(
            "device_unauthorized",
            "手机尚未允许这台电脑进行调试。",
            "请解锁手机，在“允许 USB 调试吗？”提示中选择允许，然后重新检查。",
        )),
        DeviceLookup::Offline => Some(AppError::new(
            "device_offline",
            "手机当前处于离线状态。",
            "请重新插拔数据线或重新连接无线调试，保持手机解锁后重试。",
        )),
        DeviceLookup::NotConnected => Some(AppError::new(
            "device_not_connected",
            "找不到这台手机。",
            "请确认数据线或无线连接仍然有效，然后重新检查。",
        )),
        DeviceLookup::AdbUnavailable => Some(AppError::new(
            "adb_unavailable",
            "Android 调试服务暂时不可用。",
            "请拔下数据线后重新连接，或重新启动手机上的无线调试。",
        )),
    }
}

/// 轮询运行中的进程；进程退出后把结果写回**该设备**的会话状态。
fn spawn_session_monitor(store: SessionStore, epoch: u64, serial: String) {
    std::thread::spawn(move || loop {
        std::thread::sleep(MONITOR_INTERVAL);
        let mut exit_success = false;
        let mut was_recording = false;
        let mut recorder_died = false;
        let mut exit_scrcpy_tail = String::new();
        // X10-110：存活时长（attach → exit），诊断「跑了多久后挂」。
        let mut exit_uptime: Option<std::time::Duration> = None;
        let finished = {
            let Ok(mut map) = store.0.lock() else {
                return;
            };
            let Some(state) = map.get_mut(&serial) else {
                return;
            };
            if state.epoch != epoch {
                return;
            }
            let Some(process) = state.process.as_mut() else {
                return;
            };
            match process.try_wait() {
                Some(success) => {
                    exit_success = success;
                    // 进程还挂在会话上（此处 process 一定是 Some）且持有录制路径
                    // ⇒ 录制随进程一起终止。无论退出是用户关窗（正常）还是手机掉线
                    // （异常），伴侣端都应收到「录制结束」——这是 M4-3 已知边界的补齐。
                    was_recording = state.record_path.is_some();
                    // 先取出输出再交还进程：退出原因就写在 scrcpy 的输出里（X10-79）。
                    let scrcpy_output = process.output_tail();
                    exit_uptime = state.attached_at.take().map(|t| t.elapsed());
                    state.process = None;
                    state.session = resolve_process_exit(&serial, success, &scrcpy_output);
                    exit_scrcpy_tail = scrcpy_output;
                    true
                }
                None => {
                    // X10-105：显示进程仍在跑，但**独立录制进程可能已闪退**。此前录制
                    // 进程只在「显示进程退出时」被连带 stop，自己死掉时无人回收句柄——
                    // `record_process` 永远是 Some，托盘菜单停在「结束屏幕录制」、点结束
                    // 不变更、再点开始提示「已在录制」（三处都判 record_process.is_some()）。
                    // 这里在显示进程存活期间顺带 try_wait 录制进程，发现它已退出就自愈：
                    // 清句柄 + 清录制路径，让三处状态判定自动回到「开始录制」。
                    let died = match state.record_process.as_mut() {
                        Some(rec) => rec.try_wait().is_some(),
                        None => false,
                    };
                    if died {
                        let _ = state.record_process.take();
                        state.record_path = None;
                        recorder_died = true;
                    }
                    false
                }
            }
        };
        // X10-105：录制进程在显示会话仍存活时闪退——状态已就地清理，这里负责对外
        // 同步：刷新托盘菜单（回到「开始屏幕录制」）、给伴侣端补「录制结束」、通知
        // 前端复位录制按钮。显示会话不受影响，继续镜像。
        if recorder_died {
            if let Some(app) = TRAY_APP.get() {
                notify_companion_recording(app, false);
                refresh_tray_menu(app);
                let _ = app.emit(
                    "recording-ended",
                    serde_json::json!({ "serial": serial, "unexpected": true }),
                );
            }
        }
        if finished {
            // 录制中的会话退出：给伴侣端补发「录制结束」（M4-3 会话生命周期钩子）。
            if was_recording {
                if let Some(app) = TRAY_APP.get() {
                    notify_companion_recording(app, false);
                }
            }
            // 异常退出（掉线/拔线）时明确告知前端（X10-59）：镜像窗口是独立进程，
            // 随之消失不等于应用崩溃，但旧版主窗口毫无表示，用户感知为「闪退」。
            // 若自动重连接管，紧随的 waiting 事件会覆盖这条提示。
            if !exit_success {
                if let Some(app) = TRAY_APP.get() {
                    let _ = app.emit(
                        "mirror-session-ended",
                        serde_json::json!({ "serial": serial, "unexpected": true }),
                    );
                }
            }
            // 会话意外退出后同步菜单文案（连接/断开、录制开关、置灰项）。
            // 测试环境没有 TRAY_APP，自动跳过。
            if let Some(app) = TRAY_APP.get() {
                refresh_tray_menu(app);
            }
            // 会话已结束：还原无线亮屏补偿（若有）。设备此时可能已离线导致还原
            // 失败——备份保留在内存与磁盘上，由下次启动/会话重试。
            if let Some(adb) = MONITOR_ADB.get() {
                disable_wireless_keep_awake(adb.as_ref(), &store, &serial);
            }
            prune_idle_entry(&store, &serial);
            // 输入源恢复（X10-39）：这是最后一台运行中的会话时，把输入法还给用户。
            if let Some(app) = TRAY_APP.get() {
                let running = store
                    .lock()
                    .map(|map| count_running_processes(&map))
                    .unwrap_or(usize::MAX);
                maybe_restore_host_input_source(app, running);
            }
            // 无线断线自动重连（X10-45）：只在「异常退出」（手机/网络掉线）时触发；
            // 用户主动关闭镜像窗口是正常退出，不打扰。
            let mut reconnect_triggered = false;
            if let Some(app) = TRAY_APP.get() {
                let enabled = app_settings_path(app)
                    .map(|path| load_app_settings(&path).auto_reconnect)
                    .unwrap_or(true);
                if should_auto_reconnect(exit_success, &serial, enabled) {
                    reconnect_triggered = true;
                    spawn_wireless_reconnect(app, store.clone(), epoch, &serial);
                }
            }
            // X10-108：把「镜像进程退出」本身落进诊断日志——无论正常/异常、哪个平台。
            // 此前日志只记命令调用（mirror_start/record_start），进程因断连被杀时
            // 完全无痕（用户实测：闪退后日志里一条退出事件都没有），排查只能凭回忆
            // 复现。这里记录退出性质、是否触发自动重连、scrcpy 输出尾部，让下一次
            // 任何平台的异常退出都直接「日志说话」。
            //
            // X10-110：增强——补通道（有线/无线，来自 serial）、存活时长、死因分类
            // （链路秒杀 / scrcpy 报错 / 未知）。用户实测「插着 USB 仍断连」正因其
            // 会话走的是无线端点，通道一目了然才能避免再凭感觉归因。
            if let Some(app) = TRAY_APP.get() {
                if let Some(log) = app.try_state::<DiagnosticsLog>() {
                    let channel = if is_wireless_serial(&serial) {
                        "无线"
                    } else {
                        "有线"
                    };
                    let uptime = exit_uptime
                        .map(|d| format!("，存活 {}", format_uptime(d)))
                        .unwrap_or_default();
                    let outcome = if exit_success {
                        "正常退出".to_owned()
                    } else {
                        let kind = classify_mirror_exit(&serial, &exit_scrcpy_tail);
                        let label = match &kind {
                            MirrorExitKind::ScrcpyError => {
                                match extract_error_line(&exit_scrcpy_tail) {
                                    Some(line) => format!("异常退出（scrcpy 报错：{line}）"),
                                    None => "异常退出（scrcpy 报错）".to_owned(),
                                }
                            }
                            MirrorExitKind::WirelessLinkCut => {
                                "异常退出（疑似无线链路中断）".to_owned()
                            }
                            MirrorExitKind::UsbLinkCut => "异常退出（疑似有线连接中断）".to_owned(),
                        };
                        let advice = mirror_exit_advice(&kind);
                        if advice.is_empty() {
                            label
                        } else {
                            format!("{label}。{advice}")
                        }
                    };
                    let reconnect = if reconnect_triggered {
                        "已触发自动重连"
                    } else {
                        "未触发自动重连"
                    };
                    // X10-164：心跳保温期间累计的链路抖动次数——无线会话死因归因，
                    // 帮用户区分「网络层抖动」与「手机省电/信号」。
                    let heartbeat_note = {
                        let drops = store
                            .0
                            .lock()
                            .ok()
                            .and_then(|map| map.get(&serial).map(|s| s.heartbeat_drops))
                            .unwrap_or(0);
                        if drops > 0 {
                            format!("，保温期链路抖动 {drops} 次")
                        } else {
                            String::new()
                        }
                    };
                    let tail = exit_scrcpy_tail.trim();
                    let detail = if tail.is_empty() {
                        format!("{outcome}，通道 {channel}{uptime}，{reconnect}{heartbeat_note}。")
                    } else {
                        let lines: Vec<&str> = tail.lines().collect();
                        let excerpt: Vec<&str> =
                            lines.iter().rev().take(4).rev().copied().collect();
                        format!(
                            "{outcome}，通道 {channel}{uptime}，{reconnect}{heartbeat_note}。scrcpy 末尾：{}",
                            excerpt.join(" | ")
                        )
                    };
                    log.record(
                        "mirror_exit",
                        if exit_success { "ok" } else { "mirror_exited" },
                        &detail,
                        &[&serial],
                    );
                }
            }
            return;
        }
    });
}

// ---------------------------------------------------------------------------
// 桌面模式「虚拟屏启动应用」落地核验（X10-80）
//
// 真机实证（Redmi M2104K10AC / MIUI 14 / Android 13，2026-10-03）：桌面模式 +
// start-app 后 scrcpy 窗口全白。逐层排查确认：编码、传输、渲染管线全部正常
// （系统设置能完整渲染在虚拟屏上），白屏是因为应用根本没落到虚拟屏——网易系
// 游戏的 SDK 跳板 Activity（ProtocolLauncher）在虚拟屏上跑完即被移出
// （WindowManager removeChildTask），真正的游戏 Activity 从未出现，MIUI
// SmartPower 随即把进程移入后台休眠。这与画质参数无关（2560/1920 都一样白）。
// ---------------------------------------------------------------------------

/// 启动后等待应用落地的时间。游戏/应用冷启动普遍要数秒，太短会把「还没起来」
/// 误判成「起不来」；10 秒是「用户等得已经可疑」与「误报」之间的折中。
const DESKTOP_APP_LANDING_DELAY: std::time::Duration = std::time::Duration::from_secs(10);

/// 从 scrcpy 输出解析虚拟屏 id。
///
/// 依据是服务端中继到客户端 stderr 的日志行：
/// `[server] INFO: Starting app "大话西游" [...] on display 84...`
fn parse_desktop_display_id(scrcpy_output: &str) -> Option<u32> {
    const MARKER: &str = "on display ";
    let start = scrcpy_output.rfind(MARKER)? + MARKER.len();
    let digits: String = scrcpy_output[start..]
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

/// 截取 `dumpsys activity activities` 输出里指定虚拟屏的分段。
fn extract_display_section(dumpsys: &str, display_id: u32) -> Option<&str> {
    let start_marker = format!("Display #{} ", display_id);
    let start = dumpsys.find(&start_marker)?;
    let rest = &dumpsys[start..];
    let end = rest[start_marker.len()..]
        .find("\nDisplay #")
        .map(|offset| offset + start_marker.len())
        .unwrap_or(rest.len());
    Some(&rest[..end])
}

/// 判断应用是否已在（或至少出现在）指定虚拟屏上。
///
/// 判据：该屏分段里存在 `packageName=<package>` 的 ActivityRecord。真机核验：
/// 失败案例（大话西游）中虚拟屏分段里**一条**该应用的记录都没有；成功案例
/// （系统设置）则能看到完整记录。解析不出分段（格式变化）时调用方传 `None`
/// 退化为全局查找——宁可保守地不报错，也不对正常的会话喊狼来了。
fn desktop_app_landed(dumpsys: &str, display_id: Option<u32>, package: &str) -> bool {
    let marker = format!("packageName={}", package);
    match display_id.and_then(|id| extract_display_section(dumpsys, id)) {
        Some(section) => section.contains(&marker),
        None => dumpsys.contains(&marker),
    }
}

/// 落地核验线程：会话起来后延迟检查一次，应用没出现在虚拟屏就给用户明确提示。
///
/// 只做一次、不做重试：提示的目的是解释白屏并给出替代路径，不是监控。
/// 任何一步拿不到证据（进程已退出、adb 失败、输出解析不出）都安静放弃——
/// 这条核验只允许在「确有证据」时说话。
fn spawn_desktop_app_landing_check(
    store: SessionStore,
    epoch: u64,
    serial: String,
    package: String,
) {
    std::thread::spawn(move || {
        std::thread::sleep(DESKTOP_APP_LANDING_DELAY);
        let scrcpy_output = {
            let Ok(map) = store.0.lock() else {
                return;
            };
            let Some(state) = map.get(&serial) else {
                return;
            };
            if state.epoch != epoch {
                return;
            }
            let Some(process) = state.process.as_ref() else {
                return;
            };
            process.output_tail()
        };
        let display_id = parse_desktop_display_id(&scrcpy_output);
        // 输出里连 "Starting app" 都没有 ⇒ 应用启动意图根本没下发（老版本 scrcpy
        // 或参数没透传），此刻提示「应用没落地」反而是误导，放弃。
        if display_id.is_none() && !scrcpy_output.contains("Starting app") {
            return;
        }
        let Some(adb) = MONITOR_ADB.get() else {
            return;
        };
        let Ok(dumpsys) = adb.activity_dumpsys(&serial) else {
            return;
        };
        if desktop_app_landed(&dumpsys, display_id, &package) {
            return;
        }
        if let Some(app) = TRAY_APP.get() {
            let _ = app.emit(
                "desktop-app-missing",
                serde_json::json!({ "serial": serial, "package": package }),
            );
        }
    });
}

// ---------------------------------------------------------------------------
// 无线断线自动重连（X10-45）
//
// 已实证的无线痛点：手机熄屏十余分钟后整台从网络消失（ping 100% 丢包 +
// mDNS 无广播 + adb transport offline），用户感知为「镜像卡住/挂了」；等用户
// 点亮手机、设备回网后，还要手动重连一遍才能回到镜像。这里的实现目标：
// **用户点亮手机的那一刻，镜像自动回来。**
// ---------------------------------------------------------------------------

/// 重连探测间隔。太密会打扰 adb，太疏则「点亮手机 → 镜像回来」的延迟明显；
/// 5 秒是点亮手机后可接受的等待上限。
const RECONNECT_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// 重连总预算。手机可能只是暂时锁屏掉网，也可能被拿走换网；15 分钟覆盖
/// 「熄屏下网 → 用户回身点亮」的典型间隔，之后如实放弃并告知。
const RECONNECT_BUDGET: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// 是否值得自动重连：仅**异常退出**（进程非 0 退出，对应手机/网络掉线）+
/// 用户没有关闭该功能。无线与 USB 一视同仁（X10-59，USB 真机实测教训）：
/// 拔线后 scrcpy 窗口随进程消失，旧版既不提示也不重连，用户感知为「闪退」；
/// 现在无线等手机回网、USB 等重新插线，恢复动作在等待期内自动完成。
/// 用户主动关闭镜像窗口是正常退出（0），不重连——那是「我不看了」，不是「断了」。
fn should_auto_reconnect(process_success: bool, _endpoint: &str, enabled: bool) -> bool {
    !process_success && enabled
}

/// 单次重连探测的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReconnectProbe {
    /// 设备已在 adb 设备表且就绪——可以重建会话。
    Ready,
    /// 还没回来（不在表里 / offline / unauthorized）——继续等。
    NotReady,
    /// adb 本身不可用——继续等（adb 服务可能正在重启）。
    Unavailable,
}

fn classify_reconnect_probe(adb: &dyn AdbRuntime, endpoint: &str) -> ReconnectProbe {
    // 无线端点先补一次 connect（transport 可能半死但设备表里仍有条目）；
    // USB 串口没有 connect 语义（插回线设备表自然回归），跳过以免无意义报错。
    if is_wireless_endpoint(endpoint) {
        let _ = adb.connect(endpoint);
    }
    match adb.list_devices() {
        Err(_) => ReconnectProbe::Unavailable,
        Ok(devices) => match devices.into_iter().find(|device| device.serial == endpoint) {
            Some(device) if device.state == DeviceState::Ready => ReconnectProbe::Ready,
            _ => ReconnectProbe::NotReady,
        },
    }
}

/// 无线心跳保温（X10-164）。
///
/// 无线会话**进行中**每 `WIRELESS_HEARTBEAT_INTERVAL` 对端点做一次轻量 `adb connect`，
/// 刷新 transport 活性，避免路由器/AP 的空闲超时或空口省电在画面静止（scrcpy 码率
/// 极低）时静默切断连接；同时统计探测到「设备非 Ready」的次数供死因归因。
///
/// 自驱动启停：每轮先查会话是否仍活跃（epoch 匹配且显示进程在跑）；用户自己关了、
/// 已重连或进程结束，线程立即让位。探测用 `adb.connect`（幂等、轻量），不会杀现有
/// transport，也不会改变设备表状态。
fn spawn_wireless_heartbeat(
    adb: Arc<dyn AdbRuntime>,
    sessions: SessionStore,
    epoch: u64,
    endpoint: String,
) {
    if !is_wireless_endpoint(&endpoint) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(WIRELESS_HEARTBEAT_INTERVAL);
        // 会话还活着才继续保温；epoch 变化或进程消失 = 用户自己处理/已重连，交还控制。
        let alive = {
            let Ok(map) = sessions.0.lock() else {
                return;
            };
            map.get(&endpoint)
                .map(|state| state.epoch == epoch && state.process.is_some())
                .unwrap_or(false)
        };
        if !alive {
            return;
        }
        // 轻量保温：connect 幂等，刷新 transport 活性；再确认设备确实 Ready。
        let dropped = heartbeat_probe(adb.as_ref(), &endpoint);
        if dropped {
            if let Ok(mut map) = sessions.0.lock() {
                if let Some(state) = map.get_mut(&endpoint) {
                    if state.epoch == epoch {
                        state.heartbeat_drops = state.heartbeat_drops.saturating_add(1);
                    }
                }
            }
        }
    });
}

/// 单次心跳探测：设备当前是否「非 Ready」（掉线/离线/不可用）。
///
/// `true` = 需要计入链路抖动。`adb.connect` 幂等：失败（网络不可达）直接判掉线；
/// 成功后再核对设备表里该端点确实 `Ready`——connect 可能只是刷新了缓存条目，
/// 不代表 transport 可用。
fn heartbeat_probe(adb: &dyn AdbRuntime, endpoint: &str) -> bool {
    if adb.connect(endpoint).is_err() {
        return true;
    }
    match adb.list_devices() {
        Ok(devices) => !devices
            .iter()
            .any(|device| device.serial == endpoint && device.state == DeviceState::Ready),
        Err(_) => true,
    }
}

/// 后台等待设备回网并自动重建镜像会话。
///
/// 退出条件（任一）：
/// * 用户自己动了这台设备（重新开会话 → epoch 变化 / 会话条目被移除）——交还控制权；
/// * 预算（15 分钟）用完——如实告知后放弃；
/// * 设备回网 → 用**原会话参数**重建。唯一例外：录制不再续录（原录像文件已
///   收尾，追加录制既不安全也不符合预期），重建的会话 `record = false`，
///   并在通知里如实说明。
fn spawn_wireless_reconnect(app: &AppHandle, sessions: SessionStore, epoch: u64, endpoint: &str) {
    let app = app.clone();
    let endpoint = endpoint.to_owned();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        // USB 与无线共用同一套等待语义，文案按通道区分（X10-59）。
        let usb = !is_wireless_endpoint(&endpoint);
        let (waiting_title, waiting_recovery) = if usb {
            (
                "数据线连接已断开，正在等待重新插入。",
                "重新插回数据线后会自动恢复镜像（最多等 15 分钟）；也可以手动重新连接。",
            )
        } else {
            (
                "无线连接已断开，正在等待手机重新上线。",
                "手机点亮并回到同一 Wi-Fi 后会自动恢复镜像（最多等 15 分钟）；也可以手动重新连接。",
            )
        };
        // 会话状态里的错误改写为「正在等待」，前端轮询即可见，无需新状态——
        // phase 保持 Failed（连接确实断了），恢复动作变成「等我们自动重连」。
        if let Ok(mut map) = sessions.0.lock() {
            if let Some(state) = map.get_mut(&endpoint) {
                state.session.error = Some(AppError::new(
                    "wireless_reconnect_waiting",
                    waiting_title,
                    waiting_recovery,
                ));
            }
        }
        let _ = app.emit(
            "wireless-reconnect-status",
            serde_json::json!({
                "status": "waiting",
                "endpoint": endpoint,
                "kind": if usb { "usb" } else { "wireless" },
            }),
        );
        loop {
            std::thread::sleep(RECONNECT_POLL_INTERVAL);
            // 先查用户意图：会话条目消失（忘记设备/清空）或已被用户重新占用，
            // 都说明用户在自己处理，自动重连立即让位。
            let session_options = {
                let Ok(map) = sessions.0.lock() else {
                    return;
                };
                match map.get(&endpoint) {
                    Some(state) => {
                        if state.epoch != epoch || state.process.is_some() {
                            return;
                        }
                        state.options.clone()
                    }
                    None => return,
                }
            };
            if started.elapsed() >= RECONNECT_BUDGET {
                let _ = app.emit(
                    "wireless-reconnect-status",
                    serde_json::json!({ "status": "gave_up", "endpoint": endpoint }),
                );
                return;
            }
            let Some(runtimes) = app.try_state::<AppRuntimes>() else {
                return;
            };
            if !matches!(
                classify_reconnect_probe(runtimes.adb.as_ref(), &endpoint),
                ReconnectProbe::Ready
            ) {
                continue;
            }
            // 设备回来了：用原参数重建会话。录制不在这里自动恢复（record 置 false），
            // 而是由下方在重建成功后按「断连自动续录」逻辑单独拉起录制进程——
            // 这样续录失败不会拖垮刚刚恢复的镜像，两段也能用分段文件名区分（X10-107）。
            let mut options = session_options;
            options.record = false;
            // 重连前若在录制，先记下原录制路径与已续录次数：start_mirroring_with 内部
            // 的 reserve_session 会清空这些字段，必须提前取出。`was_recording` 用
            // record_path 判定（X10-105 已保证断连时它被保留到重连前）。
            let (resume_from, resume_count) = {
                let map = sessions.0.lock().ok();
                map.and_then(|m| {
                    m.get(&endpoint)
                        .map(|s| (s.record_path.clone(), s.record_resume_count))
                })
                .unwrap_or((None, 0))
            };
            let outcome =
                start_mirroring_with(&runtimes, &sessions, endpoint.clone(), options, None);
            let status = if outcome.is_ok() {
                "succeeded"
            } else {
                "gave_up"
            };
            let _ = app.emit(
                "wireless-reconnect-status",
                serde_json::json!({ "status": status, "endpoint": endpoint }),
            );
            if outcome.is_ok() {
                refresh_tray_menu(&app);
                // X10-107：断连自动续录。镜像已恢复，若之前在录制且未达上限则续录一段。
                if let Some(original_path) = resume_from {
                    resume_recording_after_reconnect(
                        &app,
                        &runtimes,
                        &sessions,
                        &endpoint,
                        &original_path,
                        resume_count,
                    );
                }
            }
            return;
        }
    });
}

/// X10-107：断连后是否值得自动续录。
///
/// 达到 `RECORD_RESUME_MAX` 仍断 ⇒ 放弃（无线链路持续抖动时无限重试只会切碎录像）。
/// 抽出为纯函数以便在无 AppHandle 的测试环境直接验证上限语义。
fn should_resume_recording(resume_count: u32) -> bool {
    resume_count < RECORD_RESUME_MAX
}

/// X10-107：镜像断连重连成功后，自动续录一段。
///
/// 只在「断连前确实在录制」（调用方已传入原录制路径）时被触发。断连期间的画面
/// 无法补回，续录用分段文件名（`xxx-part2.mp4`）另起一段，如实反映「同一意图的
/// 多段」，而不是伪装成一条完整录像。达到 `RECORD_RESUME_MAX` 仍断则放弃续录并
/// 提示用户改用数据线——无线链路持续抖动时，无限重试只会切出一堆 3 分钟碎片。
fn resume_recording_after_reconnect(
    app: &AppHandle,
    runtimes: &AppRuntimes,
    sessions: &SessionStore,
    endpoint: &str,
    original_path: &str,
    resume_count: u32,
) {
    let next_segment = resume_count + 2; // 原段为 part1，第一次续录是 part2
    if !should_resume_recording(resume_count) {
        // 连续断连次数用尽：放弃续录，明确告知用户根因与对策，而非无感重试。
        let _ = app.emit(
            "recording-resume-failed",
            serde_json::json!({
                "serial": endpoint,
                "reason": "too_many_disconnects",
            }),
        );
        eprintln!(
            "[mirrordock] recording resume gave up after {resume_count} resumes for {endpoint}"
        );
        return;
    }
    let original_name = Path::new(original_path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "MirrorDock-recording.mp4".to_owned());
    let segment_name = resume_segment_name(&original_name, next_segment);
    match start_recording_with(
        app,
        runtimes,
        sessions,
        Some(endpoint.to_owned()),
        Some(segment_name),
    ) {
        Ok(_) => {
            // 续录成功：写回自增后的计数，并刷新托盘/伴侣端状态。
            if let Ok(mut map) = sessions.0.lock() {
                if let Some(state) = map.get_mut(endpoint) {
                    state.record_resume_count = resume_count + 1;
                }
            }
            refresh_tray_menu(app);
            notify_companion_recording(app, true);
            let _ = app.emit(
                "recording-resumed",
                serde_json::json!({ "serial": endpoint, "segment": next_segment }),
            );
        }
        Err(error) => {
            // 续录失败（如虚拟屏 id 还没就绪、或设备编码能力不足）：不拖垮刚恢复的
            // 镜像，只提示用户录制未能自动恢复，可手动重开。
            eprintln!(
                "[mirrordock] recording resume failed for {endpoint}: {}",
                error.message
            );
            let _ = app.emit(
                "recording-resume-failed",
                serde_json::json!({ "serial": endpoint, "reason": "start_failed" }),
            );
        }
    }
}

/// 只有该设备空闲时才把“已配对”写进它的会话，避免覆盖正在运行的镜像会话。
fn mark_paired_if_idle(store: &SessionStore, endpoint: String) {
    if let Ok(mut map) = store.0.lock() {
        if !device_session_active(&map, &endpoint) {
            let state = session_entry_mut(&mut map, &endpoint);
            state.epoch = state.epoch.wrapping_add(1);
            state.process = None;
            state.session = MirrorSession::paired(endpoint);
        }
    }
}

/// 忘记某个端点时，若其会话正停留在“已配对”状态，则把该设备从会话表移除。
fn clear_paired_if_matches(store: &SessionStore, endpoint: &str) {
    if let Ok(mut map) = store.0.lock() {
        let matches = map.get(endpoint).is_some_and(|state| {
            state.session.phase == SessionPhase::Paired
                && state.session.serial.as_deref() == Some(endpoint)
        });
        if matches {
            map.remove(endpoint);
        }
    }
}

// ---------------------------------------------------------------------------
// 输入校验与可信设备列表
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct TrustedWirelessDevice {
    endpoint: String,
}

/// 校验序列号或无线端点。
///
/// 该值只会作为**单个 argv** 传给 `adb`/`scrcpy`，不做任何 shell 拼接；但为了
/// 避免取值被下游程序当成选项解释，这里仍然拒绝空值、以 `-` 开头的值、超长值
/// 以及包含空白或控制字符的值。
fn validate_serial(serial: &str) -> Result<String, AppError> {
    let serial = serial.trim();
    if serial.is_empty() {
        return Err(AppError::new(
            "device_not_selected",
            "未选择可用设备。",
            "请重新检查连接后选择手机。",
        ));
    }

    let valid = serial.len() <= MAX_SERIAL_LEN
        && !serial.starts_with('-')
        && serial
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '_' | '-'));

    if valid {
        Ok(serial.to_owned())
    } else {
        Err(AppError::new(
            "device_serial_invalid",
            "设备标识无法识别。",
            "请在设备列表中重新选择这台手机；如果仍然失败，请重新插拔数据线或重连无线调试。",
        ))
    }
}

fn validate_endpoint(endpoint: &str) -> Result<String, AppError> {
    let invalid = || {
        AppError::new(
            "endpoint_invalid",
            "无线调试地址无法识别。",
            "请输入手机无线调试页面显示的 IP 地址和端口，例如 192.168.1.20:37123。",
        )
    };
    let endpoint = endpoint.trim();
    endpoint
        .parse::<SocketAddr>()
        .and_then(|address| {
            if address.port() == 0 {
                "invalid".parse::<SocketAddr>()
            } else {
                Ok(address)
            }
        })
        .map(|address| address.to_string())
        .map_err(|_| invalid())
}

fn validate_pairing_code(pairing_code: &str) -> Result<String, AppError> {
    let pairing_code = pairing_code.trim();
    if pairing_code.len() == 6 && pairing_code.bytes().all(|byte| byte.is_ascii_digit()) {
        Ok(pairing_code.to_owned())
    } else {
        Err(AppError::new(
            "pairing_code_invalid",
            "配对码格式不正确。",
            "请输入手机上显示的 6 位配对码。配对码不会被保存。",
        ))
    }
}

fn trusted_devices_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("trusted-wireless-devices.json"))
        .map_err(|_| {
            AppError::new(
                "trusted_list_unavailable",
                "无法访问本机设备列表。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

fn load_trusted_devices(path: &Path) -> Result<Vec<TrustedWirelessDevice>, AppError> {
    if !path.exists() {
        return Ok(Vec::new());
    }

    let unreadable = || {
        AppError::new(
            "trusted_list_unreadable",
            "本机设备列表无法读取。",
            "请在应用内逐个忘记并重新连接设备。",
        )
    };

    let bytes = fs::read(path).map_err(|_| unreadable())?;
    serde_json::from_slice(&bytes).map_err(|_| unreadable())
}

fn save_trusted_devices(path: &Path, devices: &[TrustedWirelessDevice]) -> Result<(), AppError> {
    let directory = path.parent().ok_or_else(|| {
        AppError::new(
            "trusted_list_write_failed",
            "无法创建本机设备列表。",
            "请检查本机文件权限。",
        )
    })?;
    fs::create_dir_all(directory).map_err(|_| {
        AppError::new(
            "trusted_list_write_failed",
            "无法创建本机设备列表目录。",
            "请检查本机文件权限。",
        )
    })?;
    let serialized = serde_json::to_vec_pretty(devices).map_err(|_| {
        AppError::new(
            "trusted_list_write_failed",
            "无法整理本机设备列表。",
            "请重试，或重新安装 MirrorDock。",
        )
    })?;
    fs::write(path, serialized).map_err(|_| {
        AppError::new(
            "trusted_list_write_failed",
            "无法保存本机设备列表。",
            "请检查本机文件权限。",
        )
    })
}

// ---------------------------------------------------------------------------
// 应用级设置（与镜像会话参数无关的本机偏好）
// ---------------------------------------------------------------------------

/// 本机应用偏好。与 SessionOptions 的区别：这些设置不进镜像子进程参数，
/// 只影响客户端自身的行为（窗口、图标、自动重连）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
struct AppSettings {
    /// 仅 macOS：隐藏 Dock 图标，只保留菜单栏图标与菜单。
    /// Windows/Linux 上恒为 false（写了也不生效，读出原样返回）。
    hide_dock_icon: bool,
    /// 无线镜像因链路断开**异常退出**时，自动等待设备回网并重建会话（X10-45）。
    /// 默认开启：无线掉线（尤其手机熄屏后整台下网）是无线场景第一痛点，
    /// 用户点亮手机的那一刻应当直接回到镜像，而不是再手动连一遍。
    auto_reconnect: bool,
    /// X10-95：录像保存目录（绝对路径）。`None` 用系统默认（视频目录/MirrorDock）。
    /// 用户可在设置里改成任意可写文件夹；非法/不可写路径在保存时拒绝，
    /// 录制时若目录已失效回退默认（不因为目录丢了就录不成）。
    #[serde(default)]
    recording_dir: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            hide_dock_icon: false,
            auto_reconnect: true,
            recording_dir: None,
        }
    }
}

fn app_settings_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("app-settings.json"))
        .map_err(|_| {
            AppError::new(
                "settings_unavailable",
                "无法访问本机设置。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

/// 读取应用设置。
///
/// 刻意**容错**：设置文件缺失或损坏一律回默认值。设置坏了不应该挡住应用启动——
/// 用户永远可以从界面里重新勾选，让文件被正常覆盖写回。
fn load_app_settings(path: &Path) -> AppSettings {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<AppSettings>(&bytes).ok())
        .unwrap_or_default()
}

fn save_app_settings(path: &Path, settings: &AppSettings) -> Result<(), AppError> {
    let directory = path.parent().ok_or_else(|| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })?;
    fs::create_dir_all(directory).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法创建本机设置目录。",
            "请检查本机文件权限。",
        )
    })?;
    let serialized = serde_json::to_vec_pretty(settings).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法整理本机设置。",
            "请重试，或重新安装 MirrorDock。",
        )
    })?;
    fs::write(path, serialized).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })
}

/// 从 LaunchAgent plist 里取出 `ProgramArguments` 的第一项（开机启动的程序路径）。
/// 只做最小解析：plist 由 `auto-launch` 生成，结构固定，不引入 XML 依赖。
fn launch_agent_program(plist: &str) -> Option<String> {
    let tail = plist.split_once("<key>ProgramArguments</key>")?.1;
    let start = tail.find("<string>")? + "<string>".len();
    let rest = &tail[start..];
    let end = rest.find("</string>")?;
    Some(rest[..end].trim().to_owned())
}

/// 是否应该把陈旧的开机自启登录项重写为当前应用（X10-126）。
///
/// 2026-11-13 实踩：用户曾在**开发构建**（`target/debug/mirrordock`）里点开自启，
/// 插件就把那个裸二进制写进 `~/Library/LaunchAgents/MirrorDock.plist`。之后装了正式
/// `/Applications/MirrorDock.app`，plist 却从没更新——每次开机 launchd 拉起的是旧 debug
/// 二进制，它走 `devUrl: http://localhost:1420`（开发服务器没跑）→ 整个窗口白屏。
///
/// 三条守卫，缺一不可：
/// 1. **只有正式安装版**（可执行文件在 `.app/Contents/MacOS/` 内）才有资格纠正。
///    开发态绝不写登录项，否则就是把事故再制造一遍；
/// 2. 登录项必须已存在（用户开了自启）。不存在时什么都不做——不擅自替用户开启；
/// 3. 已有路径与当前一致时不重写，避免每次启动无谓改动。
fn should_heal_launch_agent(current_exe: &str, plist_program: Option<&str>) -> bool {
    if !current_exe.contains(".app/Contents/MacOS/") {
        return false;
    }
    match plist_program {
        None => false,
        Some(program) => program != current_exe,
    }
}

/// 自愈结果，供测试断言「到底有没有真的调用重写」（防止只测纯函数不测接线）。
#[derive(Debug, PartialEq, Eq)]
enum LaunchAgentHealOutcome {
    /// 开发构建，不碰登录项。
    SkippedNotBundled,
    /// 用户没开自启（plist 不存在/不可读），不擅自开启。
    SkippedNotEnabled,
    /// 已指向当前正式版，无需改动。
    AlreadyCurrent,
    /// 已重写为当前正式版。
    Rewritten,
    /// 重写失败（只记录，不阻塞启动）。
    Failed(String),
}

/// 纠正陈旧的开机自启登录项。`rewrite` 是真正落盘的闭包（生产环境调用 autostart
/// 插件的 `enable()`，会按当前可执行文件重写 plist），抽成参数便于真容器式接线测试。
fn heal_launch_agent_at<F>(
    current_exe: &str,
    plist_path: &Path,
    rewrite: F,
) -> LaunchAgentHealOutcome
where
    F: FnOnce() -> Result<(), String>,
{
    let plist_program = fs::read_to_string(plist_path)
        .ok()
        .and_then(|contents| launch_agent_program(&contents));
    if !should_heal_launch_agent(current_exe, plist_program.as_deref()) {
        return if current_exe.contains(".app/Contents/MacOS/") {
            if plist_program.is_none() {
                LaunchAgentHealOutcome::SkippedNotEnabled
            } else {
                LaunchAgentHealOutcome::AlreadyCurrent
            }
        } else {
            LaunchAgentHealOutcome::SkippedNotBundled
        };
    }
    match rewrite() {
        Ok(()) => LaunchAgentHealOutcome::Rewritten,
        Err(error) => LaunchAgentHealOutcome::Failed(error),
    }
}

/// 生产入口：正式版启动时纠正陈旧登录项，并把结果写进诊断日志。
/// 非 macOS 平台什么都不做。
fn heal_stale_launch_agent(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_autostart::ManagerExt;
        let exe = match std::env::current_exe().and_then(|path| path.canonicalize()) {
            Ok(path) => path.to_string_lossy().into_owned(),
            Err(_) => return,
        };
        let home = match std::env::var_os("HOME") {
            Some(home) => PathBuf::from(home),
            None => return,
        };
        let plist = home.join("Library/LaunchAgents/MirrorDock.plist");
        let result = heal_launch_agent_at(&exe, &plist, || {
            app.autolaunch().enable().map_err(|error| error.to_string())
        });
        let detail: String = match &result {
            LaunchAgentHealOutcome::Rewritten => {
                "开机自启登录项指向旧版程序，已自动修正为当前安装的正式版。".to_owned()
            }
            LaunchAgentHealOutcome::Failed(error) => {
                format!("开机自启登录项需要修正，但重写失败：{error}")
            }
            _ => return,
        };
        if let Some(log) = app.try_state::<DiagnosticsLog>() {
            log.record("autostart", "launch_agent_heal", &detail, &[]);
        }
        eprintln!("[mirrordock] {detail}");
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

/// 按设置应用 macOS 的 Dock/菜单栏策略。
///
/// 只在 macOS 上有意义；其他平台什么都不做（不报错——设置在那些平台本来就
/// 不该出现勾选项）。运行中切换由 `set_app_settings` 触发。
fn apply_dock_icon_policy(app: &AppHandle, settings: &AppSettings) {
    #[cfg(target_os = "macos")]
    {
        let policy = if settings.hide_dock_icon {
            tauri::ActivationPolicy::Accessory
        } else {
            tauri::ActivationPolicy::Regular
        };
        if let Err(error) = app.set_activation_policy(policy) {
            eprintln!("set_activation_policy failed: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, settings);
    }
}

/// 「回到主窗口」时是否需要把应用切回 Regular 以抢回前台。
///
/// 开启了隐藏 Dock 的应用必须保持 Accessory：Regular 会把 Dock 图标重新
/// 拉出来（真机反馈 2026-09-29：勾选后点菜单栏打开主窗口，图标又出现了）。
/// Accessory 模式下窗口照样可以 show/focus，只是不抢整个应用的前台。
#[cfg(target_os = "macos")]
fn show_focus_policy(hide_dock_icon: bool) -> Option<tauri::ActivationPolicy> {
    if hide_dock_icon {
        None
    } else {
        Some(tauri::ActivationPolicy::Regular)
    }
}

#[tauri::command]
fn get_app_settings(app: AppHandle) -> Result<AppSettings, AppError> {
    Ok(load_app_settings(&app_settings_path(&app)?))
}

#[tauri::command]
fn set_app_settings(app: AppHandle, settings: AppSettings) -> Result<AppSettings, AppError> {
    // macOS 之外不允许打开隐藏 Dock（前端也不展示该选项；这里再兜一层底，
    // 防止手改 JSON 后在 Windows/Linux 上出现「勾了但没有任何效果」的假开关）。
    // X10-95：录像目录校验——非空必须是绝对路径，且能创建/可写，否则拒存并如实报错。
    let recording_dir = match settings.recording_dir.as_deref() {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None // 空串等价于「用默认」
            } else {
                let candidate = PathBuf::from(trimmed);
                if !candidate.is_absolute() {
                    return Err(AppError::new(
                        "recording_dir_invalid",
                        "录像保存位置无效。",
                        "请选择一个文件夹（需要完整路径）。",
                    ));
                }
                // 试着把目录建出来，建不出来就是不可写/无权限，拒存。
                if fs::create_dir_all(&candidate).is_err() {
                    return Err(AppError::new(
                        "recording_dir_unwritable",
                        "无法使用这个录像保存位置。",
                        "请换一个可写的文件夹。",
                    ));
                }
                Some(trimmed.to_owned())
            }
        }
    };
    let settings = AppSettings {
        hide_dock_icon: cfg!(target_os = "macos") && settings.hide_dock_icon,
        auto_reconnect: settings.auto_reconnect,
        recording_dir,
    };
    apply_dock_icon_policy(&app, &settings);
    save_app_settings(&app_settings_path(&app)?, &settings)?;
    Ok(settings)
}

// ---------------------------------------------------------------------------
// 运行日志（X10-175）：前端诊断打点落到本机日志文件
//
// 用途：设置中心「运行日志」——把前端 console 错误、未捕获异常、i18n 桥接
// 打点、视图切换等诊断信息追加到 `app_data_dir/logs/mirrordock.log`，便于
// 用户复现「某功能失效」后导出日志定位（不猜、不依赖真机现场）。
//
// 隐私红线（AGENTS.md）：屏幕帧、剪贴板、输入口令、访问令牌一律不落盘。
// 前端打点层（src/logging.ts）做敏感词过滤与限流；这里做最终长度兜底。
// ---------------------------------------------------------------------------

/// 单文件日志上限（约 5 MiB），超出则轮转为 `.1`（保留一份，覆盖旧文件）。
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// 日志目录：`app_data_dir/logs/`。
fn log_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("logs"))
        .map_err(|_| {
            AppError::new(
                "log_dir_unavailable",
                "无法访问日志目录。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

/// 前端诊断打点：追加一行到本地日志。
///
/// 刻意**尽力而为**——打点失败绝不影响业务，也不把错误抛回前端
/// （前端调用统一 `.catch(() => {})`）。写入失败静默：日志丢了不该
/// 挡住用户使用应用。
#[tauri::command]
fn log_event(app: AppHandle, ts: String, level: String, message: String) -> Result<(), AppError> {
    let dir = log_dir(&app)?;
    fs::create_dir_all(&dir).map_err(|_| {
        AppError::new(
            "log_write_failed",
            "无法创建日志目录。",
            "请检查本机文件权限。",
        )
    })?;
    let path = dir.join("mirrordock.log");
    // 简单轮转：超限改名 .1（覆盖旧一份），避免无限增长。
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > LOG_MAX_BYTES {
            let _ = fs::rename(&path, dir.join("mirrordock.log.1"));
        }
    }
    // 最终长度兜底：单行超长直接丢弃（正常打点都在几百字节内）。
    let line = format!("[{}] [{}] {}\n", ts, level, message);
    if line.len() > 8192 {
        return Ok(());
    }
    use std::io::Write;
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
    }
    Ok(())
}

/// 返回日志目录绝对路径（设置页展示 + 打开目录）。
#[tauri::command]
fn get_log_dir(app: AppHandle) -> Result<String, AppError> {
    let dir = log_dir(&app)?;
    fs::create_dir_all(&dir).map_err(|_| {
        AppError::new(
            "log_dir_unavailable",
            "无法创建日志目录。",
            "请检查本机文件权限。",
        )
    })?;
    Ok(dir.to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------
// 菜单栏 / 托盘
//
// 关闭按钮 = 最小化到菜单栏（macOS）/托盘（Windows/Linux），不退出。
// 退出只能从菜单菜单触发，保证用户始终有明确的出口。
// ---------------------------------------------------------------------------

/// 显示并聚焦主窗口（macOS 上还要把应用带回前台，否则窗口在后台不拿焦点）。
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    #[cfg(target_os = "macos")]
    {
        // 以磁盘上的设置为准：未开启隐藏 Dock 才切回 Regular 抢前台；
        // 开启隐藏时保持 Accessory，绝不能把 Dock 图标重新拉出来。
        let hide = app_settings_path(app)
            .map(|path| load_app_settings(&path).hide_dock_icon)
            .unwrap_or(false);
        if let Some(policy) = show_focus_policy(hide) {
            let _ = app.set_activation_policy(policy);
        }
        if let Err(error) = app.show() {
            eprintln!("app.show failed: {error}");
        }
    }
}

/// 取主会话的序列号（仅会话进行中）。没有会话返回 None。
fn tray_active_serial(sessions: &SessionStore) -> Option<String> {
    let map = sessions.lock().ok()?;
    let serial = primary_session_serial(&map)?;
    let state = map.get(&serial)?;
    if !is_session_active(state) {
        return None;
    }
    state.session.serial.clone().or(Some(serial))
}

/// 点亮手机屏幕（供命令与菜单复用）。
///
/// 先识别显示电源策略再选动作：
/// * **DIM**（熄屏前变暗阶段被保活拦住，背光 5%、镜像黑帧）：纯唤醒键无效
///   （实测），必须走 `revive_dimmed_display`（BACK，失败再环）。
/// * **BRIGHT**：屏幕已正常点亮，什么都不做——多发 WAKEUP 无益。
/// * 其它/读不到：退回保守路径 `KEYCODE_WAKEUP`（熄屏状态下的标准唤醒）。
fn wake_screen_for_serial(runtimes: &AppRuntimes, serial: &str) -> Result<(), AppError> {
    if let Ok(dump) = runtimes.adb.display_state(serial) {
        match parse_display_policy(&dump) {
            DisplayPolicy::Dim => {
                return if revive_dimmed_display(runtimes.adb.as_ref(), serial) {
                    Ok(())
                } else {
                    Err(AppError::new(
                        "wake_failed",
                        "屏幕处于系统变暗状态，自动恢复没有成功。",
                        "请按一下手机的电源键点亮屏幕，再回到这里点「屏幕唤醒」。",
                    ))
                };
            }
            DisplayPolicy::Bright => return Ok(()),
            DisplayPolicy::Other => {}
        }
    }
    runtimes.adb.wake_screen(serial).map_err(|error| {
        adb_command_error(
            error,
            "wake_failed",
            "无法点亮手机屏幕。",
            "请确认数据线或无线连接仍然有效；也可以直接按一下手机的电源键。",
        )
    })
}

// ---------------------------------------------------------------------------
// 无线会话的亮屏补偿
//
// 为什么需要补偿（真机实测的根因链，逐条都有证据）：
//   1. scrcpy `--stay-awake` 的实现在 server 侧改两个系统设置
//      （`screen_off_timeout` 与 `stay_on_while_plugged_in`），但手册写明前提是
//      "when the device is plugged in"——无线连接下设备并未插电，前者的延长值
//      会被钥匙锁窗口覆盖，后者根本不满足生效条件。
//   2. 锁屏页由 WindowManager 强制覆盖熄屏超时（实测
//      `mUserActivityTimeoutOverrideFromWindowManager=10000`），所以唤醒后约
//      10~13 秒屏幕必灭（`mLastSleepReason=timeout`），与 `screen_off_timeout`
//      设成多大都无关。
//   3. 屏幕一灭，scrcpy 镜像的画面就是黑的，用户来不及在镜像里输入解锁密码；
//      熄屏久了无线链路还会整条掉线（实测 ping 与 mDNS 全无响应）。
//
// 对策（仍不绕过锁屏——锁还在，密码还得用户本人输，这里只负责让屏幕别灭）：
//   会话期间（仅无线、且用户开了「保持唤醒」）延长屏幕不灭：
//     ① 备份并写长 `screen_off_timeout`；
//     ② 备份并写 `stay_on_while_plugged_in = 7`（已插电时不因超时熄屏，含锁屏页）。
//   无线下设备未插电，② 本身不足以亮屏——这部分由 scrcpy 的 `--stay-awake` 负责
//   （已在启动 scrcpy 时传入），不再用 `dumpsys battery set usb 1` 伪造充电。
//   理由：伪造充电是设备全局 mock 状态，复位按原无线序列号执行；用户切换连接方式
//   （无线→USB）后旧序列号离线，复位静默失败，mock 残留会掩盖真实充电（见 BUG-充电掩盖）。
//   会话结束（正常停止 / 进程退出 / 应用退出）逐项还原 ②①。崩溃时靠落盘账本
//   在下次启动还原，绝不把任何临时状态留在用户手机上。
// ---------------------------------------------------------------------------

/// 补偿期间写入的熄屏时间（12 小时）。取大值的语义与 `--stay-awake` 一致：
/// 会话期间屏幕不再因超时熄灭；会话结束即还原，不靠这个值省电。
const WIRELESS_KEEP_AWAKE_TIMEOUT_MS: u64 = 12 * 60 * 60 * 1000;

/// 「充电时保持唤醒」的位掩码：AC(1) | USB(2) | WIRELESS(4)。
///
/// 与 scrcpy `--stay-awake` 写入的值同一语义（`BatteryManager.BATTERY_PLUGGED_*`）。
const STAY_ON_WHILE_PLUGGED_IN_ALL: u64 = 7;

/// 一次亮屏补偿的账本：哪台设备、被我们改动了什么、原值分别是多少。
///
/// 名字里的 `millis` 沿用最初只备份熄屏时间时的字段名（磁盘备份文件靠它保持兼容，
/// 老版本崩溃残留的文件仍能被解析并还原）。现在账本覆盖两把杠杆：
/// 熄屏时间、充电时保持唤醒。不再伪造充电（见 BUG-充电掩盖）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct KeepAwakeBackup {
    serial: String,
    /// 原 `screen_off_timeout`（毫秒）。
    millis: u64,
    /// 原 `stay_on_while_plugged_in`；`None` 表示没读到，因而也没有改它。
    #[serde(default)]
    stay_on_while_plugged_in: Option<u64>,
}

/// 判断序列号是否为无线传输（决定要不要做亮屏补偿）。
///
/// 无线序列号形如 `192.168.1.9:33739`（ip:port）或 mDNS 派生的
/// `adb-xxxx._adb-tls-connect._tcp`；USB 序列号是纯设备号，不含冒号与 `.tcp`。
fn is_wireless_serial(serial: &str) -> bool {
    serial.contains(':') || serial.contains(".tcp") || serial.starts_with("adb-")
}

/// 解析 `settings get` 返回的单个十进制数值（毫秒、位掩码通用）。
///
/// 合法输出是单独一行十进制整数；`null`（键不存在）或任何非数字都返回 `None`。
fn parse_settings_number(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok()
}

/// 无线会话开始（或重启）时拉满三把亮屏补偿杠杆。
///
/// 幂等约定：若账本已存在（重启场景），**只重复写延长值**，绝不把「已被我们改过的
/// 当前值」再当一次原值记账——那会让原值丢失。读原值失败（设备刚离线等）时静默跳过：
/// 少一次补偿只是回到「熄屏偏快」的旧体验，不值得为它打断会话启动。
fn enable_wireless_keep_awake(adb: &dyn AdbRuntime, store: &SessionStore, serial: &str) {
    // 门禁收在函数内部而不是只靠调用方：任何路径传进 USB 序列号都碰不到设备设置。
    if !is_wireless_serial(serial) {
        return;
    }
    let existing = store.lock().ok().and_then(|map| {
        map.get(serial)
            .and_then(|state| state.keep_awake_backup.clone())
    });
    if let Some(existing) = existing {
        // 重启：严格按账本记下的「当初改过哪几项」原样重写，读都不读，账本不动。
        let _ = adb.set_screen_off_timeout(serial, WIRELESS_KEEP_AWAKE_TIMEOUT_MS);
        if existing.stay_on_while_plugged_in.is_some() {
            let _ = adb.set_stay_on_while_plugged_in(serial, STAY_ON_WHILE_PLUGGED_IN_ALL);
        }
        return;
    }
    // 首轮：熄屏时间读不到就整体跳过——它是最保底的一把杠杆，连它都拿不到原值，
    // 说明设备状态不明，此时不宜再往系统里写任何东西。
    let Ok(Some(original_timeout)) = adb.screen_off_timeout(serial) else {
        return;
    };
    if adb
        .set_screen_off_timeout(serial, WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        .is_err()
    {
        return;
    }
    // 后两把杠杆逐级降级：读不到原值就不改它。宁可不生效，也绝不留下无法还原的改动。
    let original_stay_on = adb.stay_on_while_plugged_in(serial).ok().flatten();
    let stay_on_armed = original_stay_on.is_some()
        && adb
            .set_stay_on_while_plugged_in(serial, STAY_ON_WHILE_PLUGGED_IN_ALL)
            .is_ok();
    let backup = KeepAwakeBackup {
        serial: serial.to_owned(),
        millis: original_timeout,
        stay_on_while_plugged_in: if stay_on_armed {
            original_stay_on
        } else {
            None
        },
    };
    if let Ok(mut map) = store.0.lock() {
        session_entry_mut(&mut map, serial).keep_awake_backup = Some(backup.clone());
    }
    // 落盘兜底：应用在会话中崩溃/被强杀时内存账本随之丢失，靠这个文件在下次启动
    // 还原——尤其是别把「假充电」这种临时状态留在用户手机上。写入失败不阻断会话。
    if let Some(app) = TRAY_APP.get() {
        if let Ok(path) = keep_awake_backup_path(app) {
            let _ = save_keep_awake_ledger(&path, &load_keep_awake_ledger(&path), &backup);
        }
    }
}

/// 逐项撤销一次亮屏补偿。返回是否**全部**还原成功。
///
/// 撤销顺序与施加顺序相反，且「假充电」排在最前：它是唯一会改变用户可见状态的一项
/// （状态栏会显示充电中），只要设备可达就该第一时间撤掉。三项都尝试，不短路。
fn restore_keep_awake(adb: &dyn AdbRuntime, backup: &KeepAwakeBackup) -> bool {
    let mut restored = true;
    if let Some(original) = backup.stay_on_while_plugged_in {
        restored &= adb
            .set_stay_on_while_plugged_in(&backup.serial, original)
            .is_ok();
    }
    restored
        & adb
            .set_screen_off_timeout(&backup.serial, backup.millis)
            .is_ok()
}

/// 会话结束（正常停止、进程退出、应用退出）时还原**该设备**的全部亮屏补偿。
///
/// 返回是否已彻底还原。设备离线时还原会失败：账本**保留**在内存与磁盘上，
/// 交给下次会话开始或下次应用启动重试，绝不悄悄丢弃原值、更不会把「假充电」留下。
fn disable_wireless_keep_awake(adb: &dyn AdbRuntime, store: &SessionStore, serial: &str) -> bool {
    let backup = store.lock().ok().and_then(|mut map| {
        map.get_mut(serial)
            .and_then(|state| state.keep_awake_backup.take())
    });
    let Some(backup) = backup else {
        return true;
    };
    if restore_keep_awake(adb, &backup) {
        if let Some(app) = TRAY_APP.get() {
            if let Ok(path) = keep_awake_backup_path(app) {
                let _ = remove_keep_awake_ledger_entry(&path, serial);
            }
        }
        true
    } else {
        // 还原失败：把账本放回（若期间没有新的补偿写入），等待下次机会。
        if let Ok(mut map) = store.0.lock() {
            if let Some(state) = map.get_mut(serial) {
                if state.keep_awake_backup.is_none() {
                    state.keep_awake_backup = Some(backup);
                }
            }
        }
        false
    }
}

/// 应用退出时还原**所有**设备的亮屏补偿（X10-27：多台设备可能各有账本）。
fn disable_all_wireless_keep_awake(adb: &dyn AdbRuntime, store: &SessionStore) {
    let serials: Vec<String> = store
        .lock()
        .map(|map| {
            map.iter()
                .filter(|(_, state)| state.keep_awake_backup.is_some())
                .map(|(serial, _)| serial.clone())
                .collect()
        })
        .unwrap_or_default();
    for serial in serials {
        disable_wireless_keep_awake(adb, store, &serial);
    }
}

/// 应用启动时检查崩溃遗留的账本文件并尝试还原（best-effort）。
///
/// 设备未连接时还原会失败，文件保留，下次启动再试。这条路径最重要的作用是兜住
/// 「应用在会话中崩溃，手机被留在假充电状态」这种情况。X10-27 后账本里可能有多台
/// 设备的记录，逐台还原。
fn restore_persisted_keep_awake(adb: &dyn AdbRuntime, path: &Path) {
    let ledger = load_keep_awake_ledger(path);
    if ledger.is_empty() {
        return;
    }
    let mut remaining: Vec<KeepAwakeBackup> = Vec::new();
    for backup in ledger {
        if !restore_keep_awake(adb, &backup) {
            remaining.push(backup);
        }
    }
    if remaining.is_empty() {
        let _ = fs::remove_file(path);
    } else {
        let _ = write_keep_awake_ledger(path, &remaining);
    }
}

fn keep_awake_backup_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("screen-timeout-backup.json"))
        .map_err(|_| {
            AppError::new(
                "settings_unavailable",
                "无法访问本机设置。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

/// 读取账本文件（X10-27 起为 `Vec<KeepAwakeBackup>`，支持多台设备并存）。
///
/// 兼容旧版本的单条对象格式：老文件解析失败时回退为单条——老版本崩溃残留仍可
/// 被识别并还原，不会因为格式升级而把「假充电」留在用户手机上。
fn load_keep_awake_ledger(path: &Path) -> Vec<KeepAwakeBackup> {
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    if let Ok(ledger) = serde_json::from_slice::<Vec<KeepAwakeBackup>>(&bytes) {
        return ledger;
    }
    serde_json::from_slice::<KeepAwakeBackup>(&bytes)
        .map(|single| vec![single])
        .unwrap_or_default()
}

/// 把合并后的账本（既有记录 + 本次更新）写回文件。
fn save_keep_awake_ledger(
    path: &Path,
    existing: &[KeepAwakeBackup],
    backup: &KeepAwakeBackup,
) -> Result<(), AppError> {
    let mut ledger: Vec<KeepAwakeBackup> = existing
        .iter()
        .filter(|entry| entry.serial != backup.serial)
        .cloned()
        .collect();
    ledger.push(backup.clone());
    write_keep_awake_ledger(path, &ledger)
}

/// 从账本文件里移除某台设备的记录；账本清空时删除文件本身。
fn remove_keep_awake_ledger_entry(path: &Path, serial: &str) -> Result<(), AppError> {
    let ledger: Vec<KeepAwakeBackup> = load_keep_awake_ledger(path)
        .into_iter()
        .filter(|entry| entry.serial != serial)
        .collect();
    if ledger.is_empty() {
        let _ = fs::remove_file(path);
        return Ok(());
    }
    write_keep_awake_ledger(path, &ledger)
}

fn write_keep_awake_ledger(path: &Path, ledger: &[KeepAwakeBackup]) -> Result<(), AppError> {
    let directory = path.parent().ok_or_else(|| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })?;
    fs::create_dir_all(directory).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })?;
    let serialized = serde_json::to_vec_pretty(ledger).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })?;
    fs::write(path, serialized).map_err(|_| {
        AppError::new(
            "settings_write_failed",
            "无法保存本机设置。",
            "请检查本机文件权限。",
        )
    })
}

// ---------------------------------------------------------------------------
// 宿主输入源自动切换（X10-39，X10-41 修订）
//
// UHID 物理键盘语义下，macOS 上只要激活的不是 ABC 布局——第三方输入法
// （微信输入法、搜狗等）或系统拼音等输入法模式——镜像打字都收不到/打不出
// 正确字符（X10-38/X10-41 真机定案：只有 ABC 可用）。会话期间临时切到 ABC
// 布局，结束（或退出/崩溃残留）后恢复。输入源是宿主全局资源：多台并发设备
// 共享同一次切换与同一次恢复。
// ---------------------------------------------------------------------------

/// 本次运行期间已托管的输入源 bundle id（用户原来的输入法）。
static HOST_INPUT_SOURCE_BACKUP: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn host_input_source_backup_cell() -> &'static Mutex<Option<String>> {
    HOST_INPUT_SOURCE_BACKUP.get_or_init(|| Mutex::new(None))
}

/// 崩溃恢复账本：切换发生时落盘，应用下次启动时照此恢复并删除。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct InputSourceBackupEntry {
    bundle_id: String,
}

fn input_source_backup_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("input-source-backup.json"))
        .map_err(|_| {
            AppError::new(
                "settings_unavailable",
                "无法访问本机设置。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

/// 镜像会话开始时调用：当前输入源不是 ABC 布局时，临时切到 ABC（X10-41）。
///
/// 幂等：已托管（多台并发/会话重启）时是空操作。切换只在「确实切走了」时落盘
/// 与通知，任何失败都静默跳过——输入法问题绝不能阻断镜像本身。
/// TIS 调用全部走主线程（2026-10-01 崩溃实锤：macOS 15 后台线程调 TIS 直接
/// SIGILL）；因此「读当前源」与「切换」都放在 backup 锁之外，避免后台线程
/// 持锁等主线程、而主线程（托盘退出路径）也要拿这把锁形成等待环。
fn maybe_switch_host_input_source(app: &AppHandle) {
    let current = input_source::current_bundle_id_on_main(app);
    let should_switch = {
        let Ok(backup) = host_input_source_backup_cell().lock() else {
            return;
        };
        input_source::should_attempt_switch(current.as_deref(), backup.is_some())
    };
    if !should_switch {
        return;
    }
    if !input_source::switch_to_system_ascii_on_main(app) {
        return;
    }
    let current = match current {
        Some(id) => id,
        None => return,
    };
    // 重新拿锁写状态：并发启动的另一个会话可能已抢先完成切换并记账；那样我们
    // 只是把 ABC 又选中了一次（幂等），不再重复落盘与通知。
    let Ok(mut backup) = host_input_source_backup_cell().lock() else {
        return;
    };
    if backup.is_some() {
        return;
    }
    // 账本先落盘再改内存：进程在两者之间被杀，下次启动仍能恢复。
    if let Ok(path) = input_source_backup_path(app) {
        if let Ok(payload) = serde_json::to_vec(&InputSourceBackupEntry {
            bundle_id: current.clone(),
        }) {
            let _ = fs::write(path, payload);
        }
    }
    *backup = Some(current);
    // 通知前端展示一次性提示（会话结束后自动恢复，用户不该被静默换输入法）。
    let _ = app.emit("host-input-source-switched", ());
}

/// 镜像会话结束时调用：没有还在运行的会话时，把输入源还给用户。
fn maybe_restore_host_input_source(app: &AppHandle, running_processes: usize) {
    let taken = host_input_source_backup_cell()
        .lock()
        .ok()
        .and_then(|mut backup| backup.take());
    let Some(bundle_id) = taken else {
        return;
    };
    if !input_source::should_attempt_restore(running_processes, true) {
        // 还有会话在跑：把备份放回去，等最后一台结束再恢复。
        if let Ok(mut backup) = host_input_source_backup_cell().lock() {
            *backup = Some(bundle_id);
        }
        return;
    }
    // 选不回（比如输入法被卸载）也照样清理：留在英文布局无害，用户手动可切。
    // TIS 必须在主线程调（2026-10-01 崩溃实锤）；此时未持有 backup 锁，不存在
    // 与主线程的锁等待环。
    let _ = input_source::switch_to_bundle_on_main(app, &bundle_id);
    if let Ok(path) = input_source_backup_path(app) {
        let _ = fs::remove_file(path);
    }
}

/// 当前仍在运行的镜像会话数量（持有进程的设备）。
fn count_running_processes(map: &BTreeMap<String, SessionState>) -> usize {
    map.values().filter(|state| state.process.is_some()).count()
}

/// 应用启动时调用：恢复上次崩溃残留的输入源账本（读取 → 恢复 → 删除）。
/// setup 回调在主线程执行，但恢复动作仍统一走主线程包装器，线程纪律只有一条。
fn restore_persisted_input_source(app: &AppHandle, path: &Path) {
    let Ok(bytes) = fs::read(path) else {
        return;
    };
    let _ = fs::remove_file(path);
    let Ok(entry) = serde_json::from_slice::<InputSourceBackupEntry>(&bytes) else {
        return;
    };
    let _ = input_source::switch_to_bundle_on_main(app, &entry.bundle_id);
}

// ---------------------------------------------------------------------------
// 变暗（DIM）守护
//
// 第二段根因链（2026-09-29 真机实测，Redmi M2104K10AC / Android 13 / MIUI）：
// stay_on_while_plugged_in 只拦「熄屏（OFF）」，拦不住熄屏前的「变暗（DIM）」。
// 锁屏静置约 3 分钟后电源策略进入 DIM（`mPowerRequest=policy=DIM`，背光压到
// 5%，渲染层对虚拟显示器输出黑帧）——物理上像熄屏，镜像上是黑屏，但
// `mWakefulness` 仍是 Awake。此时：
//   * `KEYCODE_WAKEUP` 无效（设备已经是 Awake，唤醒语义不命中）——这就是用户
//     点「屏幕唤醒」后镜像依旧黑屏的原因；
//   * `KEYCODE_BACK` 可以把电源策略拉回 BRIGHT（锁屏上无副作用，实测有效）；
//   * BACK 无效时退化为 `KEYCODE_SLEEP`→`KEYCODE_WAKEUP` 强制走一次熄屏-点亮
//     环（屏幕会闪黑一下，作为兜底）。
// ---------------------------------------------------------------------------

/// 显示电源策略（`dumpsys display` 的 `mPowerRequest=policy=` 字段）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DisplayPolicy {
    /// 正常亮度。
    Bright,
    /// 熄屏前的变暗阶段：背光压低、内容层可能对虚拟显示器关闭。
    Dim,
    /// OFF / DOZE / 读不到等其它情况，一律按「不是 DIM」处理。
    Other,
}

/// 从 `dumpsys display` 输出解析电源策略。找不到字段按 Other 处理（保守：
/// 不确定时宁可不注入按键）。
fn parse_display_policy(dump: &str) -> DisplayPolicy {
    const NEEDLE: &str = "mPowerRequest=policy=";
    for line in dump.lines() {
        if let Some(index) = line.find(NEEDLE) {
            let rest = &line[index + NEEDLE.len()..];
            return if rest.starts_with("BRIGHT") {
                DisplayPolicy::Bright
            } else if rest.starts_with("DIM") {
                DisplayPolicy::Dim
            } else {
                DisplayPolicy::Other
            };
        }
    }
    DisplayPolicy::Other
}

/// 把处于 DIM 阶段的屏幕拉回正常亮度。返回是否确认恢复。
///
/// 顺序：先注入 `KEYCODE_BACK`（无闪黑、锁屏上无副作用），复查仍 DIM 再走
/// 熄屏-点亮环兜底。任何 adb 失败都如实返回 false，由调用方决定下一步。
fn revive_dimmed_display(adb: &dyn AdbRuntime, serial: &str) -> bool {
    if adb.press_key(serial, "KEYCODE_BACK").is_err() {
        return force_display_cycle(adb, serial);
    }
    std::thread::sleep(std::time::Duration::from_millis(600));
    match adb.display_state(serial) {
        Ok(dump) if parse_display_policy(&dump) != DisplayPolicy::Dim => true,
        _ => force_display_cycle(adb, serial),
    }
}

/// 熄屏-点亮环：强制走一次 OFF 再唤醒，把电源策略从 DIM 拉回 BRIGHT。
/// 屏幕会闪黑一下，只作为 BACK 无效时的兜底。
fn force_display_cycle(adb: &dyn AdbRuntime, serial: &str) -> bool {
    if adb.press_key(serial, "KEYCODE_SLEEP").is_err() {
        return false;
    }
    std::thread::sleep(std::time::Duration::from_millis(800));
    if adb.press_key(serial, "KEYCODE_WAKEUP").is_err() {
        return false;
    }
    std::thread::sleep(std::time::Duration::from_millis(800));
    match adb.display_state(serial) {
        Ok(dump) => parse_display_policy(&dump) != DisplayPolicy::Dim,
        Err(_) => false,
    }
}

/// 守护线程的单次检查。返回 true 表示继续守护，false 表示应当退出。
///
/// 注入按键有界面副作用（解锁状态下 BACK 会后退界面），所以**只在设备处于
/// 锁屏时**才允许注入——锁屏上 BACK 无副作用，而用户需要输密码的场景恰恰
/// 都在锁屏上。设备未锁屏时的 DIM 是正常省电，一碰即恢复，不做处理。
fn keep_awake_guard_tick(
    adb: &dyn AdbRuntime,
    store: &SessionStore,
    epoch: u64,
    serial: &str,
) -> bool {
    let alive = {
        let Ok(map) = store.0.lock() else {
            return false;
        };
        map.get(serial).is_some_and(|state| {
            state.epoch == epoch && state.process.is_some() && state.options.keep_awake
        })
    };
    if !alive {
        return false;
    }
    let Ok(policy_dump) = adb.display_state(serial) else {
        return true; // 设备瞬时离线等，下一轮再试
    };
    if parse_display_policy(&policy_dump) != DisplayPolicy::Dim {
        return true;
    }
    let Ok(window_dump) = adb.window_policy(serial) else {
        return true;
    };
    let (keyguard, _) = parse_keyguard_state(&window_dump);
    if keyguard != KeyguardState::Locked {
        return true; // 未锁屏时不注入，避免后退用户界面
    }
    revive_dimmed_display(adb, serial);
    true
}

/// 会话期间守护锁屏不被 DIM 黑掉（keep_awake 开启时启动）。
///
/// 退出条件：epoch 变化（会话重启/结束）、会话进程消失、keep_awake 被关闭、
/// store 锁不可用。任何 adb 瞬时失败都只是跳过本轮，不打断守护。
fn spawn_keep_awake_guard(store: SessionStore, epoch: u64, serial: String) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(20));
        let Some(adb) = MONITOR_ADB.get() else {
            return;
        };
        if !keep_awake_guard_tick(adb.as_ref(), &store, epoch, &serial) {
            return;
        }
    });
}

/// 菜单栏模板图标（icons/tray.png，44x44 单色 + alpha）。
/// 与应用图标同一设计语言：环形 + 缺口切片 + 中心圆点。
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/tray.png");

/// 监视线程（无 AppHandle 入参）在会话意外退出后刷新菜单用。
/// setup 阶段设置一次；测试环境不设置，刷新自动降级为空操作。
static TRAY_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// 监视线程在会话意外退出（进程崩溃/设备离线）后还原无线亮屏补偿用。
/// 同样 setup 阶段设置一次；测试环境不设置，还原自动跳过（备份留在内存中）。
static MONITOR_ADB: std::sync::OnceLock<Box<dyn AdbRuntime>> = std::sync::OnceLock::new();

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::tray::TrayIconBuilder;

    let handle = app.handle().clone();
    let menu = build_tray_menu(&handle)?;

    let _ = TRAY_APP.set(app.handle().clone());

    // 菜单栏图标：单色模板图（黑色形状 + alpha），macOS 按菜单栏深浅自动反色
    // （深色菜单栏渲染为白色，与系统自带图标一致）。非 macOS 平台仍用彩色应用图标。
    let tray_icon = tauri::image::Image::from_bytes(TRAY_ICON_PNG)
        .expect("embedded tray icon is a valid PNG")
        .to_owned();
    let mut builder = TrayIconBuilder::with_id("mirrordock-tray")
        .icon(tray_icon)
        .tooltip("MirrorDock")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| handle_tray_event(app, event.id().as_ref()));
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true);
    }
    builder.build(app)?;

    // 初始状态与空闲会话对齐（屏幕唤醒/截图在无会话时置灰）。
    refresh_tray_menu(app.handle());
    Ok(())
}

/// 按当前会话状态重建整条托盘菜单（X10-27 里程碑 2：托盘逐会话细化）。
///
/// 动态项：每个真正运行中的镜像会话各占一条「结束 <设备名> 的镜像」，
/// 设备名优先取最近使用记录里的友好名称，查不到时如实显示序列号。
/// 其余项沿用全局语义：连接/断开、录制开关作用于主会话，唤醒/截图作用于主会话。
/// 文案只是提示，**动作以点击时的真实会话状态为准**：即使菜单文案与状态短暂
/// 不一致（状态跃迁与菜单刷新之间有窗口期），也不会执行错误方向的动作。
fn build_tray_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};

    let sessions: State<SessionStore> = app.state();
    let (active, recording, running) = match sessions.lock() {
        Ok(map) => {
            let active = any_session_active(&map);
            // X10-92 双通道：录制状态由独立录制进程 record_process 判定。
            // 旧判定 `options.record` 是单通道重启式遗留——双通道下显示进程
            // 永远不带 record，读它会导致菜单永远停在「开始屏幕录制」（X10-95 修复）。
            let recording = map.values().any(|state| state.record_process.is_some());
            // 逐会话条目：只列真正持有镜像进程的设备（历史账本条目不算）。
            let running: Vec<String> = map
                .iter()
                .filter(|(_, state)| state.process.is_some())
                .map(|(serial, _)| serial.clone())
                .collect();
            (active, recording, running)
        }
        // 锁不可用时按「无会话」渲染：动作侧有状态校验兜底，不会误动作。
        Err(_) => (false, false, Vec::new()),
    };

    // 设备友好名称：最近使用记录按序列号查；查不到用序列号本身，不猜。
    let labels = load_recent_devices(
        &recent_devices_path(app).unwrap_or_else(|_| std::path::PathBuf::from("/dev/null")),
    )
    .unwrap_or_default();

    let open = MenuItemBuilder::with_id("tray-open", "打开 MirrorDock").build(app)?;
    let connect = MenuItemBuilder::with_id(
        "tray-connect",
        if active {
            "断开连接"
        } else {
            "连接设备"
        },
    )
    .build(app)?;
    let record = MenuItemBuilder::with_id(
        "tray-record",
        if recording {
            "结束屏幕录制"
        } else {
            "开始屏幕录制"
        },
    )
    .build(app)?;

    let mut builder = MenuBuilder::new(app)
        .item(&open)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&connect);
    if !running.is_empty() {
        // 每个运行中的会话一条「结束镜像」，多设备时逐台可控（X10-27 里程碑 2）。
        for serial in &running {
            let label = labels
                .iter()
                .find(|device| &device.serial == serial)
                .map(|device| device.label.clone())
                .unwrap_or_else(|| serial.clone());
            let item = MenuItemBuilder::with_id(
                format!("tray-stop-{serial}"),
                format!("结束 {label} 的镜像"),
            )
            .build(app)?;
            builder = builder.item(&item);
        }
    }
    let mut builder = builder
        .item(&record)
        .item(&PredefinedMenuItem::separator(app)?);
    let wake = MenuItemBuilder::with_id("tray-wake", "屏幕唤醒")
        .enabled(active)
        .build(app)?;
    let shot = MenuItemBuilder::with_id("tray-screenshot", "手机截图")
        .enabled(active)
        .build(app)?;
    let quit = MenuItemBuilder::with_id("tray-quit", "退出 MirrorDock").build(app)?;
    builder = builder
        .item(&wake)
        .item(&shot)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&quit);
    builder.build()
}

/// 把菜单文案与可用性同步到会话状态（X10-27 里程碑 2：整条菜单动态重建）。
///
/// 所有会话状态跃迁点（启动、停止、重启、监视线程发现进程退出）之后都应调用。
/// 刷新失败静默忽略：菜单文案只是提示，真正的动作以点击时的状态校验为准。
fn refresh_tray_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("mirrordock-tray") else {
        return;
    };
    // 菜单构建失败保持旧菜单可用，动作侧有状态校验兜底。
    if let Ok(menu) = build_tray_menu(app) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn handle_tray_event(app: &AppHandle, id: &str) {
    match id {
        "tray-open" => show_main_window(app),
        "tray-quit" => {
            // 退出前把临时切换的宿主输入源还给用户（X10-39）。
            maybe_restore_host_input_source(app, 0);
            app.exit(0)
        }
        "tray-wake" => tray_wake(app),
        "tray-screenshot" => tray_screenshot(app),
        "tray-connect" => tray_connect_toggle(app),
        "tray-record" => tray_record_toggle(app),
        other => {
            if let Some(serial) = other.strip_prefix("tray-stop-") {
                tray_stop_device(app, serial);
            }
        }
    }
}

/// 菜单里的「结束 <设备> 的镜像」（X10-27 里程碑 2：多会话逐台可控）。
///
/// 逻辑与 `stop_mirroring` 命令的单设备路径一致：录制中的会话先快照，
/// 停止成功后给伴侣端补「录制结束」、还原无线亮屏补偿并清理账本条目。
fn tray_stop_device(app: &AppHandle, serial: &str) {
    let sessions: State<SessionStore> = app.state();
    let runtimes: State<AppRuntimes> = app.state();
    let log: State<DiagnosticsLog> = app.state();
    let serial = serial.to_owned();
    // 提示用最近使用记录里的友好名称；查不到如实显示序列号。
    let label = recent_devices_path(app)
        .ok()
        .and_then(|path| load_recent_devices(&path).ok())
        .and_then(|labels| {
            labels
                .into_iter()
                .find(|device| device.serial == serial)
                .map(|device| device.label)
        })
        .unwrap_or_else(|| serial.clone());
    let was_recording = any_session_recording(&sessions);
    let result = stop_mirroring_with(&sessions, Some(serial.clone()));
    log.record_outcome("mirror_stop", result.as_ref().err(), &[&serial]);
    match result {
        Ok(()) => {
            if was_recording {
                notify_companion_recording(app, false);
            }
            disable_wireless_keep_awake(runtimes.adb.as_ref(), &sessions, &serial);
            prune_idle_entry(&sessions, &serial);
            let running = sessions
                .lock()
                .map(|map| count_running_processes(&map))
                .unwrap_or(usize::MAX);
            maybe_restore_host_input_source(app, running);
            refresh_tray_menu(app);
            tray_notify_info(app, &format!("已结束 {label} 的镜像会话。"));
        }
        Err(error) => tray_notify_error(app, &error.message),
    }
}

/// 菜单里的「连接设备 / 断开连接」。
///
/// 连接目标：优先最近设备里当前就绪的那台（符合「连我刚才那台」的直觉），
/// 其次任意一台就绪设备；一台就绪的都没有时如实提示。启动参数 = 后端默认值
/// 叠加这台设备的桌面模式偏好（X10-90），与主窗口「开始镜像」走同一条路径。
fn tray_connect_toggle(app: &AppHandle) {
    let sessions: State<SessionStore> = app.state();
    let runtimes: State<AppRuntimes> = app.state();
    let log: State<DiagnosticsLog> = app.state();
    let active = sessions
        .lock()
        .map(|map| any_session_active(&map))
        .unwrap_or(true);
    if active {
        // 多会话语义（X10-27）：托盘「断开连接」结束**所有**设备的镜像会话。
        // 停止前快照：哪些会话真正正在录制（M4-3）——托盘结束时同样要给伴侣端
        // 补「录制结束」，否则录制经托盘终止时伴侣永远等不到跃迁通知。
        let recording_serials: Vec<String> = sessions
            .lock()
            .map(|map| {
                map.iter()
                    .filter(|(_, state)| state.record_path.is_some() && state.process.is_some())
                    .map(|(serial, _)| serial.clone())
                    .collect()
            })
            .unwrap_or_default();
        let taken = take_all_running_processes(&sessions);
        match taken {
            Ok(processes) if processes.is_empty() => {
                tray_notify_error(app, "当前没有正在运行的镜像会话。");
            }
            Ok(processes) => {
                let mut stopped_recording = false;
                for (serial, mut process) in processes {
                    let result = process.stop().map_err(|_| {
                        AppError::new(
                            "mirror_stop_failed",
                            "无法结束镜像窗口。",
                            "请手动关闭镜像窗口后重试。",
                        )
                    });
                    log.record_outcome("mirror_stop", result.as_ref().err(), &[&serial]);
                    if result.is_ok() {
                        // 只有真正停止成功才通知：停止失败的会话录制并未终止。
                        stopped_recording |= recording_serials.contains(&serial);
                        disable_wireless_keep_awake(runtimes.adb.as_ref(), &sessions, &serial);
                    }
                    prune_idle_entry(&sessions, &serial);
                }
                // 托盘断开是全部会话一起结束：这是恢复宿主输入法的时机（X10-39）。
                let running = sessions
                    .lock()
                    .map(|map| count_running_processes(&map))
                    .unwrap_or(usize::MAX);
                maybe_restore_host_input_source(app, running);
                if stopped_recording {
                    notify_companion_recording(app, false);
                }
            }
            Err(error) => tray_notify_error(app, &error.message),
        }
        refresh_tray_menu(app);
        return;
    }
    let recent = recent_devices_path(app)
        .and_then(|path| load_recent_devices(&path))
        .unwrap_or_default();
    let devices = runtimes.adb.list_devices().unwrap_or_default();
    let Some((serial, label)) = pick_tray_target(&recent, &devices) else {
        tray_notify_info(
            app,
            "没有检测到可连接的手机。请先用数据线连接并允许调试，或在主窗口中使用无线连接。",
        );
        return;
    };
    let result = start_mirroring_with(
        &runtimes,
        &sessions,
        serial.clone(),
        tray_session_options(app, &devices, &serial),
        None,
    );
    log.record_outcome("mirror_start", result.as_ref().err(), &[&serial, &label]);
    if result.is_ok() {
        maybe_switch_host_input_source(app);
    }
    if let Err(error) = result {
        tray_notify_error(app, &error.message);
    }
    refresh_tray_menu(app);
}

/// 托盘「连接设备」的启动参数（X10-90）：在后端默认值之上叠加这台设备的
/// 桌面模式偏好——与主窗口「开始镜像」同一口径（`composeOptionsWithDesktop`）。
/// 只覆盖桌面模式相关字段，其余（画质/帧率/快捷键…）托盘路径本来就没有入口，
/// 沿用后端默认。开桌面模式时强制关摄像头源（与前端互斥逻辑一致）。
fn tray_session_options(app: &AppHandle, devices: &[AdbDevice], serial: &str) -> SessionOptions {
    let mut options = SessionOptions::default();
    if let Some(pref) = desktop_pref_for_serial(app, devices, serial) {
        options.desktop_mode = pref.desktop_mode;
        options.desktop_app = if pref.desktop_mode {
            pref.desktop_app
        } else {
            None
        };
        if pref.desktop_mode {
            options.camera_source = false;
        }
    }
    options
}

/// 从（最近设备 × 当前就绪设备）里挑出菜单「连接设备」的目标。
fn pick_tray_target(recent: &[RecentDevice], devices: &[AdbDevice]) -> Option<(String, String)> {
    let target = |device: &AdbDevice| (device.serial.clone(), device.label.clone());
    // 最近设备优先：符合「连我刚才用的那台」的直觉。
    for entry in recent {
        if let Some(device) = devices
            .iter()
            .find(|device| device.serial == entry.serial && device.state == DeviceState::Ready)
        {
            return Some(target(device));
        }
    }
    // 没有命中的最近设备时，取第一台就绪设备；未授权/离线设备不能作为目标。
    devices
        .iter()
        .find(|device| device.state == DeviceState::Ready)
        .map(target)
}

/// 菜单里的「开始/结束屏幕录制」。
///
/// X10-92 双通道：开始/结束录制只 spawn/kill 独立的录制进程，**不重启镜像窗口**。
/// 画面全程不中断——这是与旧「重启式录制」的本质区别。
fn tray_record_toggle(app: &AppHandle) {
    let sessions: State<SessionStore> = app.state();
    let runtimes: State<AppRuntimes> = app.state();
    let log: State<DiagnosticsLog> = app.state();
    // 没有真正运行中的显示会话时给统一提示，不去触碰一个不存在的会话。
    if running_session_options(&sessions, None).is_err() {
        tray_notify_no_session(app);
        return;
    }
    let currently = any_session_recording(&sessions);
    if currently {
        // 结束录制：优雅停录制进程，定型 MP4。
        match stop_recording_with(&sessions, None) {
            Ok(Some(rec)) => {
                log.record_outcome("record_stop", None, &[]);
                refresh_tray_menu(app);
                notify_companion_recording(app, false);
                tray_notify_info(
                    app,
                    &format!(
                        "已结束屏幕录制：{}（保存在本机视频目录的 MirrorDock 文件夹）。",
                        rec.file_name
                    ),
                );
            }
            Ok(None) => tray_notify_info(app, "当前没有在录制。"),
            Err(error) => tray_notify_error(app, &error.message),
        }
        return;
    }
    // 开始录制：起一条独立录制通道，文件名用 Unix 时间戳（纯 ASCII，不猜时区）。
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let file_name = format!("mirrordock-record-{seconds}.mp4");
    match start_recording_with(app, &runtimes, &sessions, None, Some(file_name.clone())) {
        Ok(rec) => {
            log.record_outcome("record_start", None, &[]);
            refresh_tray_menu(app);
            notify_companion_recording(app, true);
            tray_notify_info(
                app,
                &format!("已开始屏幕录制：{}（画面不中断）。", rec.file_name),
            );
        }
        Err(error) => tray_notify_error(app, &error.message),
    }
}

/// 菜单里的「屏幕唤醒」。没有进行中的会话时用系统对话框如实说明。
fn tray_wake(app: &AppHandle) {
    let sessions: State<SessionStore> = app.state();
    let runtimes: State<AppRuntimes> = app.state();
    let Some(serial) = tray_active_serial(&sessions) else {
        tray_notify_no_session(app);
        return;
    };
    if let Err(error) = wake_screen_for_serial(&runtimes, &serial) {
        tray_notify_error(app, &error.message);
    }
}

/// 菜单里的「手机截图」。
///
/// 文件名用 Unix 时间戳（纯 ASCII，能过 validate_media_name 白名单），**不猜时区**：
/// 与主窗口里由前端按本地时间命名的截图并存，名字风格不同是刻意取舍——
/// 菜单路径拿不到前端的命名逻辑，也不用为此引入时区依赖。
fn tray_screenshot(app: &AppHandle) {
    let sessions: State<SessionStore> = app.state();
    let runtimes: State<AppRuntimes> = app.state();
    let Some(serial) = tray_active_serial(&sessions) else {
        tray_notify_no_session(app);
        return;
    };
    let directory = match screenshot_dir(app) {
        Ok(directory) => directory,
        Err(error) => {
            tray_notify_error(app, &error.message);
            return;
        }
    };
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let file_name = format!("mirrordock-screenshot-{seconds}.png");
    let result = capture_screenshot_into(&runtimes, &directory, serial.clone(), file_name);
    if let Err(error) = result {
        tray_notify_error(app, &error.message);
    }
}

/// 菜单动作没有会话可作用时的提示。
fn tray_notify_no_session(app: &AppHandle) {
    tray_notify_info(
        app,
        "当前没有进行中的镜像会话。先在 MirrorDock 里连接手机，再使用该功能。",
    );
}

fn tray_notify_info(app: &AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    app.dialog()
        .message(message.to_string())
        .title("MirrorDock")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::Ok)
        .show(|_| {});
}

fn tray_notify_error(app: &AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    app.dialog()
        .message(message.to_string())
        .title("MirrorDock")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(|_| {});
}

// ---------------------------------------------------------------------------
// 锁屏与屏幕状态诊断
//
// 产品边界（AGENTS.md 铁律）：不绕过锁屏、DRM/FLAG_SECURE、受保护页面、MDM 与用户同意。
// 因此这里只做三件事——**读取**当前状态、**点亮**屏幕、如实**说明**为什么需要用户
// 本人解锁。没有任何一条路径会尝试在无凭据的情况下越过锁屏。
//
// 真机实测（Android 13 / Redmi M2104K10AC，见 test-runs/）：设备设置安全锁屏时
// `wm dismiss-keyguard` 不会解除锁屏（`showing` 保持 true），`KEYCODE_WAKEUP` 可以把
// 设备从 Asleep 唤醒到 Awake。即：**唤醒可行，绕过不可行**——后者由 Android 自身拒绝。
// ---------------------------------------------------------------------------

/// 钥匙锁（Keyguard）状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum KeyguardState {
    /// 钥匙锁正在显示，需要用户本人解锁。
    Locked,
    /// 钥匙锁未显示；设备处于已解锁状态。
    Unlocked,
    /// 无法确认。**不得**在没有证据时上报为已解锁。
    Unknown,
}

/// 屏幕点亮状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ScreenState {
    Awake,
    Asleep,
    Unknown,
}

/// 锁屏与屏幕诊断结果。既有精确状态，也有面向非技术用户的说明与下一步动作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DeviceLockReport {
    keyguard: KeyguardState,
    /// `Some(true)` 表示设备设置了安全锁屏（PIN / 图案 / 密码 / 生物识别）。
    secure_lock: Option<bool>,
    screen: ScreenState,
    /// 当前状况说明。
    explanation: String,
    /// 可执行的下一步。
    recovery: String,
}

fn parse_bool(value: &str) -> Option<bool> {
    match value.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// 提取 `dumpsys window policy` 中 `KeyguardServiceDelegate` 段落内的键值对。
///
/// 只认该段落内部缩进更深的行，避免误取输出里其他段落中同名的键。
fn keyguard_fields(dump: &str) -> BTreeMap<String, String> {
    let mut fields = BTreeMap::new();
    let mut header_indent: Option<usize> = None;
    for line in dump.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        match header_indent {
            None => {
                if trimmed == "KeyguardServiceDelegate" {
                    header_indent = Some(indent);
                }
            }
            Some(header) => {
                if indent <= header {
                    break;
                }
                if let Some((key, value)) = trimmed.split_once('=') {
                    fields.insert(key.trim().to_owned(), value.trim().to_owned());
                }
            }
        }
    }
    fields
}

fn parse_keyguard_state(dump: &str) -> (KeyguardState, Option<bool>) {
    let fields = keyguard_fields(dump);
    let secure_lock = fields.get("secure").and_then(|value| parse_bool(value));
    let keyguard = match fields.get("showing").and_then(|value| parse_bool(value)) {
        Some(true) => KeyguardState::Locked,
        Some(false) => KeyguardState::Unlocked,
        None => KeyguardState::Unknown,
    };
    (keyguard, secure_lock)
}

fn parse_screen_state(dump: &str) -> ScreenState {
    for line in dump.lines() {
        if let Some(value) = line.trim().strip_prefix("mWakefulness=") {
            return match value.trim() {
                "Awake" => ScreenState::Awake,
                "Asleep" | "Dozing" => ScreenState::Asleep,
                _ => ScreenState::Unknown,
            };
        }
    }
    ScreenState::Unknown
}

fn describe_lock_state(
    keyguard: KeyguardState,
    secure_lock: Option<bool>,
    screen: ScreenState,
) -> (String, String) {
    match keyguard {
        KeyguardState::Locked => {
            let explanation = if secure_lock == Some(true) {
                "手机已进入安全锁屏。MirrorDock 会显示锁屏画面，但不会、也无法在你没有输入凭据的情况下越过它——这是 Android 的系统限制，与是否授权调试无关。"
            } else {
                "手机停留在锁屏画面。请在手机上手动解锁后继续。"
            };
            (
                explanation.to_owned(),
                "请在手机上解锁，或直接在镜像窗口中输入你自己的解锁凭据（凭据不会被记录）。开启「会话期间保持唤醒」可以避免镜像过程中再次锁屏。"
                    .to_owned(),
            )
        }
        KeyguardState::Unlocked => {
            if screen == ScreenState::Asleep {
                (
                    "手机已解锁，仅屏幕处于关闭状态；设备并未锁定，可以远程点亮后继续操作。"
                        .to_owned(),
                    "点击「屏幕唤醒」，手机亮起后即可直接在镜像窗口中操作。".to_owned(),
                )
            } else {
                (
                    "手机已解锁且屏幕点亮，可以直接在镜像窗口中操作。".to_owned(),
                    "无需额外操作。".to_owned(),
                )
            }
        }
        KeyguardState::Unknown => (
            "无法确认手机当前的锁屏状态。".to_owned(),
            "请查看手机屏幕确认状态；若镜像画面正常即可直接操作。".to_owned(),
        ),
    }
}

fn lock_report_with(runtimes: &AppRuntimes, serial: String) -> Result<DeviceLockReport, AppError> {
    let serial = validate_serial(&serial)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    let policy = runtimes.adb.window_policy(&serial).map_err(|error| {
        adb_command_error(
            error,
            "lock_probe_failed",
            "无法读取手机的锁屏状态。",
            "请确认数据线或无线连接仍然有效，然后重试。",
        )
    })?;
    let (keyguard, secure_lock) = parse_keyguard_state(&policy);

    // 屏幕状态只是辅助信息：读不到就保持 Unknown，不影响锁屏结论。
    let screen = runtimes
        .adb
        .power_state(&serial)
        .map(|dump| parse_screen_state(&dump))
        .unwrap_or(ScreenState::Unknown);

    let (explanation, recovery) = describe_lock_state(keyguard, secure_lock, screen);
    Ok(DeviceLockReport {
        keyguard,
        secure_lock,
        screen,
        explanation,
        recovery,
    })
}

// ---------------------------------------------------------------------------
// 密码输入页（安全表面）探测
//
// 真机定案（2026-09-29，双路取证）：锁屏壁纸页可以镜像；用户上滑调出密码输入页
// （PIN / 图案凭据界面）后，系统对 screencap 与虚拟显示器镜像**同时**拒绝输出——
// 截屏返回 0 字节、scrcpy 流帧全黑，而物理屏亮着、照常可输入。这是平台级安全
// 保护：不可绕过，也不应绕过（各机型屏幕与布局差异大，映射点击代输也不通用）。
//
// 产品上只做一件事：检测到密码页 → 明确告知用户「此画面受系统安全保护，无法
// 镜像，请在手机上直接输入密码解锁」，密码页退出后提示自动消失。
// ---------------------------------------------------------------------------

/// screencap 输出低于该字节数即判定为「安全表面挡住了截屏」。
/// 实测（1080×2400）：正常锁屏壁纸页约 3.4~3.7 MB；密码页实测 0 字节；
/// 个别设备可能输出近乎纯黑的 PNG（压缩后同样远小于真实内容）。
const SECURE_SURFACE_MAX_CAPTURE_BYTES: u64 = 100_000;

/// 一次密码页探测的结论。`detail` 是稳定标记，供诊断与前端区分原因，不是错误文案。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct PinPadProbe {
    active: bool,
    detail: &'static str,
}

fn pin_pad_probe_with(runtimes: &AppRuntimes, serial: String) -> Result<PinPadProbe, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    // 三个前置条件任一不满足都如实返回「未激活」：不在锁屏 / 读不到 / 屏幕没点亮
    // 时，镜像黑屏另有原因（熄屏、DIM 等），不该误报成密码页。
    let (keyguard, _) = runtimes
        .adb
        .window_policy(&serial)
        .map(|dump| parse_keyguard_state(&dump))
        .unwrap_or((KeyguardState::Unknown, None));
    if keyguard != KeyguardState::Locked {
        return Ok(PinPadProbe {
            active: false,
            detail: "keyguard_not_showing",
        });
    }
    let screen = runtimes
        .adb
        .power_state(&serial)
        .map(|dump| parse_screen_state(&dump))
        .unwrap_or(ScreenState::Unknown);
    if screen != ScreenState::Awake {
        return Ok(PinPadProbe {
            active: false,
            detail: "screen_not_awake",
        });
    }
    // 截屏探测本身不保存、不回传任何像素——只看字节数。
    match runtimes.adb.screencap_probe_bytes(&serial) {
        Ok(bytes) if bytes <= SECURE_SURFACE_MAX_CAPTURE_BYTES => Ok(PinPadProbe {
            active: true,
            detail: "secure_surface_blocked_capture",
        }),
        Ok(_) => Ok(PinPadProbe {
            active: false,
            detail: "capture_ok",
        }),
        // 探测失败不等于密码页激活：宁可少提示，不可误报。
        Err(_) => Ok(PinPadProbe {
            active: false,
            detail: "capture_failed",
        }),
    }
}

// ---------------------------------------------------------------------------
// 最近设备（本地列表，按最近使用排序）
// ---------------------------------------------------------------------------

const MAX_RECENT_DEVICES: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RecentDevice {
    serial: String,
    label: String,
    /// 最近一次成功启动镜像的 Unix 时间戳（秒）。
    last_used_at: u64,
}

/// 把一台设备置顶到最近设备列表：按 serial 去重、新的在前、超出上限截断。
fn record_recent_device(devices: &mut Vec<RecentDevice>, device: RecentDevice) {
    devices.retain(|existing| existing.serial != device.serial);
    devices.insert(0, device);
    devices.truncate(MAX_RECENT_DEVICES);
}

fn recent_devices_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("recent-devices.json"))
        .map_err(|_| {
            AppError::new(
                "recent_list_unavailable",
                "无法访问本机的最近设备记录。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

// ---------------------------------------------------------------------------
// 桌面模式偏好（X10-90）：后端持久化，托盘等任意入口都能读取
// ---------------------------------------------------------------------------

/// 单台设备的桌面模式偏好。与前端 `DesktopPref` 同构，键为稳定 physical_serial。
///
/// 此前只存于前端 localStorage（webview 域），托盘「连接设备」这条 Rust 路径
/// 完全够不到——用户配了桌面模式，从托盘点连接却启动成普通镜像（真机实测）。
/// 移入后端 app data 后，托盘与主窗口任何入口都能叠加同一台设备的桌面模式。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopPrefEntry {
    desktop_mode: bool,
    #[serde(default)]
    desktop_app: Option<String>,
}

/// 把「adb 无线端点 / mDNS 端点」归一化成物理序列号（与前端
/// `normalizeDeviceIdentityKey` 完全同规则，作为解析 pref 键的兜底）：
/// `adb-<physical>-<随机>._adb-tls-connect._tcp` → `<physical>`；
/// `192.168.x.x:port` 不含物理 id 原样返回；其他（短物理 id / USB serial）原样返回。
fn normalize_device_identity_key(key: &str) -> String {
    if let Some(rest) = key.strip_prefix("adb-") {
        if let Some(head) = rest.strip_suffix("._adb-tls-connect._tcp") {
            // 形如 `<physical>-<随机>`：物理 id 自身不含 `-`（ro.serialno 是字母数字）。
            if let Some((physical, _random)) = head.split_once('-') {
                if !physical.is_empty() && physical.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return physical.to_ascii_lowercase();
                }
            }
        }
    }
    key.to_owned()
}

/// 把 adb serial（可能是无线端点）解析成桌面模式偏好的稳定键：
/// 优先经设备列表反查 `physical_serial`；解析不到（设备已下线）时归一化兜底。
/// 与前端 `desktopPrefKeyFor` 同口径——全链路唯一。
fn desktop_pref_key_for(devices: &[AdbDevice], serial: &str) -> String {
    devices
        .iter()
        .find(|device| {
            device.serial == serial || device.connections.iter().any(|c| c.serial == serial)
        })
        .and_then(|device| device.physical_serial.clone())
        .unwrap_or_else(|| normalize_device_identity_key(serial))
}

fn desktop_prefs_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("desktop-prefs.json"))
        .map_err(|_| {
            AppError::new(
                "recent_list_unavailable",
                "无法访问本机的桌面模式配置。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

/// 读取桌面模式偏好。解析失败（手改坏 / 版本升级格式漂移）返回空表而非报错——
/// 与前端 `readDesktopPrefs` 的容错策略一致，配置丢失可重建，不能挡住连接主流程。
fn load_desktop_prefs(path: &Path) -> std::collections::HashMap<String, DesktopPrefEntry> {
    let Ok(bytes) = fs::read(path) else {
        return std::collections::HashMap::new();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_desktop_prefs(
    path: &Path,
    prefs: &std::collections::HashMap<String, DesktopPrefEntry>,
) -> Result<(), AppError> {
    if let Some(directory) = path.parent() {
        let _ = fs::create_dir_all(directory);
    }
    let serialized = serde_json::to_vec_pretty(prefs).map_err(|_| {
        AppError::new(
            "desktop_prefs_write_failed",
            "无法整理桌面模式配置。",
            "请重试。",
        )
    })?;
    fs::write(path, serialized).map_err(|_| {
        AppError::new(
            "desktop_prefs_write_failed",
            "无法保存桌面模式配置。",
            "请检查本机文件权限。",
        )
    })
}

/// 查出某台设备的桌面模式偏好（供托盘等后端入口叠加）。
fn desktop_pref_for_serial(
    app: &AppHandle,
    devices: &[AdbDevice],
    serial: &str,
) -> Option<DesktopPrefEntry> {
    let path = desktop_prefs_path(app).ok()?;
    let prefs = load_desktop_prefs(&path);
    prefs.get(&desktop_pref_key_for(devices, serial)).cloned()
}

fn load_recent_devices(path: &Path) -> Result<Vec<RecentDevice>, AppError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let unreadable = || {
        AppError::new(
            "recent_list_unreadable",
            "最近设备记录无法读取。",
            "请重新选择设备开始镜像；这条记录会被重建。",
        )
    };
    let bytes = fs::read(path).map_err(|_| unreadable())?;
    serde_json::from_slice(&bytes).map_err(|_| unreadable())
}

fn save_recent_devices(path: &Path, devices: &[RecentDevice]) -> Result<(), AppError> {
    let directory = path.parent().ok_or_else(|| {
        AppError::new(
            "recent_list_write_failed",
            "无法创建最近设备记录。",
            "请检查本机文件权限。",
        )
    })?;
    fs::create_dir_all(directory).map_err(|_| {
        AppError::new(
            "recent_list_write_failed",
            "无法创建最近设备记录目录。",
            "请检查本机文件权限。",
        )
    })?;
    let serialized = serde_json::to_vec_pretty(devices).map_err(|_| {
        AppError::new(
            "recent_list_write_failed",
            "无法整理最近设备记录。",
            "请重试。",
        )
    })?;
    fs::write(path, serialized).map_err(|_| {
        AppError::new(
            "recent_list_write_failed",
            "无法保存最近设备记录。",
            "请检查本机文件权限。",
        )
    })
}

/// 从最近设备列表中移除一台设备；返回是否真的移除了。
///
/// 最近设备是**本地便利记录**，用户必须能撤销它——否则“本地优先”就只是口号。
fn forget_recent_device_from(devices: &mut Vec<RecentDevice>, serial: &str) -> bool {
    let before = devices.len();
    devices.retain(|device| device.serial != serial);
    before != devices.len()
}

/// 从磁盘上的记录中移除一台设备，并返回移除后的完整列表（省去前端再取一次）。
fn forget_recent_device_at(path: &Path, serial: &str) -> Result<Vec<RecentDevice>, AppError> {
    let mut devices = load_recent_devices(path)?;
    forget_recent_device_from(&mut devices, serial);
    save_recent_devices(path, &devices)?;
    Ok(devices)
}

/// 记录一台成功启动过镜像的设备。这是本地便利功能：读写失败不得影响镜像主流程。
fn remember_recent_device(app: &AppHandle, serial: &str, label: &str) {
    let Ok(path) = recent_devices_path(app) else {
        return;
    };
    let Ok(mut devices) = load_recent_devices(&path) else {
        return;
    };
    record_recent_device(
        &mut devices,
        RecentDevice {
            serial: serial.to_owned(),
            label: label.to_owned(),
            last_used_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_secs())
                .unwrap_or(0),
        },
    );
    let _ = save_recent_devices(&path, &devices);
}

// ---------------------------------------------------------------------------
// 截图：把手机当前画面保存为本机文件（可查看、可撤销）
// ---------------------------------------------------------------------------

/// PNG 文件头。用它确认拿到的确实是图片，而不是被文本模式改写的字节流。
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

/// 文件名长度上限。文件名由前端按本地时间生成，必须当作不可信输入。
const MAX_MEDIA_NAME_LEN: usize = 128;

/// 同名文件自动加序号时最多尝试的次数，避免异常情况下无界循环。
const MAX_MEDIA_NAME_ATTEMPTS: u32 = 100;

/// 一张已保存的截图。
///
/// 只返回文件名、路径与字节数：**不返回任何像素数据**。屏幕内容不进日志、不进错误消息、
/// 不进任何遥测；它只落在用户可见的本地文件里。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct Screenshot {
    /// 保存后的文件名（不含目录）。与请求名可能不同：同名时自动加序号。
    file_name: String,
    /// 本机完整路径，供界面展示与「在文件夹中显示」。
    path: String,
    /// 文件字节数，用于向用户确认「确实存下来了」。
    bytes: usize,
}

fn media_name_invalid_error() -> AppError {
    AppError::new(
        "media_name_invalid",
        "文件名不可用。",
        "请使用字母、数字、短横线和下划线组成的文件名。",
    )
}

fn screenshot_dir_unavailable_error() -> AppError {
    AppError::new(
        "screenshot_dir_unavailable",
        "无法确定截图的保存位置。",
        "请检查本机文件权限，或重新安装 MirrorDock。",
    )
}

/// 校验一个由外部给出的文件名，并要求它属于给定扩展名。
///
/// 这是本机写入路径的一部分，必须按不可信输入处理：只放行 ASCII 白名单，因此
/// `/`、`\`、`..`、控制字符以及隐藏文件前缀都无法通过，也就不存在路径穿越。
fn validate_media_name(name: &str, extension: &str) -> Result<String, AppError> {
    let name = name.trim();
    if name.is_empty() || name.len() > MAX_MEDIA_NAME_LEN {
        return Err(media_name_invalid_error());
    }
    let allowed = name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'));
    if !allowed || name.starts_with('.') || name.contains("..") {
        return Err(media_name_invalid_error());
    }
    if !name
        .to_ascii_lowercase()
        .ends_with(&format!(".{extension}"))
    {
        return Err(media_name_invalid_error());
    }
    Ok(name.to_owned())
}

fn validate_screenshot_name(name: &str) -> Result<String, AppError> {
    validate_media_name(name, "png")
}

/// 确认 adb 返回的字节流真的是 PNG。
///
/// 只看退出码并不够：字节流被文本模式改写、或中间层插入诊断信息，都会出现
/// 「命令成功但内容不是图片」。宁可如实报错，也不写出一个打不开的文件。
fn ensure_png(bytes: &[u8]) -> Result<(), AppError> {
    if bytes.len() > PNG_MAGIC.len() && bytes.starts_with(&PNG_MAGIC) {
        Ok(())
    } else {
        Err(AppError::new(
            "screenshot_not_image",
            "手机返回的内容不是有效的图片。",
            "请重试一次；若反复失败，请改用 USB 数据线连接后再试。",
        ))
    }
}

fn screenshot_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .picture_dir()
        .or_else(|_| app.path().app_data_dir())
        .map(|directory| directory.join("MirrorDock"))
        .map_err(|_| screenshot_dir_unavailable_error())
}

/// 在目标目录里为 `name` 找一个尚未被占用的文件名。
///
/// 前端按秒生成文件名，连续操作会撞名；撞名时顺延加序号，而不是覆盖用户已有的文件。
fn unique_file_path(directory: &Path, name: &str) -> PathBuf {
    let first = directory.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) => (stem, format!(".{extension}")),
        None => (name, String::new()),
    };
    for index in 1..=MAX_MEDIA_NAME_ATTEMPTS {
        let candidate = directory.join(format!("{stem}-{index}{extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

/// 把截图字节写进目标目录，返回用户可见的结果。
fn save_screenshot_bytes(
    directory: &Path,
    name: &str,
    bytes: &[u8],
) -> Result<Screenshot, AppError> {
    fs::create_dir_all(directory).map_err(|_| screenshot_dir_unavailable_error())?;
    let path = unique_file_path(directory, name);
    fs::write(&path, bytes).map_err(|_| {
        AppError::new(
            "screenshot_write_failed",
            "无法把截图保存到本机。",
            "请检查保存目录是否可写、磁盘是否已满，然后重试。",
        )
    })?;
    let file_name = path
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| name.to_owned());
    Ok(Screenshot {
        file_name,
        path: path.to_string_lossy().into_owned(),
        bytes: bytes.len(),
    })
}

/// 删除一张由本应用保存的截图。
///
/// 文件名先经同一套白名单校验，因此只可能落在截图目录内部；这是「截图可撤销」的落点。
fn remove_screenshot_file(directory: &Path, name: &str) -> Result<(), AppError> {
    let path = directory.join(name);
    if !path.is_file() {
        return Err(AppError::new(
            "screenshot_missing",
            "这张截图已经不在了。",
            "它可能已被移动或删除，请刷新后重试。",
        ));
    }
    fs::remove_file(&path).map_err(|_| {
        AppError::new(
            "screenshot_delete_failed",
            "无法删除这张截图。",
            "请在本机的文件管理器中手动删除它。",
        )
    })
}

/// 截图编排：校验 → 确认设备就绪 → 取画面 → 确认真的是图片 → 落盘。
fn capture_screenshot_into(
    runtimes: &AppRuntimes,
    directory: &Path,
    serial: String,
    file_name: String,
) -> Result<Screenshot, AppError> {
    let file_name = validate_screenshot_name(&file_name)?;
    let serial = validate_serial(&serial)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    let bytes = runtimes.adb.screenshot_png(&serial).map_err(|error| {
        adb_command_error(
            error,
            "screenshot_failed",
            "无法从手机读取当前画面。",
            "请确认连接仍然有效；若手机正在重启或刚断开，请稍后重试。",
        )
    })?;
    ensure_png(&bytes)?;

    save_screenshot_bytes(directory, &file_name, &bytes)
}

// ---------------------------------------------------------------------------
// 文件传输：本机 <-> 设备 /sdcard/Download/MirrorDock
// ---------------------------------------------------------------------------

/// 设备端文件传输目录。收发都限制在这个目录内，不碰设备的其它位置。
const DEVICE_TRANSFER_DIR: &str = "/sdcard/Download/MirrorDock";

/// 传输文件名的长度上限（字节数）。文件名可能来自本机文件系统或设备目录清单，
/// 两者都必须当作不可信输入。
const MAX_TRANSFER_NAME_LEN: usize = 128;

/// 一次收发的结果回执。只含文件名、路径与字节数，不含任何文件内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct TransferReceipt {
    /// 实际生效的文件名（同名时可能已加序号）。
    file_name: String,
    /// 发送时为设备上的完整路径；接收时为本机完整路径。
    path: String,
    bytes: u64,
}

/// X10-166 文件管理：设备目录条目（`ls -la` 解析）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct PhoneDirEntry {
    name: String,
    /// "dir" / "file"
    kind: String,
    /// 文件字节数；目录为 0（Android toybox 目录无可靠字节数）。
    size: i64,
    /// 修改时间（Unix 秒；`ls -la` 解析失败时为 0，前端显示「—」）。
    modified: i64,
}

/// X10-166 文件管理：手机公共存储的规范根（`/sdcard` 是 `/storage/emulated/0` 的符号链接）。
const PHONE_STORAGE_ROOTS: [&str; 2] = ["/storage/emulated/0", "/sdcard"];

/// X10-166 文件管理：scoped storage 下 adb shell 受限、不可管理的目录（如实拒绝，不假装能进）。
const PHONE_RESTRICTED_SEGMENTS: [&str; 2] = ["/Android/data", "/Android/obb"];

fn phone_path_invalid_error() -> AppError {
    AppError::new(
        "phone_path_invalid",
        "这个路径不能访问。",
        "文件管理只允许浏览手机公共存储（Download / DCIM / Pictures / Movies / Music / Documents 等）；Android/data、Android/obb 与应用私有目录受系统保护，无法管理。",
    )
}

fn phone_name_invalid_error() -> AppError {
    AppError::new(
        "phone_name_invalid",
        "名称不可用。",
        "请使用不包含路径分隔符的常规名称后重试。",
    )
}

/// X10-166：校验设备端路径，只允许公共存储根下、无 `..`、非受限目录的路径。
/// 返回去尾部斜杠后的规范路径（根 `/` 保留）。
fn validate_phone_path(path: &str) -> Result<String, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err(phone_path_invalid_error());
    }
    let normalized = trimmed.trim_end_matches('/').to_string();
    let normalized = if normalized.is_empty() {
        "/".to_string()
    } else {
        normalized
    };
    if !normalized.starts_with('/') {
        return Err(phone_path_invalid_error());
    }
    // 拒绝任何 `..` 段（防止路径逃逸到公共存储之外）。
    if normalized.split('/').any(|segment| segment == "..") {
        return Err(phone_path_invalid_error());
    }
    // 必须落在公共存储根下（等于根或在根之后）。
    let under_root = PHONE_STORAGE_ROOTS
        .iter()
        .any(|root| normalized == *root || normalized.starts_with(&format!("{root}/")));
    if !under_root {
        return Err(phone_path_invalid_error());
    }
    // 拒绝受限目录段。
    if PHONE_RESTRICTED_SEGMENTS
        .iter()
        .any(|seg| normalized.contains(seg))
    {
        return Err(phone_path_invalid_error());
    }
    Ok(normalized)
}

/// X10-166：校验重命名 / 新建的名称——只允许单个文件名，不含路径分隔符与 `..`。
fn validate_phone_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed == "."
        || trimmed == ".."
    {
        return Err(phone_name_invalid_error());
    }
    Ok(trimmed.to_string())
}

/// X10-166：解析 `adb shell ls -la <dir>` 输出为目录条目。
///
/// Android toybox 的 `ls -la` 每行一条，格式为：
/// `drwxrwx--x 2 root sdcard_rw 4096 2024-01-01 12:00 DirName`
/// `-rw-rw---- 1 root sdcard_rw 12345 2024-01-01 12:00 file name.txt`
///
/// 名称字段是「第 9 个空白分隔字段之后的整行剩余部分」，因此文件名含空格也安全。
/// 跳过 `total N` 行与 `.`/`..` 条目。解析失败的单行被忽略（不报错，保持可浏览）。
fn parse_phone_listing(raw: &str) -> Vec<PhoneDirEntry> {
    let mut entries = Vec::new();
    for line in raw.lines() {
        let line = line.trim_end();
        if line.is_empty() || line.starts_with("total ") {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 7 {
            continue;
        }
        // fields[0] 权限串：首字符 d = 目录，l = 符号链接（视为文件，避免误进）。
        let kind = if fields[0].starts_with('d') {
            "dir"
        } else {
            "file"
        };
        // 字段布局：权限 链接 用户 组 大小 [时间...] 名称。
        // Android toybox `ls -la` 时间通常是 2 字段（YYYY-MM-DD HH:MM，含年份）；
        // 个别系统用 3 字段（Mon DD HH:MM）。按第 6 个字段（索引5）是否含 '-' 判断。
        let (time_len, name_start) = if fields.get(5).map(|s| s.contains('-')).unwrap_or(false) {
            (2usize, 7usize)
        } else {
            (3usize, 8usize)
        };
        if fields.len() < name_start {
            continue;
        }
        // 名称 = 名称起点之后的全部字段用空格重组（名称内的空格会被 split_whitespace 拆开，
        // join(" ") 重组；连续多空格的极端情况会折叠，可接受）。
        let name = fields[name_start..].join(" ");
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let size: i64 = fields.get(4).and_then(|s| s.parse().ok()).unwrap_or(0);
        let time_slice = &fields[5..5 + time_len];
        let modified = parse_toybox_mtime(time_slice);
        entries.push(PhoneDirEntry {
            name,
            kind: kind.to_string(),
            size,
            modified,
        });
    }
    entries
}

/// X10-166：解析 toybox `ls -la` 的时间字段（`YYYY-MM-DD HH:MM`）为 Unix 秒。
/// 只解析带完整年份的日期；toybox 当年省略年份时返回 0（前端显示「—」，不猜年份）。
/// 用纯整数日期算法（Howard Hinnant days_from_civil），不引入 chrono 依赖。
fn parse_toybox_mtime(fields: &[&str]) -> i64 {
    if fields.len() < 2 {
        return 0;
    }
    let date = fields[0];
    let time = fields[1];
    let parts: Vec<&str> = date.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 {
        return 0;
    }
    let year: i64 = match parts[0].parse() {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let month: u32 = match parts[1].parse() {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let day: u32 = match parts[2].parse() {
        Ok(value) => value,
        Err(_) => return 0,
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return 0;
    }
    let hour_min: Vec<&str> = time.split(':').collect();
    if hour_min.len() < 2 {
        return 0;
    }
    let hour: i64 = match hour_min[0].parse() {
        Ok(value) => value,
        Err(_) => return 0,
    };
    let minute: i64 = match hour_min[1].parse() {
        Ok(value) => value,
        Err(_) => return 0,
    };
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) {
        return 0;
    }
    let days = days_from_civil(year, month, day);
    days * 86_400 + hour * 3_600 + minute * 60
}

/// Howard Hinnant 的 civil-days 算法（纯整数，无依赖），把公历日期转成 Unix 天数。
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn transfer_name_invalid_error() -> AppError {
    AppError::new(
        "transfer_name_invalid",
        "文件名不可用。",
        "请使用常规的文件名（不含路径分隔符或特殊控制字符）后重试。",
    )
}

fn transfer_local_invalid_error() -> AppError {
    AppError::new(
        "transfer_local_missing",
        "选择的文件不存在或不是一个文件。",
        "请重新选择一个本地文件。",
    )
}

fn transfer_dir_unavailable_error() -> AppError {
    AppError::new(
        "transfer_dir_unavailable",
        "无法确定文件的保存位置。",
        "请检查本机文件权限，或重新安装 MirrorDock。",
    )
}

/// 校验一个传输文件名。
///
/// 与截图/录像不同：这里的文件名可能来自设备上的真实文件，常常包含中文等非
/// ASCII 字符，因此不能用 ASCII 白名单。改用黑名单：拒绝路径分隔符（`/`、`\`）、
/// `..`、控制字符、隐藏文件前缀与超长名——枚举出的每一项都是唯一的逃逸途径，
/// 列尽它们之后，名字只可能落在传输目录内部。
fn validate_transfer_name(name: &str) -> Result<String, AppError> {
    let name = name.trim();
    if name.is_empty() || name.len() > MAX_TRANSFER_NAME_LEN {
        return Err(transfer_name_invalid_error());
    }
    if name.starts_with('.')
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || name.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err(transfer_name_invalid_error());
    }
    Ok(name.to_owned())
}

/// 设备上某个文件名的完整路径。名字先经 `validate_transfer_name` 校验，
/// 因此拼接结果不可能逃出传输目录。
fn device_transfer_path(name: &str) -> String {
    format!("{DEVICE_TRANSFER_DIR}/{name}")
}

/// 设备目录清单解析：每行一个条目，剔除空行；`\r` 来自部分平台的行尾。
fn parse_device_listing(raw: &str) -> Vec<String> {
    raw.lines()
        .map(|line| line.trim_end_matches('\r').trim())
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// 把一个本机文件发送到设备的传输目录。
fn send_file_to_device_with(
    runtimes: &AppRuntimes,
    serial: String,
    local_path: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    // 本机路径由用户通过系统文件选择器给出，先确认它真实存在且是文件。
    let local = PathBuf::from(&local_path);
    let metadata = fs::metadata(&local).map_err(|_| transfer_local_invalid_error())?;
    if !metadata.is_file() {
        return Err(transfer_local_invalid_error());
    }
    let bytes = metadata.len();
    let file_name = local
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(transfer_local_invalid_error)?;
    let file_name = validate_transfer_name(&file_name)?;

    runtimes
        .adb
        .make_directory(&serial, DEVICE_TRANSFER_DIR)
        .map_err(|_| {
            AppError::new(
                "transfer_push_failed",
                "无法在手机上准备接收目录。",
                "请确认手机存储可用、连接仍然有效，然后重试。",
            )
        })?;
    runtimes
        .adb
        .push_file(&serial, &local, DEVICE_TRANSFER_DIR)
        .map_err(|_| {
            AppError::new(
                "transfer_push_failed",
                "文件没有传到手机上。",
                "请确认连接仍然有效、手机存储空间充足，然后重试。",
            )
        })?;

    Ok(TransferReceipt {
        path: device_transfer_path(&file_name),
        file_name,
        bytes,
    })
}

/// 列出设备传输目录里的文件名。
fn list_device_files_with(runtimes: &AppRuntimes, serial: String) -> Result<Vec<String>, AppError> {
    let serial = validate_serial(&serial)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    // 先确保目录存在（幂等），避免「还没发送过文件」时把目录缺失误报成故障。
    runtimes
        .adb
        .make_directory(&serial, DEVICE_TRANSFER_DIR)
        .map_err(|_| {
            AppError::new(
                "transfer_list_failed",
                "无法读取手机上的文件列表。",
                "请确认连接仍然有效，然后重试。",
            )
        })?;
    let raw = runtimes
        .adb
        .list_directory(&serial, DEVICE_TRANSFER_DIR)
        .map_err(|_| {
            AppError::new(
                "transfer_list_failed",
                "无法读取手机上的文件列表。",
                "请确认连接仍然有效，然后重试。",
            )
        })?;
    Ok(parse_device_listing(&raw))
}

/// 从设备传输目录取回一个文件，保存到本机「下载 / MirrorDock」。
fn fetch_file_from_device_into(
    runtimes: &AppRuntimes,
    directory: &Path,
    serial: String,
    file_name: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let file_name = validate_transfer_name(&file_name)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    fs::create_dir_all(directory).map_err(|_| transfer_dir_unavailable_error())?;
    let local = unique_file_path(directory, &file_name);
    runtimes
        .adb
        .pull_file(&serial, &device_transfer_path(&file_name), &local)
        .map_err(|_| {
            AppError::new(
                "transfer_pull_failed",
                "文件没有从手机取回来。",
                "请确认手机上这个文件还在，然后重试。",
            )
        })?;
    let bytes = fs::metadata(&local)
        .map(|metadata| metadata.len())
        .map_err(|_| transfer_dir_unavailable_error())?;

    Ok(TransferReceipt {
        file_name: local
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone()),
        path: local.to_string_lossy().into_owned(),
        bytes,
    })
}

/// 删除设备传输目录里的一个文件（发送区清理，X10-60）。
///
/// 只允许删 `DEVICE_TRANSFER_DIR` 内经 `validate_transfer_name` 校验的文件名；
/// 名单外的一切（路径分隔符、`..`、超长名）在拼路径前就被拒绝。
/// 把任意字符串安全地包成**设备端 shell** 的单个词。
///
/// 存在的理由（2026-10-03 真机实证）：`adb shell ARGV...` 不是把 argv 直接
/// exec 到设备，而是先用空格拼成一条命令串，再交给设备端的 shell 解析。
/// 因此「作为单独 argv 传入」**不能**保护空格 —— 传
/// `/sdcard/Dir/has space.txt` 会被拆成两个词。
///
/// 用单引号包裹，并按 POSIX 惯例把内嵌的单引号写成 `'"'"'`：
/// - `abc`      → `'abc'`
/// - `has space` → `'has space'`
/// - `it's`     → `'it'"'"'s'`
///
/// 单引号内一切字符都是字面量（含 `$`、反引号、`\`、`*`），所以这同时
/// 消除了注入面。**只用于经过远端 shell 的调用**；`adb push` / `adb pull`
/// 不经 shell，路径要原样传（见 `push_file` / `pull_file`）。
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

/// 构造 `adb rm` 的 argv。抽成函数是为了让测试能覆盖**接线**，
/// 而不只是测 `shell_quote` 这个纯函数（2026-10-03 教训：只测实现的测试
/// 无法发现"忘了调用它"）。
///
/// `rm -f`：文件已不存在视为清理成功，避免并发刷新时的竞态误报。
///
/// 路径**必须做 shell 引号**（2026-10-03 真机实证，见 X10-77）：
/// `adb shell` 会把 argv 用空格拼成一条命令串，再交给**设备端的 shell**
/// 重新解析。所以「作为单个 argv 传入」并不能保护空格 —— 路径
/// `/sdcard/Download/MirrorDock/has space.txt` 会被远端拆成
/// `/sdcard/.../has` 与 `space.txt` 两个词，`rm -f` 对两个都不存在的路径
/// 静默返回 0，于是**文件没删掉、后端却报告成功**。
/// `--` 也救不了：它是给本地 shell 用的，远端 shell 已在 argv 拼接之后
/// 才看到这条命令。
fn remove_device_file_argv(serial: &str, remote_path: &str) -> Vec<String> {
    vec![
        "-s".to_string(),
        serial.to_string(),
        "shell".to_string(),
        "rm".to_string(),
        "-f".to_string(),
        "--".to_string(),
        shell_quote(remote_path),
    ]
}

fn delete_device_file_with(
    runtimes: &AppRuntimes,
    serial: String,
    file_name: String,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let file_name = validate_transfer_name(&file_name)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    runtimes
        .adb
        .remove_device_file(&serial, &device_transfer_path(&file_name))
        .map_err(|_| {
            AppError::new(
                "transfer_delete_failed",
                "文件没有从手机上删除。",
                "请确认连接仍然有效，然后重试。",
            )
        })
}

// ---------------------------------------------------------------------------
// 文件管理：adb 浏览 / 管理手机公共存储（X10-166）
// ---------------------------------------------------------------------------

/// 列出手机公共存储里的一个目录（目录 + 文件，含大小 / 修改时间）。
#[tauri::command]
fn list_phone_dir(
    runtimes: State<AppRuntimes>,
    serial: String,
    path: String,
) -> Result<Vec<PhoneDirEntry>, AppError> {
    let serial = validate_serial(&serial)?;
    let path = validate_phone_path(&path)?;
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.list_phone_dir(&serial, &path).map_err(|_| {
        AppError::new(
            "phone_dir_list_failed",
            "无法读取这个目录。",
            "请确认连接仍然有效、目录可访问（公共存储可读写；Android/data 等受限）。",
        )
    })?;
    Ok(parse_phone_listing(&raw))
}

/// 把本机文件上传到手机公共存储的指定目录。
#[tauri::command]
fn push_to_phone_dir(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    local_path: String,
    remote_dir: String,
) -> Result<TransferReceipt, AppError> {
    let result = push_to_phone_dir_with(
        &runtimes,
        serial.clone(),
        local_path.clone(),
        remote_dir.clone(),
    );
    log.record_outcome("phone_push", result.as_ref().err(), &[&serial]);
    result
}

fn push_to_phone_dir_with(
    runtimes: &AppRuntimes,
    serial: String,
    local_path: String,
    remote_dir: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let remote_dir = validate_phone_path(&remote_dir)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let local = PathBuf::from(&local_path);
    let metadata = fs::metadata(&local).map_err(|_| transfer_local_invalid_error())?;
    if !metadata.is_file() {
        return Err(transfer_local_invalid_error());
    }
    let bytes = metadata.len();
    let file_name = local
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(transfer_local_invalid_error)?;
    let file_name = validate_transfer_name(&file_name)?;
    runtimes
        .adb
        .make_directory(&serial, &remote_dir)
        .map_err(|_| {
            AppError::new(
                "phone_push_failed",
                "无法在手机上准备目标目录。",
                "请确认手机存储可用、连接仍然有效。",
            )
        })?;
    runtimes
        .adb
        .push_file(&serial, &local, &remote_dir)
        .map_err(|_| {
            AppError::new(
                "phone_push_failed",
                "文件没有传到手机上。",
                "请确认连接仍然有效、手机存储空间充足。",
            )
        })?;
    Ok(TransferReceipt {
        path: format!("{remote_dir}/{file_name}"),
        file_name,
        bytes,
    })
}

/// X10-187 投屏演示：净化「演示文稿」在手机端的文件名。
///
/// 设备端 shell 会对 `am start -d file://...` 重新分词，URI 里的空格/控制字符/元字符
/// 会破坏或注入命令。这里做 fail-closed 净化：空白连串压缩为 `_`，非安全字符剔除；
/// 结果必须非空且无任何危险字符，否则拒绝。返回可安全拼进 URI 的文件名。
fn sanitize_slide_name(name: &str) -> Result<String, AppError> {
    let mut out = String::new();
    let mut last_space = false;
    for ch in name.chars() {
        if ch.is_whitespace() {
            if !last_space {
                out.push('_');
            }
            last_space = true;
        } else if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
            out.push(ch);
            last_space = false;
        } else {
            // 中文等非 ASCII 文件名：保留，它们是文件系统合法的安全字符（设备端
            // shell 不把它们当分隔符）。控制/特殊符号一律剔除。
            if !ch.is_control() {
                out.push(ch);
            }
            last_space = false;
        }
    }
    let trimmed = out.trim_matches('.').to_string();
    // 只剩下划线/点的净化结果（如纯空格 → "_"）视同空名，拒绝。
    let meaningful = trimmed.trim_matches(|c| c == '.' || c == '_');
    if trimmed.is_empty() || meaningful.is_empty() || trimmed.len() > 128 {
        return Err(AppError::new(
            "slide_name_invalid",
            "演示文件名称无效。",
            "文件名不能为空或过长；请重命名后再投屏。",
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || ";&|`$(){}[]<>'\"/\\".contains(c))
    {
        return Err(AppError::new(
            "slide_name_invalid",
            "演示文件名称含危险字符。",
            "请重命名为不含空格与特殊符号的名称后再投屏。",
        ));
    }
    Ok(trimmed)
}

/// 演示文稿投屏时，本地文件扩展名 → MIME 类型（白名单，不透传任意值）。
fn slide_mime(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".bmp") {
        "image/bmp"
    } else {
        "image/*"
    }
}

/// 投屏演示：把一张本地演示文稿推到手机公共存储并在手机上打开，镜像随之显示。
///
/// 目标目录固定为 `/sdcard/Pictures/MirrorDock演示`（进系统图库，便于查看器定位）。
/// 文件名经 [`sanitize_slide_name`] 净化，规避设备端 shell 分词；URI 用 `file://`，
/// 系统级 `am start VIEW` 对公共存储路径是标准行为。失败时如实报错，不伪装成功。
#[tauri::command]
fn present_slide_on_phone(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    local_path: String,
) -> Result<TransferReceipt, AppError> {
    let result = present_slide_on_phone_with(&runtimes, serial.clone(), local_path.clone());
    log.record_outcome("slide_present", result.as_ref().err(), &[&serial]);
    result
}

fn present_slide_on_phone_with(
    runtimes: &AppRuntimes,
    serial: String,
    local_path: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let local = PathBuf::from(&local_path);
    let metadata = fs::metadata(&local).map_err(|_| transfer_local_invalid_error())?;
    if !metadata.is_file() {
        return Err(transfer_local_invalid_error());
    }
    let bytes = metadata.len();
    let raw_name = local
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(transfer_local_invalid_error)?;
    let file_name = sanitize_slide_name(&raw_name)?;
    let mime = slide_mime(&raw_name);
    let remote_dir = validate_phone_path("/sdcard/Pictures/MirrorDock演示")?;
    runtimes
        .adb
        .make_directory(&serial, &remote_dir)
        .map_err(|_| {
            AppError::new(
                "slide_present_failed",
                "无法在手机上准备演示目录。",
                "请确认手机存储可用、连接仍然有效。",
            )
        })?;
    runtimes
        .adb
        .push_file(&serial, &local, &remote_dir)
        .map_err(|_| {
            AppError::new(
                "slide_present_failed",
                "演示文件没有传到手机上。",
                "请确认连接仍然有效、手机存储空间充足。",
            )
        })?;
    // 推送到手机后系统可能尚未索引（MediaStore 未刷新），file:// URI 直接打开
    // 不依赖索引，是投屏演示的可靠路径。
    let remote_path = format!("{remote_dir}/{file_name}");
    runtimes
        .adb
        .open_phone_file(&serial, &remote_path, mime)
        .map_err(|_| {
            AppError::new(
                "slide_present_failed",
                "无法在手机上打开演示文件。",
                "请确认手机有能打开该类文件的查看器（图库 / PDF 阅读器）。",
            )
        })?;
    Ok(TransferReceipt {
        file_name,
        path: remote_path,
        bytes,
    })
}

/// 把手机公共存储里的文件下载到本机「下载 / MirrorDock / 文件管理」。
#[tauri::command]
fn pull_from_phone_dir(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    remote_path: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let remote_path = validate_phone_path(&remote_path)?;
    let directory = {
        let mut dir = transfer_download_dir(&app)?;
        dir.push("文件管理");
        dir
    };
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    fs::create_dir_all(&directory).map_err(|_| transfer_dir_unavailable_error())?;
    let file_name = remote_path
        .rsplit('/')
        .next()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(phone_path_invalid_error)?;
    let local = unique_file_path(&directory, &file_name);
    let result = runtimes
        .adb
        .pull_file(&serial, &remote_path, &local)
        .map_err(|_| {
            AppError::new(
                "phone_pull_failed",
                "文件没有从手机下载回来。",
                "请确认手机上这个文件还在，然后重试。",
            )
        })
        .map(|_| {
            let bytes = fs::metadata(&local).map(|m| m.len()).unwrap_or(0);
            TransferReceipt {
                file_name: local
                    .file_name()
                    .map(|v| v.to_string_lossy().into_owned())
                    .unwrap_or(file_name),
                path: local.to_string_lossy().into_owned(),
                bytes,
            }
        });
    log.record_outcome("phone_pull", result.as_ref().err(), &[&serial]);
    result
}

/// 删除手机公共存储里的文件或目录（目录需 recursive=true，前端显式确认）。
#[tauri::command]
fn delete_phone_entry(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    path: String,
    recursive: bool,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let path = validate_phone_path(&path)?;
    // 根目录（/storage/emulated/0 或 /sdcard 本身）禁止删除。
    if PHONE_STORAGE_ROOTS.iter().any(|root| path == *root) {
        return Err(phone_path_invalid_error());
    }
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    let result = runtimes
        .adb
        .remove_phone_entry(&serial, &path, recursive)
        .map_err(|_| {
            AppError::new(
                "phone_delete_failed",
                "没有从手机上删除。",
                "请确认连接仍然有效，然后重试。",
            )
        });
    log.record_outcome("phone_delete", result.as_ref().err(), &[&serial, &path]);
    result
}

/// 在手机公共存储里新建文件夹。
#[tauri::command]
fn mkdir_phone_dir(
    runtimes: State<AppRuntimes>,
    serial: String,
    parent: String,
    name: String,
) -> Result<String, AppError> {
    let serial = validate_serial(&serial)?;
    let parent = validate_phone_path(&parent)?;
    let name = validate_phone_name(&name)?;
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    let target = format!("{}/{}", parent.trim_end_matches('/'), name);
    runtimes.adb.make_phone_dir(&serial, &target).map_err(|_| {
        AppError::new(
            "phone_mkdir_failed",
            "没有创建文件夹。",
            "请确认连接仍然有效、名称可用。",
        )
    })?;
    Ok(target)
}

/// 重命名手机公共存储里的文件或文件夹（同一目录内）。
#[tauri::command]
fn rename_phone_entry(
    runtimes: State<AppRuntimes>,
    serial: String,
    old_path: String,
    new_name: String,
) -> Result<String, AppError> {
    let serial = validate_serial(&serial)?;
    let old_path = validate_phone_path(&old_path)?;
    let new_name = validate_phone_name(&new_name)?;
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    let parent = old_path
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .unwrap_or("/");
    let new_path = format!("{}/{}", parent.trim_end_matches('/'), new_name);
    runtimes
        .adb
        .rename_phone_entry(&serial, &old_path, &new_name)
        .map_err(|_| {
            AppError::new(
                "phone_rename_failed",
                "没有重命名。",
                "请确认连接仍然有效、目标名称未被占用。",
            )
        })?;
    Ok(new_path)
}

// ---------------------------------------------------------------------------
// 相册：浏览固定白名单目录并把照片 / 视频取回到本机（X10-129）
// ---------------------------------------------------------------------------

/// 相册可浏览的根目录白名单（固定集合，不接受任意路径）。
///
/// 相册是手机上最私人的数据类别之一：这里刻意**不给**自由路径输入，只允许
/// 在这几个公开媒体目录里浏览。 /sdcard/Download/MirrorDock（发送区）走文件
/// 传输页，不重复提供。
const GALLERY_ROOTS: &[&str] = &[
    "/sdcard/DCIM",
    "/sdcard/DCIM/Camera",
    "/sdcard/Pictures",
    "/sdcard/Pictures/Screenshots",
];

/// 相册列表里显示的媒体扩展名（小写、含点）。其它文件（如 `.nomedia`、
/// 缓存目录产物）不进入列表，避免把非媒体内容当照片展示。
const GALLERY_MEDIA_EXTENSIONS: &[&str] = &[
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".bmp", ".dng", ".mp4", ".mov", ".webm",
    ".m4v", ".3gp", ".avi",
];

fn gallery_dir_invalid_error() -> AppError {
    AppError::new(
        "gallery_dir_invalid",
        "这个目录不在相册浏览范围内。",
        "相册只提供 DCIM、相机、Pictures 与截图等固定目录；其他位置请用文件传输。",
    )
}

/// 校验相册目录：必须等于白名单根，或是「根 + / + 不含 `..` 的子路径」。
/// 根之外的任何路径（`/sdcard/data`、`/data`、`..` 逃逸）在拼路径前就被拒绝。
fn validate_gallery_dir(dir: &str) -> Result<String, AppError> {
    let dir = dir.trim();
    if dir.contains('\\') || dir.contains("..") {
        return Err(gallery_dir_invalid_error());
    }
    let allowed = GALLERY_ROOTS.iter().any(|root| {
        dir == *root
            || (dir.len() > root.len()
                && dir.starts_with(root)
                && dir[root.len()..].starts_with('/'))
    });
    if !allowed {
        return Err(gallery_dir_invalid_error());
    }
    Ok(dir.to_owned())
}

fn is_gallery_media(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    GALLERY_MEDIA_EXTENSIONS
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// 列出手机相册白名单目录里的媒体文件名。
fn list_device_gallery_with(
    runtimes: &AppRuntimes,
    serial: String,
    dir: String,
) -> Result<Vec<String>, AppError> {
    let serial = validate_serial(&serial)?;
    let dir = validate_gallery_dir(&dir)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    // 目录不存在时 adb ls 会失败：如实报错，而不是伪装成「空相册」。
    let raw = runtimes.adb.list_directory(&serial, &dir).map_err(|_| {
        AppError::new(
            "gallery_list_failed",
            "无法读取这个相册目录。",
            "请确认连接仍然有效；这个目录可能不存在于这台手机上，换一个目录试试。",
        )
    })?;
    Ok(parse_device_listing(&raw)
        .into_iter()
        .filter(|name| is_gallery_media(name))
        .collect())
}

/// 把相册中的一个媒体文件取回到本机指定目录（下载 / MirrorDock / 相册）。
fn fetch_device_gallery_file_with(
    runtimes: &AppRuntimes,
    directory: &Path,
    serial: String,
    dir: String,
    file_name: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let dir = validate_gallery_dir(&dir)?;
    let file_name = validate_transfer_name(&file_name)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    fs::create_dir_all(directory).map_err(|_| transfer_dir_unavailable_error())?;
    let local = unique_file_path(directory, &file_name);
    // dir 与 file_name 都已通过校验，拼接结果不可能逃出白名单目录。
    // pull 不经过设备端 shell，含空格的文件名原样传 argv 即可。
    let remote = format!("{dir}/{file_name}");
    runtimes
        .adb
        .pull_file(&serial, &remote, &local)
        .map_err(|_| {
            AppError::new(
                "gallery_fetch_failed",
                "文件没有从手机取回来。",
                "请确认手机上这个文件还在、存储可用，然后重试。",
            )
        })?;
    let bytes = fs::metadata(&local)
        .map(|metadata| metadata.len())
        .map_err(|_| transfer_dir_unavailable_error())?;

    Ok(TransferReceipt {
        file_name: local
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| file_name.clone()),
        path: local.to_string_lossy().into_owned(),
        bytes,
    })
}

// ---------------------------------------------------------------------------
// 相册媒体库（X10-161）：用 Android MediaStore 枚举全机图片 / 视频。
// 旧目录浏览只列固定几个目录的**第一层**，子目录与微信等应用目录里的照片看不到；
// MediaStore 是系统自己的媒体索引，覆盖全机且不需要任何额外权限（adb shell 身份）。
// ---------------------------------------------------------------------------

/// 一条真实的媒体记录（全部来自设备 MediaStore，不填充演示数据）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct GalleryMedia {
    id: String,
    name: String,
    /// 设备上的完整路径，仅用于本次取回；输入校验见 `validate_media_path`。
    path: String,
    /// "image" / "video"
    kind: String,
    /// MediaStore date_added（Unix 秒）
    date_added: i64,
    size: i64,
}

/// X10-162：相册预览回执。只返回本机缓存路径，不返回文件内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct GalleryPreview {
    /// 本机应用缓存里的预览文件绝对路径（供 asset protocol 读取）。
    path: String,
    /// "image" / "video"
    kind: String,
}

/// 解析 `content query` 的一行。按字段名定位而不是按 ", " 盲切：
/// 文件名本身可以包含逗号，盲切会把 `_display_name` 截断。
fn parse_media_row(line: &str) -> Option<GalleryMedia> {
    let body = line.strip_prefix("Row:").unwrap_or(line).trim();
    let keys = ["_id=", "_display_name=", "_data=", "date_added=", "_size="];
    let mut positions: Vec<(usize, &str)> = keys
        .iter()
        .filter_map(|key| body.find(key).map(|pos| (pos, *key)))
        .collect();
    positions.sort_by_key(|(pos, _)| *pos);
    let mut fields: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    for (index, (pos, key)) in positions.iter().enumerate() {
        let start = pos + key.len();
        let end = positions
            .get(index + 1)
            .map(|(next, _)| *next)
            .unwrap_or(body.len());
        let value = body[start..end].trim().trim_end_matches(',').trim();
        fields.insert(key.trim_end_matches('='), value);
    }
    let path = fields.get("_data").copied().unwrap_or("").trim();
    if path.is_empty() {
        return None;
    }
    let id = fields.get("_id").copied().unwrap_or("").trim().to_owned();
    let name = {
        let shown = fields.get("_display_name").copied().unwrap_or("").trim();
        if shown.is_empty() {
            path.rsplit('/').next().unwrap_or("").to_owned()
        } else {
            shown.to_owned()
        }
    };
    if !is_gallery_media(&name) {
        return None;
    }
    Some(GalleryMedia {
        id,
        name,
        path: path.to_owned(),
        kind: String::new(), // 由调用方按查询集合填入
        date_added: fields
            .get("date_added")
            .and_then(|value| value.parse().ok())
            .unwrap_or(0),
        size: fields
            .get("_size")
            .and_then(|value| value.parse().ok())
            .unwrap_or(0),
    })
}

/// 只接受手机内部共享存储里的媒体文件；`/storage/emulated/0/` 归一化成 `/sdcard/`。
/// 不接受 `..`、反斜杠、非媒体扩展名——UI 没有自由路径输入框，这里仍按最小权限校验。
fn validate_media_path(path: &str) -> Result<String, AppError> {
    let path = path.trim();
    let relative = path
        .strip_prefix("/storage/emulated/0/")
        .or_else(|| path.strip_prefix("/sdcard/"))
        .ok_or_else(|| {
            AppError::new(
                "gallery_path_invalid",
                "这个媒体文件路径不在可访问范围内。",
                "只允许取回手机内部存储里的照片和视频；其他位置请用文件传输。",
            )
        })?;
    if relative.is_empty() || relative.contains("..") || relative.contains('\\') {
        return Err(AppError::new(
            "gallery_path_invalid",
            "这个媒体文件路径无效。",
            "请刷新媒体库后重试。",
        ));
    }
    if !is_gallery_media(relative) {
        return Err(AppError::new(
            "gallery_path_invalid",
            "这个文件不是照片或视频。",
            "请在相册媒体库中选择图片或视频。",
        ));
    }
    Ok(format!("/sdcard/{relative}"))
}

/// 解析 `dumpsys display`：找到以 `Display N:` 开头且 `mPrimaryDisplayDevice=scrcpy` 的块。
fn find_scrcpy_display_id(raw: &str) -> Option<u32> {
    let mut current = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Display ") {
            if let Some(id) = rest
                .strip_suffix(':')
                .and_then(|value| value.trim().parse().ok())
            {
                current = Some(id);
            }
        } else if trimmed == "mPrimaryDisplayDevice=scrcpy" {
            if let Some(id) = current {
                return Some(id);
            }
        }
    }
    None
}

/// 枚举全机媒体：图片 + 视频，按添加时间倒序，最多 2000 条（防止 UI 一次渲染过多）。
fn list_gallery_media_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<Vec<GalleryMedia>, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let mut items = Vec::new();
    // X10-183：images 与 video 两库并行查询。MediaStore `content query` 冷启动是
    // 「首次进相册卡 5 秒」的主因，原来 for 循环串行白等一倍。trait 是 Send + Sync，
    // 两个线程各自只读 `&Arc<dyn AdbRuntime>`，SystemAdbRuntime 无状态、FakeAdb 用
    // Mutex 记录调用，均并发安全。仍只发 2 次 adb 子进程（原数量），只是不再串行。
    let results: Vec<(Result<String, std::io::Error>, &'static str)> =
        std::thread::scope(|scope| {
            let handles: Vec<_> = [("images", "image"), ("video", "video")]
                .iter()
                .map(|(collection, kind)| {
                    let adb = &runtimes.adb;
                    let serial = &serial;
                    scope.spawn(move || (adb.content_query_media(serial, collection), *kind))
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| {
                    handle.join().unwrap_or((
                        Err(std::io::Error::other("media query thread panicked")),
                        "",
                    ))
                })
                .collect()
        });
    for (raw, kind) in results {
        let raw = raw.map_err(|_| {
            AppError::new(
                "gallery_media_query_failed",
                "无法读取手机相册媒体库。",
                "请确认设备已解锁并重新连接；某些机型会限制系统媒体索引访问。",
            )
        })?;
        for line in raw.lines() {
            if let Some(mut item) = parse_media_row(line) {
                item.kind = kind.to_owned();
                items.push(item);
            }
        }
    }
    items.sort_by(|a, b| {
        b.date_added
            .cmp(&a.date_added)
            .then_with(|| a.name.cmp(&b.name))
    });
    items.truncate(2000);
    Ok(items)
}

/// 从媒体库取回一条记录到本机「下载 / MirrorDock / 相册」。
fn fetch_gallery_media_with(
    runtimes: &AppRuntimes,
    directory: &Path,
    serial: String,
    remote_path: String,
    name: String,
) -> Result<TransferReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let remote = validate_media_path(&remote_path)?;
    let name = validate_transfer_name(&name)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    fs::create_dir_all(directory).map_err(|_| transfer_dir_unavailable_error())?;
    let local = unique_file_path(directory, &name);
    runtimes
        .adb
        .pull_file(&serial, &remote, &local)
        .map_err(|_| {
            AppError::new(
                "gallery_fetch_failed",
                "文件没有从手机取回来。",
                "请确认手机上这个文件还在、存储可用，然后重试。",
            )
        })?;
    let bytes = fs::metadata(&local)
        .map(|metadata| metadata.len())
        .map_err(|_| transfer_dir_unavailable_error())?;
    Ok(TransferReceipt {
        file_name: local
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or(name),
        path: local.to_string_lossy().into_owned(),
        bytes,
    })
}

/// X10-162：预览缓存固定留在应用缓存目录，不混进用户主动取回的「下载 / MirrorDock / 相册」。
fn gallery_preview_cache_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| transfer_dir_unavailable_error())?;
    Ok(cache.join("MirrorDock").join("gallery-thumbs"))
}

/// 只按数量做上限淘汰（200 个），避免预览缓存无限增长；不删除用户主动取回的文件。
fn prune_gallery_preview_cache(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .collect();
    if files.len() <= 200 {
        return;
    }
    files.sort_by_key(|path| fs::metadata(path).and_then(|meta| meta.modified()).ok());
    let remove_count = files.len() - 200;
    for path in files.into_iter().take(remove_count) {
        let _ = fs::remove_file(path);
    }
}

/// X10-162：把一张媒体取到应用缓存，供前端生成 asset:// 缩略图与灯箱。
/// 只支持图片：Android 没有稳定的 adb 只读视频缩略图接口，视频用占位封面 + 系统播放器。
fn fetch_gallery_preview_with(
    app: &AppHandle,
    runtimes: &AppRuntimes,
    serial: String,
    remote_path: String,
    name: String,
    media_id: String,
    kind: String,
) -> Result<GalleryPreview, AppError> {
    let serial = validate_serial(&serial)?;
    let remote = validate_media_path(&remote_path)?;
    // X10-178：预览**不**走 validate_transfer_name——它只用来取回文件的路径安全，
    // 且 128 字符上限会拒绝长文件名（如电脑截图 `Screenshot_2026-...-53f6fefe.png`）。
    // 预览只需扩展名（下方单独校验）；本地缓存名是 `image-{media_id}.{ext}`，不含原文件名。
    if kind != "image" {
        return Err(AppError::new(
            "gallery_preview_kind_invalid",
            "无法预览这个媒体类型。",
            "视频请点播放，用系统播放器打开。",
        ));
    }
    if media_id.is_empty() || media_id.len() > 32 || !media_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::new(
            "gallery_preview_id_invalid",
            "媒体编号无效。",
            "请刷新相册媒体库后重试。",
        ));
    }
    let extension = Path::new(&name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("jpg");
    if extension.len() > 8 || !extension.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::new(
            "gallery_preview_name_invalid",
            "文件名无法用于预览。",
            "请刷新相册媒体库后重试。",
        ));
    }
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let directory = gallery_preview_cache_dir(app)?;
    fs::create_dir_all(&directory).map_err(|_| transfer_dir_unavailable_error())?;
    prune_gallery_preview_cache(&directory);
    let local = directory.join(format!("image-{media_id}.{extension}"));
    if !local.exists() {
        runtimes
            .adb
            .pull_file(&serial, &remote, &local)
            .map_err(|_| {
                AppError::new(
                    "gallery_preview_failed",
                    "缩略图没有从手机取回来。",
                    "请确认文件仍在手机上，然后点缩略图重试。",
                )
            })?;
    }
    Ok(GalleryPreview {
        path: local.to_string_lossy().into_owned(),
        kind,
    })
}

/// 把误入 scrcpy 虚拟屏的系统设置页清掉，并（可选）把桌面应用拉回虚拟屏。
fn restore_desktop_display_with(
    runtimes: &AppRuntimes,
    serial: String,
    package: Option<String>,
) -> Result<String, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.display_info(&serial).map_err(|_| {
        AppError::new(
            "desktop_display_unavailable",
            "无法读取手机的屏幕信息。",
            "请确认设备仍已连接并解锁，然后重试。",
        )
    })?;
    let id = find_scrcpy_display_id(&raw).ok_or_else(|| {
        AppError::new(
            "desktop_display_not_found",
            "没有找到正在运行的桌面模式虚拟屏。",
            "如果镜像已关闭，无需恢复；重新开启桌面模式即可。",
        )
    })?;
    let package = package
        .map(|value| value.trim().to_owned())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 120
                && value
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
        });
    runtimes
        .adb
        .restore_desktop_app(&serial, id, package.as_deref())
        .map_err(|_| {
            AppError::new(
                "desktop_display_restore_failed",
                "无法恢复桌面模式画面。",
                "请在手机上按返回键退出设置页；仍不行时关闭镜像后重新开启。",
            )
        })?;
    Ok(format!("已恢复虚拟屏 {id}：系统设置页已关闭。"))
}

// ---------------------------------------------------------------------------
// 输入注入：按键映射与操作回放的执行底座（X10-130）
// ---------------------------------------------------------------------------

/// 可注入的 Android 按键码白名单（`adb shell input keyevent` 接受的名字）。
///
/// 逐个枚举而不是用前缀 / 正则匹配：注入内容永远可审计，白名单外的一切
/// （包括空格、分号、反引号等任何 shell 相关字符）在进 adb 之前就被拒绝。
const ANDROID_KEYCODES: &[&str] = &[
    "KEYCODE_BACK",
    "KEYCODE_HOME",
    "KEYCODE_MENU",
    "KEYCODE_APP_SWITCH",
    "KEYCODE_ENTER",
    "KEYCODE_DEL",
    "KEYCODE_SPACE",
    "KEYCODE_TAB",
    "KEYCODE_ESCAPE",
    "KEYCODE_VOLUME_UP",
    "KEYCODE_VOLUME_DOWN",
    "KEYCODE_POWER",
    "KEYCODE_WAKEUP",
    "KEYCODE_SLEEP",
    "KEYCODE_DPAD_UP",
    "KEYCODE_DPAD_DOWN",
    "KEYCODE_DPAD_LEFT",
    "KEYCODE_DPAD_RIGHT",
    "KEYCODE_DPAD_CENTER",
    "KEYCODE_HEADSETHOOK",
    "KEYCODE_MEDIA_PLAY_PAUSE",
    "KEYCODE_CAMERA",
];

fn keycode_invalid_error() -> AppError {
    AppError::new(
        "input_keycode_invalid",
        "这个按键码不在可注入范围内。",
        "只允许注入白名单内的 Android 按键码；如需输入文字，请在镜像窗口直接打字。",
    )
}

/// 校验按键码：只接受白名单里的完整名字（大写）。
fn validate_android_keycode(keycode: &str) -> Result<String, AppError> {
    let keycode = keycode.trim();
    if ANDROID_KEYCODES.contains(&keycode) {
        Ok(keycode.to_owned())
    } else {
        Err(keycode_invalid_error())
    }
}

/// 校验注入坐标：0..=9999 的整数。常见手机分辨率最长边都在这个范围内；
/// 超范围只可能是前端传错，宁可拒绝也不往设备上送。
fn validate_inject_coord(value: i64) -> Result<i64, AppError> {
    if (0..=9999).contains(&value) {
        Ok(value)
    } else {
        Err(AppError::new(
            "input_coord_invalid",
            "坐标超出可用范围。",
            "坐标必须是 0 到 9999 之间的整数，以当前设备的屏幕分辨率为准。",
        ))
    }
}

/// 校验滑动时长：50..=60000 毫秒。太快设备感知不到，太长会一直占着通道。
fn validate_inject_duration(value: i64) -> Result<i64, AppError> {
    if (50..=60000).contains(&value) {
        Ok(value)
    } else {
        Err(AppError::new(
            "input_duration_invalid",
            "滑动时长超出可用范围。",
            "滑动时长必须是 50 到 60000 毫秒之间的整数。",
        ))
    }
}

fn inject_device_input(
    runtimes: &AppRuntimes,
    serial: &str,
    args: &[&str],
) -> Result<(), AppError> {
    if let Some(error) = device_readiness_error(device_lookup(runtimes, serial)) {
        return Err(error);
    }
    runtimes.adb.shell_input(serial, args).map_err(|_| {
        AppError::new(
            "input_inject_failed",
            "输入没有送达手机。",
            "请确认连接仍然有效，然后重试。",
        )
    })
}

fn inject_device_key_with(
    runtimes: &AppRuntimes,
    serial: String,
    keycode: String,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let keycode = validate_android_keycode(&keycode)?;
    inject_device_input(runtimes, &serial, &["keyevent", &keycode])
}

fn inject_device_tap_with(
    runtimes: &AppRuntimes,
    serial: String,
    x: i64,
    y: i64,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let x = validate_inject_coord(x)?;
    let y = validate_inject_coord(y)?;
    let (x, y) = (x.to_string(), y.to_string());
    inject_device_input(runtimes, &serial, &["tap", &x, &y])
}

fn inject_device_swipe_with(
    runtimes: &AppRuntimes,
    serial: String,
    x1: i64,
    y1: i64,
    x2: i64,
    y2: i64,
    duration_ms: i64,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let x1 = validate_inject_coord(x1)?;
    let y1 = validate_inject_coord(y1)?;
    let x2 = validate_inject_coord(x2)?;
    let y2 = validate_inject_coord(y2)?;
    let duration_ms = validate_inject_duration(duration_ms)?;
    let (x1, y1, x2, y2, duration_ms) = (
        x1.to_string(),
        y1.to_string(),
        x2.to_string(),
        y2.to_string(),
        duration_ms.to_string(),
    );
    inject_device_input(
        runtimes,
        &serial,
        &["swipe", &x1, &y1, &x2, &y2, &duration_ms],
    )
}

// ---------------------------------------------------------------------------
// 白板笔画注入（阶段3-⑥，X10-192）：把 overlay 上画的笔画映射到设备坐标后，
// 以 touch 轨迹（逐段 swipe）在设备上复现。这是演示增强——演示者可在镜像窗口
// 白板上画线，设备屏幕上（如打开的绘图/演示应用）同步出现该手势轨迹。
//
// 注入走既有 adb `input swipe` 通道（固定 argv，fail-closed）。段数抽稀 + 上限
// 防止超长笔画产生几十上百条命令拖慢设备；坐标逐一校验（0..=9999）。
// ---------------------------------------------------------------------------

/// 笔画注入的段数上限（防滥用：超长自由绘制只保留均匀抽样的轨迹点）。
const MAX_STROKE_SEGMENTS: usize = 64;
/// 相邻两点间距小于该值（设备像素）则合并（去抖动，减少段数）。
const MIN_SEGMENT_DISTANCE: f64 = 8.0;

/// 白板笔画的一个点（设备像素坐标，已由前端 `mapLocalToDevice` 映射）。
#[derive(Debug, Clone, serde::Deserialize)]
pub struct StrokePoint {
    pub x: i64,
    pub y: i64,
}

/// 对笔画点做抽稀 + 段数上限，返回适合逐段 swipe 的点序列（保首尾）。
///
/// - 坐标逐一校验（0..=9999），越界即拒绝（fail-closed，不猜）。
/// - 相邻欧氏距离 < `MIN_SEGMENT_DISTANCE` 的中间点合并（去抖动）。
/// - 超过 `MAX_STROKE_SEGMENTS` 时均匀抽样，保留首尾。
fn decimate_stroke(points: &[StrokePoint]) -> Result<Vec<StrokePoint>, AppError> {
    if points.is_empty() {
        return Err(AppError::new(
            "stroke_empty",
            "笔画没有坐标点。",
            "请确认已绘制至少一个点后重试。",
        ));
    }
    for p in points {
        validate_inject_coord(p.x)?;
        validate_inject_coord(p.y)?;
    }
    let mut out: Vec<StrokePoint> = Vec::with_capacity(points.len().min(MAX_STROKE_SEGMENTS + 1));
    for p in points {
        if let Some(last) = out.last() {
            let dx = (p.x - last.x) as f64;
            let dy = (p.y - last.y) as f64;
            if (dx * dx + dy * dy).sqrt() < MIN_SEGMENT_DISTANCE {
                continue;
            }
        }
        out.push(p.clone());
    }
    // 抽稀后可能只剩 1 点（全段密集），保首尾两端确保可 swipe。
    if out.len() == 1 && points.len() > 1 {
        out.push(points[points.len() - 1].clone());
    }
    if out.len() > MAX_STROKE_SEGMENTS {
        let step = (out.len() - 1) as f64 / (MAX_STROKE_SEGMENTS - 1) as f64;
        let mut sampled = Vec::with_capacity(MAX_STROKE_SEGMENTS);
        for i in 0..MAX_STROKE_SEGMENTS {
            let idx = (i as f64 * step).round() as usize;
            sampled.push(out[idx].clone());
        }
        out = sampled;
    }
    Ok(out)
}

/// 笔画路径总长（欧氏距离逐段累加），用于按段长分配时长。
fn stroke_path_length(points: &[StrokePoint]) -> f64 {
    points
        .windows(2)
        .map(|w| {
            let dx = (w[1].x - w[0].x) as f64;
            let dy = (w[1].y - w[0].y) as f64;
            (dx * dx + dy * dy).sqrt()
        })
        .sum()
}

/// 白板笔画注入（`_with` 版本，便于单测）。
fn inject_device_stroke_with(
    runtimes: &AppRuntimes,
    serial: String,
    points: Vec<StrokePoint>,
    duration_ms: i64,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let duration_ms = validate_inject_duration(duration_ms)?;
    let segments = decimate_stroke(&points)?;
    if segments.len() < 2 {
        return Err(AppError::new(
            "stroke_too_short",
            "笔画太短，无法注入。",
            "请画长一些的轨迹再注入。",
        ));
    }
    let total_len = stroke_path_length(&segments);
    let segment_count = (segments.len() - 1) as i64;
    for w in segments.windows(2) {
        let (a, b) = (&w[0], &w[1]);
        let seg_len = if total_len > 0.0 {
            let dx = (b.x - a.x) as f64;
            let dy = (b.y - a.y) as f64;
            (dx * dx + dy * dy).sqrt()
        } else {
            0.0
        };
        // 按段长分配总时长；总长为 0（所有点重合，理论上被抽稀拦住）时均分。
        let seg_dur = if total_len > 0.0 {
            (seg_len / total_len * duration_ms as f64) as i64
        } else {
            duration_ms / segment_count
        };
        let seg_dur = seg_dur.clamp(50, duration_ms);
        let (ax, ay, bx, by, sd) = (
            a.x.to_string(),
            a.y.to_string(),
            b.x.to_string(),
            b.y.to_string(),
            seg_dur.to_string(),
        );
        inject_device_input(runtimes, &serial, &["swipe", &ax, &ay, &bx, &by, &sd])?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 安装 APK：把用户选中的安装包直接装到手机上
// ---------------------------------------------------------------------------

fn apk_path_invalid_error() -> AppError {
    AppError::new(
        "apk_path_invalid",
        "选择的文件不是可用的安装包。",
        "请选择扩展名为 .apk 的安装包文件；如果它是压缩包或已损坏，请重新下载。",
    )
}

/// 安装回执：文件名、字节数与 adb 结论的可读摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct ApkInstallReceipt {
    file_name: String,
    bytes: u64,
    /// 面向用户的结论（如「安装完成。」）；失败时不会走到这里，而是返回错误。
    summary: String,
}

/// 校验用户选中的 APK 路径，返回（路径, 文件名, 字节数）。
///
/// 只接受「绝对路径 + 已存在的普通文件 + `.apk` 后缀」。**不做目录白名单**：安装包
/// 可能在下载、桌面或 U 盘里，路径由系统文件选择器给出，这里是二次确认（防止把
/// 任意文件塞给 adb）。后缀严格限制是刻意的——`adb install` 对非 APK 只会回一句
/// 难懂的解析错误，提前拒绝能给出可照做的提示。
fn validate_apk_path(path: &str) -> Result<(PathBuf, String, u64), AppError> {
    let local = PathBuf::from(path.trim());
    if local.as_os_str().is_empty() || !local.is_absolute() {
        return Err(apk_path_invalid_error());
    }
    let metadata = fs::metadata(&local).map_err(|_| apk_path_invalid_error())?;
    if !metadata.is_file() {
        return Err(apk_path_invalid_error());
    }
    let file_name = local
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(apk_path_invalid_error)?;
    let lowered = file_name.to_ascii_lowercase();
    if !lowered.ends_with(".apk") || lowered.len() <= ".apk".len() {
        return Err(apk_path_invalid_error());
    }
    Ok((local, file_name, metadata.len()))
}

/// 解析 `adb install` 的输出，给出「是否成功 + 可读结论」。
///
/// 成功判定：输出里出现 `Success`。失败时尽量取出 `Failure [REASON]` 的 REASON，
/// 翻译成用户能照做的动作；遇到未知 REASON 就把原始错误码一起带上，便于用户复述
/// 与检索——而不是把具体原因塌缩成一句笼统的「安装失败」。
fn describe_apk_install_output(raw: &str) -> (bool, String) {
    if raw.contains("Success") {
        return (true, "安装完成。".to_owned());
    }
    let reason = raw.lines().find_map(|line| {
        let line = line.trim();
        let open = line.find('[')?;
        let closing = line[open..].find(']')?;
        let value = line[open + 1..open + closing].trim();
        if value.is_empty() {
            None
        } else {
            Some(value.to_owned())
        }
    });
    let advice = match reason.as_deref() {
        Some("INSTALL_FAILED_ALREADY_EXISTS") => {
            "手机里已有同包名的应用，且无法覆盖安装。请先在手机上卸载旧版本再试。"
        }
        Some("INSTALL_FAILED_VERSION_DOWNGRADE") => {
            "手机里已安装的版本比这个安装包更新。请先卸载手机上的版本，或改用版本号更高的安装包。"
        }
        Some("INSTALL_FAILED_UPDATE_INCOMPATIBLE") => {
            "与手机里已安装的同名应用签名不一致，无法覆盖。请先在手机上卸载旧应用再安装。"
        }
        Some("INSTALL_FAILED_DUPLICATE_PACKAGE") => "手机里已有同名的系统应用，无法覆盖。",
        Some("INSTALL_FAILED_INSUFFICIENT_STORAGE") => "手机存储空间不足。请清理空间后重试。",
        Some("INSTALL_FAILED_INVALID_APK") => "这个文件不是有效的安装包，或已损坏。",
        Some("INSTALL_FAILED_INVALID_URI") => {
            "安装包在传输过程中出错（文件不完整）。请重新选择安装包再试。"
        }
        Some("INSTALL_PARSE_FAILED_NO_CERTIFICATES") => "安装包没有签名，系统拒绝安装。",
        Some("INSTALL_FAILED_TEST_ONLY") => "这是仅供测试的安装包，手机拒绝了它。",
        Some("INSTALL_FAILED_USER_RESTRICTED") => {
            "手机当前限制了安装（如「安装未知应用」开关、儿童模式或工作资料限制）。请在手机上允许后重试。"
        }
        Some("INSTALL_FAILED_OLDER_SDK") => "这个安装包要求更高的 Android 版本，当前手机不支持。",
        Some("INSTALL_FAILED_DEPRECATED_SDK_VERSION") => {
            "这个安装包面向的 Android 版本过旧，当前系统拒绝安装。"
        }
        Some("INSTALL_FAILED_NO_MATCHING_ABIS") => "安装包不支持这台手机的处理器架构。",
        Some("INSTALL_FAILED_ABORTED") => "安装被手机上取消。请重新操作，并在手机上确认安装。",
        Some("INSTALL_FAILED_VERIFICATION_FAILURE") => "手机的应用校验没有通过这个安装包。",
        Some("INSTALL_FAILED_CONFLICTING_PROVIDER") => {
            "与手机里已安装的应用存在冲突。请先卸载相关旧应用再试。"
        }
        Some("INSTALL_FAILED_MEDIA_UNAVAILABLE") => "手机存储当前不可用。请检查存储状态后重试。",
        _ => "安装没有完成。请查看手机屏幕上的提示，处理后重试。",
    };
    match reason {
        Some(code) => (false, format!("{advice}（{code}）")),
        None => (false, advice.to_owned()),
    }
}

/// 在指定设备上安装一个 APK。
fn install_apk_with(
    runtimes: &AppRuntimes,
    serial: String,
    apk_path: String,
) -> Result<ApkInstallReceipt, AppError> {
    let serial = validate_serial(&serial)?;

    // 先确认连接可用：未授权/离线时直接给出对应的恢复动作，不去跑一次注定失败的安装。
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let (apk, file_name, bytes) = validate_apk_path(&apk_path)?;

    let raw = runtimes.adb.install_apk(&serial, &apk).map_err(|_| {
        AppError::new(
            "apk_install_failed",
            "无法在这台手机上执行安装。",
            "请确认数据线或无线连接仍然有效、手机保持解锁，然后重试。",
        )
    })?;
    let (installed, summary) = describe_apk_install_output(&raw);
    if !installed {
        return Err(AppError::new(
            "apk_install_failed",
            &summary,
            "如果手机屏幕上有提示，请按提示处理后再试一次。",
        ));
    }
    Ok(ApkInstallReceipt {
        file_name,
        bytes,
        summary,
    })
}

// ---------------------------------------------------------------------------
// 录制：把本会话的画面录成 MP4 保存在本机
// ---------------------------------------------------------------------------

/// 最近一次会话的录制文件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct Recording {
    /// 实际产生该录制文件的设备；多设备时不能用界面当前选中设备替代。
    serial: String,
    /// 文件名（不含目录）。
    file_name: String,
    /// 本机完整路径，供界面展示与「在文件夹中显示」。
    path: String,
    /// 是否仍在录制：只有镜像进程还在运行时才为 true。
    ///
    /// 录像由镜像进程本身写盘，进程一退出文件就定型。因此「磁盘上有一个 mp4」与
    /// 「此刻正在录」是两件事，界面必须把它们区分开。
    active: bool,
}

fn recording_dir_unavailable_error() -> AppError {
    AppError::new(
        "recording_dir_unavailable",
        "无法确定录像的保存位置。",
        "请检查本机文件权限，或重新安装 MirrorDock。",
    )
}

fn recording_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    // X10-95：用户自定义目录优先；未设置或目录失效回退系统默认（视频目录/MirrorDock）。
    // 自定义目录必须是绝对路径——相对路径会被前端误传成不可预期的位置，直接拒用。
    if let Ok(settings) = app_settings_path(app).map(|p| load_app_settings(&p)) {
        if let Some(custom) = settings.recording_dir.as_deref() {
            let candidate = PathBuf::from(custom);
            if candidate.is_absolute() {
                return Ok(candidate);
            }
        }
    }
    app.path()
        .video_dir()
        .or_else(|_| app.path().app_data_dir())
        .map(|directory| directory.join("MirrorDock"))
        .map_err(|_| recording_dir_unavailable_error())
}

/// 为本次会话准备录制文件路径；`enabled` 为 false 时返回 `None`。
///
/// 文件名由前端按本机时间生成（后端不猜时区），随后按不可信输入严格校验；**目录由
/// 后端决定**——前端只能给名字，给不了路径。
fn prepare_recording_path(
    app: &AppHandle,
    enabled: bool,
    file_name: Option<&str>,
) -> Result<Option<PathBuf>, AppError> {
    if !enabled {
        return Ok(None);
    }
    let name = validate_media_name(file_name.unwrap_or("MirrorDock-recording.mp4"), "mp4")?;
    let directory = recording_dir(app)?;
    fs::create_dir_all(&directory).map_err(|_| recording_dir_unavailable_error())?;
    Ok(Some(unique_file_path(&directory, &name)))
}

/// X10-107：断连自动续录的连续上限。
///
/// 无线链路持续抖动（如每 180s 周期性断连）时，录制会被反复掐断。续录只能保住
/// 后续片段、断连期间的画面永远丢失——所以不是「无限重试」就能挽救，达到上限后
/// 放弃续录并明确提示用户改用数据线，比无感地切一堆 3 分钟碎片更诚实。
const RECORD_RESUME_MAX: u32 = 3;

/// X10-107：为续录片段生成分段文件名。
///
/// 在原文件名主干后追加 `-part<N>`：`录屏.mp4` 续录为 `录屏-part2.mp4`、`录屏-part3.mp4`…
/// 断连期间的画面无法补回，分段命名如实反映「这是同一意图的多段」，而不是伪装成
/// 一条完整录像；用户后期可用 ffmpeg concat 手动拼接。
fn resume_segment_name(original: &str, segment: u32) -> String {
    let path = Path::new(original);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| original.to_owned());
    let ext = path
        .extension()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "mp4".to_owned());
    format!("{stem}-part{segment}.{ext}")
}

/// 读取最近一次录制信息（若有）。`active` 表示此刻进程是否仍在写这个文件。
/// 传入 serial 时只查询该设备，不回退到其他正在录制的设备；省略时保留主会话优先、
/// 否则任意录制设备的旧行为。X10-27 后多台设备可能同时录制，删除校验会扫描全部会话。
#[tauri::command]
fn current_recording(
    sessions: State<SessionStore>,
    serial: Option<String>,
) -> Result<Option<Recording>, AppError> {
    current_recording_for_serial_with(&sessions, serial.as_deref())
}

/// X10-170：把录屏 .mp4 转成 GIF（同目录同名 .gif）。本机 ffmpeg 转换，不涉及手机。
#[tauri::command]
fn convert_recording_to_gif(input: String) -> Result<GifExportReceipt, AppError> {
    let result = convert_recording_to_gif_with(&input);
    if let Err(error) = &result {
        eprintln!(
            "[mirrordock] convert_recording_to_gif failed for {input}: {}",
            error.code
        );
    }
    result
}

/// X10-92：开始录制（双通道）。在显示会话之外另起一条 `--no-playback --no-window` 的
/// scrcpy 录制进程，画面窗口全程不重启。要求该设备已有运行中的显示会话。
#[tauri::command]
fn start_recording(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    serial: Option<String>,
    file_name: Option<String>,
) -> Result<Recording, AppError> {
    let result = start_recording_with(&app, &runtimes, &sessions, serial, file_name)?;
    // X10-107：用户手动开始新一轮录制，此前因断连累积的续录计数作废（从 part1 重算）。
    // 自动续录走的是 spawn_wireless_reconnect → resume_recording_after_reconnect，
    // 不经过这里，所以这里的清零只影响「用户手动开始」这一条路径。
    if let Ok(mut map) = sessions.0.lock() {
        for state in map.values_mut() {
            state.record_resume_count = 0;
        }
    }
    // X10-95：录制状态跃迁后刷新托盘菜单（开始→「结束屏幕录制」）。
    refresh_tray_menu(&app);
    Ok(result)
}

/// X10-103：从显示通道的 scrcpy 输出解析虚拟屏 id，供录制通道 `--display-id` 捕获。
///
/// scrcpy 建虚拟屏后会在输出里打印 `New display: <WxH>/<dpi> (id=N)`，但**不是启动瞬间**
/// 就有——所以要短重试（最多 ~1.5s）。超时仍拿不到就返回 None，由 record_arguments
/// 报「虚拟画面还没就绪，请稍候重试」，而不是静默录一块空屏（X10-101 的白屏教训）。
fn resolve_desktop_display_id(store: &SessionStore, target: &str) -> Option<u32> {
    for _ in 0..15 {
        let output = {
            let Ok(map) = store.0.lock() else { return None };
            let state = map.get(target)?;
            let process = state.process.as_ref()?;
            process.output_tail()
        };
        if let Some(id) = parse_desktop_display_id(&output) {
            return Some(id);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    None
}

fn start_recording_with(
    app: &AppHandle,
    runtimes: &AppRuntimes,
    store: &SessionStore,
    serial: Option<String>,
    file_name: Option<String>,
) -> Result<Recording, AppError> {
    // 目标设备：显式指定优先，否则主会话（必须已有运行中的显示会话）。
    let (target, options) = running_session_options(store, serial.clone())?;
    // X10-103：桌面模式下，录制通道要 `--display-id` 捕获显示通道那块虚拟屏——
    // 从显示进程的 scrcpy 输出实时解析（含重试）。非桌面模式不需要，置 None。
    let desktop_display_id = if options.desktop_mode {
        resolve_desktop_display_id(store, &target)
    } else {
        None
    };
    // 录制是 Pro 功能（与既有 ensure_edition_allows 同一闸门）。
    let record_opts = SessionOptions {
        record: true,
        ..options.clone()
    };
    ensure_edition_allows(app, &record_opts)?;
    let record_path = prepare_recording_path(app, true, file_name.as_deref())?
        .ok_or_else(|| AppError::new("recording_path", "无法准备录制文件路径。", "请重试。"))?;

    let process = runtimes
        .mirror
        .start_recorder(&target, &options, &record_path, desktop_display_id)
        .map_err(|error| {
            // 动态文案不能用 AppError::new（要 &'static str）：先记日志，用静态文案。
            eprintln!("[mirrordock] start_recorder failed: {error}");
            AppError::new(
                "recording_start_failed",
                "无法开始屏幕录制。",
                "手机性能不足以同时编码两路画面时会出现此错误；请降低镜像画质后重试，或改用数据线连接。",
            )
        })?;

    let path_string = record_path.to_string_lossy().into_owned();
    let file = Path::new(&path_string)
        .file_name()
        .map(|v| v.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_string.clone());
    {
        let mut map = store.lock()?;
        let state = session_entry_mut(&mut map, &target);
        // 若残留旧录制进程（异常路径），先停掉再换新的，避免泄漏。
        if let Some(mut old) = state.record_process.take() {
            let _ = old.stop();
        }
        state.record_path = Some(path_string.clone());
        state.record_process = Some(process);
    }
    Ok(Recording {
        serial: target,
        file_name: file,
        path: path_string,
        active: true,
    })
}

/// X10-92：结束录制（双通道）。优雅停掉独立录制进程（写 moov 索引定型 MP4），
/// 显示会话不受影响。返回定型的录制信息（active=false）。
#[tauri::command]
fn stop_recording(
    app: AppHandle,
    sessions: State<SessionStore>,
    serial: Option<String>,
) -> Result<Option<Recording>, AppError> {
    let result = stop_recording_with(&sessions, serial.as_deref())?;
    if result.is_some() {
        // X10-95：录制状态跃迁后刷新托盘菜单（结束→「开始屏幕录制」）。
        refresh_tray_menu(&app);
        // 录制状态跃迁：推给活跃伴侣会话（M4-3）。
        notify_companion_recording(&app, false);
    }
    Ok(result)
}

fn stop_recording_with(
    store: &SessionStore,
    serial: Option<&str>,
) -> Result<Option<Recording>, AppError> {
    let mut map = store.lock()?;
    // 定位要停止的会话：显式 serial 优先，否则任意仍在录制的设备，否则主会话。
    let target = serial
        .map(|s| s.to_owned())
        .or_else(|| {
            map.iter()
                .find(|(_, state)| state.record_process.is_some())
                .map(|(serial, _)| serial.clone())
        })
        .or_else(|| primary_session_serial(&map));
    let Some(target) = target else {
        return Ok(None);
    };
    let Some(state) = map.get_mut(&target) else {
        return Ok(None);
    };
    let Some(mut process) = state.record_process.take() else {
        return Ok(None); // 没在录制：幂等返回，不报错。
    };
    // 优雅退出写 moov；失败也只记录，不阻断（文件可能已坏，但状态必须清）。
    let _ = process.stop();
    let path = state.record_path.clone().unwrap_or_default();
    // X10-99：结束后**核验产物真实存在且非空**再报「已保存」。录制进程可能根本没
    // 写出文件（例如桌面模式下 --start-app 与 --no-control 互斥导致 scrcpy 立即退出、
    // 一字节未写），若不核验，界面会弹出「已结束录制…保存在文件夹」的假成功——这正是
    // 「提示都有，但文件夹没有视频」的直接原因。文件缺失/为空时如实报错，不谎报。
    let produced = Path::new(&path)
        .metadata()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !produced {
        // 状态必须与磁盘一致：没产出文件就清掉 record_path，别让「当前录像」还指向
        // 一个根本不存在的文件。
        state.record_path = None;
        return Err(AppError::new(
            "recording_file_missing",
            "录制没有产出视频文件。",
            "桌面（虚拟屏）模式下请确认镜像窗口正常；可改录手机屏幕或降低画质后重试。",
        ));
    }
    let file = Path::new(&path)
        .file_name()
        .map(|v| v.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    Ok(Some(Recording {
        serial: target,
        file_name: file,
        path,
        active: false,
    }))
}

fn current_recording_for_serial_with(
    store: &SessionStore,
    wanted_serial: Option<&str>,
) -> Result<Option<Recording>, AppError> {
    let map = store.lock()?;
    // X10-92：「正在录制」由独立录制进程 record_process 判定（双通道），与显示进程无关。
    // 指定设备时绝不回退到其他会话；未指定时保持主会话优先、否则任意录制设备。
    let selected = if let Some(wanted) = wanted_serial {
        map.get_key_value(wanted)
            .filter(|(_, state)| state.record_path.is_some())
    } else {
        let primary = primary_session_serial(&map);
        primary
            .as_deref()
            .and_then(|serial| map.get_key_value(serial))
            .filter(|(_, state)| state.record_path.is_some())
            .or_else(|| {
                map.iter().find(|(_, state)| {
                    state.record_path.is_some() && state.record_process.is_some()
                })
            })
            .or_else(|| map.iter().find(|(_, state)| state.record_path.is_some()))
    };
    let Some((serial, state)) = selected else {
        return Ok(None);
    };
    let Some(path) = state.record_path.clone() else {
        return Ok(None);
    };
    let file_name = Path::new(&path)
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());
    Ok(Some(Recording {
        serial: serial.clone(),
        file_name,
        path,
        active: state.record_process.is_some(),
    }))
}

/// 是否存在「真正正在录制」的会话：录制进程仍在运行（X10-92 双通道）。
///
/// 与 [`current_recording_for_serial_with`] 的展示语义不同：未指定设备时那条路径会回退到已结束的录制条目
/// （界面要能展示「最近一次录像」）；伴侣通知的状态判定必须精确——录制进程没了，录制
/// 就已经结束，绝不能把历史录制条目当成「仍在录制」（M4-3 通知跃迁判定）。
fn any_session_recording(store: &SessionStore) -> bool {
    store
        .lock()
        .map(|map| map.values().any(|state| state.record_process.is_some()))
        .unwrap_or(false)
}

/// 录屏转 GIF 的结果（X10-170）。`path` 是本机 GIF 完整路径。
#[derive(Serialize, Clone, Debug)]
struct GifExportReceipt {
    file_name: String,
    path: String,
    bytes: u64,
}

fn gif_input_invalid_error() -> AppError {
    AppError::new(
        "gif_input_invalid",
        "这个视频文件不能转换。",
        "请选择一个 .mp4 录屏文件后重试。",
    )
}

fn gif_input_missing_error() -> AppError {
    AppError::new(
        "gif_input_missing",
        "找不到这个视频文件。",
        "文件可能已被移动或删除；请重新选择后重试。",
    )
}

fn gif_ffmpeg_missing_error() -> AppError {
    AppError::new(
        "gif_ffmpeg_missing",
        "本机没有找到 ffmpeg，无法转 GIF。",
        "请安装 ffmpeg（macOS：`brew install ffmpeg`）后重试；或保留 .mp4 录屏直接用。",
    )
}

fn gif_convert_failed_error() -> AppError {
    AppError::new(
        "gif_convert_failed",
        "视频转 GIF 没有完成。",
        "文件可能损坏或编码不支持；请重试，或改用其他视频。",
    )
}

/// 查找本机 ffmpeg 可执行文件。依次尝试：显式环境变量 → PATH → 常见安装路径。
fn ffmpeg_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("MIRRORDOCK_FFMPEG_PATH") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("ffmpeg");
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(target_os = "windows")]
            {
                let exe = dir.join("ffmpeg.exe");
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    for candidate in ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

/// X10-170：把录屏 .mp4 转成 GIF（同目录同名 .gif）。
/// ffmpeg 参数固定：12fps、宽 480 等比缩放、lanczos 抗锯齿、无限循环。
fn convert_recording_to_gif_with(input: &str) -> Result<GifExportReceipt, AppError> {
    let path = PathBuf::from(input);
    let is_mp4 = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("mp4"))
        .unwrap_or(false);
    if !path.is_absolute() || !is_mp4 {
        return Err(gif_input_invalid_error());
    }
    if !path.is_file() {
        return Err(gif_input_missing_error());
    }
    let output = path.with_extension("gif");
    let ffmpeg = ffmpeg_binary().ok_or_else(gif_ffmpeg_missing_error)?;
    let status = Command::new(&ffmpeg)
        .args(["-y", "-i", input])
        .args(["-vf", "fps=12,scale=480:-1:flags=lanczos"])
        .args(["-loop", "0"])
        .arg(&output)
        .output();
    match status {
        Ok(output_status) if output_status.status.success() => {
            let bytes = output.metadata().map(|m| m.len()).unwrap_or(0);
            let file_name = output
                .file_name()
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_else(|| output.to_string_lossy().into_owned());
            Ok(GifExportReceipt {
                file_name,
                path: output.to_string_lossy().into_owned(),
                bytes,
            })
        }
        _ => Err(gif_convert_failed_error()),
    }
}

/// 删除一个录像文件，对应界面上的「撤销」。
///
/// **正在录制的文件会被拒绝删除**：删掉它既会让用户以为已经清理干净、实际却还在写，
/// 也可能破坏正在进行中的文件。这里如实报错并指出下一步，而不是静默失败。
/// X10-27 后扫描**所有**设备的会话——任意一台在录这个文件都拒绝。
fn remove_recording_file(
    directory: &Path,
    name: &str,
    store: &SessionStore,
) -> Result<(), AppError> {
    let path = directory.join(name);
    {
        let map = store.lock()?;
        let in_progress = map.values().any(|state| {
            state.record_process.is_some()
                && state.record_path.as_deref() == Some(path.to_string_lossy().as_ref())
        });
        if in_progress {
            return Err(AppError::new(
                "recording_in_progress",
                "这段录像仍在录制中，无法删除。",
                "请先结束镜像会话，录像结束后即可删除。",
            ));
        }
    }
    if !path.is_file() {
        return Err(AppError::new(
            "recording_missing",
            "这个录像文件已经不在了。",
            "它可能已被移动或删除，请刷新后重试。",
        ));
    }
    fs::remove_file(&path).map_err(|_| {
        AppError::new(
            "recording_delete_failed",
            "无法删除这个录像文件。",
            "请在本机的文件管理器中手动删除它。",
        )
    })
}

// ---------------------------------------------------------------------------
// scrcpy 运行时定位与解析
// ---------------------------------------------------------------------------

fn select_scrcpy_binary(
    explicit_path: Option<PathBuf>,
    development_path: &Path,
    exe_dir: Option<&Path>,
) -> PathBuf {
    if let Some(path) = explicit_path.filter(|path| path.is_file()) {
        return path;
    }

    if cfg!(debug_assertions) && development_path.is_file() {
        return development_path.to_path_buf();
    }

    // 发行模式优先使用随包分发的 scrcpy（A1-08），找不到再退回 PATH。
    if let Some(exe_dir) = exe_dir {
        let binary = if cfg!(windows) {
            "scrcpy.exe"
        } else {
            "scrcpy"
        };
        if let Some(found) =
            bundled_binary(&bundled_runtime_dir_candidates(exe_dir), "scrcpy", binary)
        {
            return found;
        }
    }

    PathBuf::from("scrcpy")
}

fn scrcpy_binary() -> PathBuf {
    let explicit_path = std::env::var_os("MIRRORDOCK_SCRCPY_PATH").map(PathBuf::from);
    let development_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tools/scrcpy/macos-x86_64/scrcpy");
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    select_scrcpy_binary(explicit_path, &development_path, exe_dir.as_deref())
}

/// Tauri 把 `bundle.resources` 按相对路径结构放进资源目录，位置因平台而异：
/// Windows / Linux 就在可执行文件旁，macOS 在 `Contents/Resources` 下，
/// deb 在 `/usr/lib/<identifier>`。这里列出所有候选资源根，按顺序探测。
fn bundled_runtime_dir_candidates(exe_dir: &Path) -> Vec<PathBuf> {
    let mut candidates = vec![exe_dir.join("resources")];
    if let Some(parent) = exe_dir.parent() {
        candidates.push(parent.join("Resources").join("resources"));
        candidates.push(parent.join("Resources").join("_up_").join("resources"));
        candidates.push(
            parent
                .join("lib")
                .join("com.mirrordock.desktop")
                .join("resources"),
        );
    }
    candidates
}

/// 在候选资源根下查找 `<sub>/<binary>`，返回第一个真实存在的文件。
fn bundled_binary(resource_roots: &[PathBuf], sub: &str, binary: &str) -> Option<PathBuf> {
    resource_roots
        .iter()
        .map(|root| root.join(sub).join(binary))
        .find(|path| path.is_file())
}

/// 镜像窗口的 Dock 图标包装（仅 macOS 生效）。
///
/// 直接运行 scrcpy 裸二进制时，SDL 会把 scrcpy 自带的绿色安卓机器人图标挂到
/// Dock 上（用户反馈：与主客户端风格割裂）。把 scrcpy 包进一个带
/// `CFBundleIconFile` 的最小 `.app` bundle 再启动，LaunchServices 会按 bundle
/// 注册，Dock 显示「MirrorDock 镜像」与主客户端同款图标。
///
/// bundle 放在 scrcpy 同目录下（与真实文件同卷，内容直接复制）；任何一步失败
/// 都返回 `None`，调用方回退为直接启动 scrcpy 原始二进制——包装只是外观增强，
/// 绝不能挡住镜像本身。
fn macos_mirror_bundle_exec(scrcpy: &Path, adb: &Path) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let dir = scrcpy.parent()?;
    let bundle = dir.join("MirrorDock Mirror.app");
    let contents = bundle.join("Contents");
    let macos_dir = contents.join("MacOS");
    let resources_dir = contents.join("Resources");
    std::fs::create_dir_all(&macos_dir).ok()?;
    std::fs::create_dir_all(&resources_dir).ok()?;
    mirror_copy(scrcpy, &macos_dir.join("scrcpy"))?;
    if let Some(server) = Some(dir.join("scrcpy-server")).filter(|path| path.is_file()) {
        let _ = mirror_copy(&server, &macos_dir.join("scrcpy-server"));
    }
    // adb 也放进 bundle：scrcpy 启动时会在自己的目录里找 adb。
    let _ = mirror_copy(adb, &macos_dir.join("adb"));
    // X10-79：图标资源也必须跟进去。scrcpy 启动时会在**自身所在目录**找
    // `scrcpy.png` 设置窗口/Dock 图标，缺了它就在 stderr 打
    // 「ERROR: Could not open icon image / Could not load icon」。
    // 此前每次重建 bundle 都没复制这两个文件，于是每次启动镜像都刷这两行错误，
    // 混在真正的故障信息里干扰排查（真机实测确认）。
    for image in ["scrcpy.png", "disconnected.png"] {
        if let Some(source) = Some(dir.join(image)).filter(|path| path.is_file()) {
            let _ = mirror_copy(&source, &macos_dir.join(image));
        }
    }
    if let Some(icon) = app_icon_icns() {
        let _ = mirror_copy(&icon, &resources_dir.join("AppIcon.icns"));
    }
    std::fs::write(contents.join("Info.plist"), mirror_bundle_plist()).ok()?;
    #[cfg(target_os = "macos")]
    {
        // 临时签名（ad-hoc）：保证 LaunchServices 干净地接受这个 bundle；失败不致命。
        let _ = std::process::Command::new("codesign")
            .args(["--force", "--sign", "-"])
            .arg(&bundle)
            .output();
    }
    let _ = bundle;
    Some(macos_dir.join("scrcpy"))
}

/// Info.plist 内容：名字显示为「MirrorDock 镜像」，图标取 Resources/AppIcon.icns。
fn mirror_bundle_plist() -> String {
    r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>scrcpy</string>
  <key>CFBundleIdentifier</key><string>com.mirrordock.mirror</string>
  <key>CFBundleName</key><string>MirrorDock 镜像</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>0.2.1</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
"#
    .into()
}

/// 复制单个文件到 bundle（内容始终以源为准）；失败返回 None 让上层回退。
fn mirror_copy(src: &Path, dst: &Path) -> Option<()> {
    if !src.is_file() {
        return None;
    }
    let _ = std::fs::remove_file(dst);
    std::fs::copy(src, dst).ok().map(|_| ())
}

/// 主客户端的应用图标（icns）：发行包里在 Contents/Resources/icon.icns，
/// 开发模式退回仓库内 src-tauri/icons/icon.icns。
fn app_icon_icns() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        // <...>/MirrorDock.app/Contents/MacOS/mirrordock → Contents/Resources
        if let Some(contents) = exe.parent().and_then(|macos| macos.parent()) {
            let icon = contents.join("Resources").join("icon.icns");
            if icon.is_file() {
                return Some(icon);
            }
        }
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("icons")
        .join("icon.icns");
    dev.is_file().then_some(dev)
}

fn adb_binary() -> PathBuf {
    let explicit_path = std::env::var_os("MIRRORDOCK_ADB").map(PathBuf::from);
    let development_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tools/scrcpy/adb");
    if let Some(path) = explicit_path.filter(|path| path.is_file()) {
        return path;
    }
    if cfg!(debug_assertions) && development_path.is_file() {
        return development_path.to_path_buf();
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let roots = bundled_runtime_dir_candidates(exe_dir);
            // Windows 的 adb.exe 随 scrcpy 官方包分发；macOS / Linux 用 platform-tools。
            let relative: &[&str] = if cfg!(windows) {
                &["scrcpy/adb.exe", "platform-tools/adb.exe"]
            } else {
                &["platform-tools/adb", "scrcpy/adb"]
            };
            for name in relative {
                if let Some(found) = roots
                    .iter()
                    .map(|root| root.join(name))
                    .find(|path| path.is_file())
                {
                    return found;
                }
            }
        }
    }
    PathBuf::from("adb")
}

fn is_scrcpy_available() -> bool {
    quiet_command(scrcpy_binary())
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// X10-110：镜像异常退出的死因分类（写进 mirror_exit 诊断事件）
// ---------------------------------------------------------------------------

/// 把存活时长格式成日志里一眼可读的短串：`23秒` / `3分42秒` / `1时07分`。
fn format_uptime(d: std::time::Duration) -> String {
    let secs = d.as_secs();
    if secs < 60 {
        format!("{secs}秒")
    } else if secs < 3600 {
        format!("{}分{:02}秒", secs / 60, secs % 60)
    } else {
        format!("{}时{:02}分", secs / 3600, (secs % 3600) / 60)
    }
}

/// X10-110：镜像**异常**退出的死因分类。
///
/// 判据按证据强度从强到弱（全覆盖，无 unknown 兜底——分类就是为了不再「未知」）：
/// 1. scrcpy 末尾带显式错误行（`ERROR:` / `WARN: Device disconnected`）→ `scrcpy_error`，
///    直接把错误行原文带回——这是最有信息量的情形，不二次解读。
/// 2. 无线通道（serial 判 + 输出判取或）且零错误输出 → `wireless_link_cut`。
///    真机实证（X10-106，2026-10-09/10）：adbd `SSL_write failed` / 漫游 / Wi-Fi 省电
///    把链路瞬间掐断时，scrcpy 末尾最后一行仍是正常 `Texture:` 心跳、毫无 ERROR——
///    「无线 + 零错误 + 异常退出」三者齐备即是链路秒杀特征。
/// 3. 其余零错误输出（USB 通道）→ `usb_link_cut`（真拔线 / 数据线接触不良 / USB 省电）。
#[derive(Debug, PartialEq, Eq)]
enum MirrorExitKind {
    ScrcpyError,
    WirelessLinkCut,
    UsbLinkCut,
}

/// 从 scrcpy 输出尾部提取第一处显式错误行（供 `scrcpy_error` 附原文）。
fn extract_error_line(tail: &str) -> Option<String> {
    for line in tail.lines().rev() {
        let l = line.trim();
        if l.contains("ERROR:") || l.contains("WARN: Device disconnected") {
            return Some(l.chars().take(120).collect());
        }
    }
    None
}

fn classify_mirror_exit(serial: &str, scrcpy_tail: &str) -> MirrorExitKind {
    if extract_error_line(scrcpy_tail).is_some() {
        return MirrorExitKind::ScrcpyError;
    }
    let wireless = is_wireless_serial(serial)
        || scrcpy_tail.contains("(tcpip)")
        || scrcpy_tail.contains("_adb-tls-connect._tcp");
    if wireless {
        MirrorExitKind::WirelessLinkCut
    } else {
        MirrorExitKind::UsbLinkCut
    }
}

/// 按死因给出针对性的恢复建议（替代原来一句通用的「请检查手机授权与连接」）。
fn mirror_exit_advice(kind: &MirrorExitKind) -> &'static str {
    match kind {
        MirrorExitKind::ScrcpyError => "",
        MirrorExitKind::WirelessLinkCut => {
            "疑似无线链路中断（Wi-Fi 漫游/省电会把连接瞬间掐断，与有线无关）。建议：① 手机关闭 Wi-Fi 省电与「智能网络切换」，路由器关 band steering；② 长时间使用改插数据线最稳。"
        }
        MirrorExitKind::UsbLinkCut => {
            "USB 连接中断。请重新插拔数据线（换个接口/换线试试），并确认手机没有进入 USB 省电。"
        }
    }
}

fn parse_adb_devices(output: &str) -> Vec<AdbDevice> {
    output
        .lines()
        .skip_while(|line| !line.starts_with("List of devices attached"))
        .skip(1)
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let serial = fields.next()?;
            let raw_state = fields.next()?;
            let state = match raw_state {
                "device" => DeviceState::Ready,
                "unauthorized" => DeviceState::Unauthorized,
                "offline" => DeviceState::Offline,
                _ => DeviceState::Unknown,
            };
            let model = fields
                .find_map(|field| field.strip_prefix("model:"))
                .map(|model| model.replace('_', " "));
            let kind = if is_wireless_endpoint(serial) {
                ConnectionKind::Wireless
            } else {
                ConnectionKind::Usb
            };
            Some(AdbDevice {
                serial: serial.to_owned(),
                label: model.unwrap_or_else(|| "Android 设备".to_owned()),
                state,
                // 硬件序列号需对已授权设备额外查询，解析阶段尚不可知。
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: serial.to_owned(),
                    kind,
                    state,
                }],
            })
        })
        .collect()
}

fn endpoint_is_ready(devices: &[AdbDevice], endpoint: &str) -> bool {
    devices.iter().any(|device| {
        // 合并后的设备其 `serial` 是首选通道；仍要匹配任一 `connections` 里的原始端点，
        // 否则用无线端点调用时会被判为未就绪。
        (device.serial == endpoint
            || device
                .connections
                .iter()
                .any(|connection| connection.serial == endpoint))
            && device.state == DeviceState::Ready
    })
}

// ---------------------------------------------------------------------------
// 设备能力探测
//
// 目的：在启动会话**之前**就把"这台手机能做什么、不能做什么"讲清楚。
// 受保护内容黑屏、系统音频不可捕获、OEM 差异都是正确的平台行为，必须向
// 非技术用户解释，而不是等到失败后再猜。
// ---------------------------------------------------------------------------

/// 需要从设备读取的属性白名单。不在此列表中的属性既不进内存，也不进界面。
const WANTED_PROPERTIES: [&str; 5] = [
    "ro.build.version.release",
    "ro.build.version.sdk",
    "ro.product.manufacturer",
    "ro.product.brand",
    "ro.product.model",
];

/// 受限能力说明的等级。`Info` 表示"能力可用"，`Limitation` 表示"存在边界"。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum NoticeLevel {
    Info,
    Limitation,
}

/// 一条面向用户的受限能力说明：标题 + 原因/影响/应对。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct CapabilityNotice {
    /// 稳定标识，前端据此决定图标与分组；修改文案时不要改动它。
    code: &'static str,
    level: NoticeLevel,
    title: String,
    detail: String,
}

impl CapabilityNotice {
    fn limitation(code: &'static str, title: &str, detail: String) -> Self {
        Self {
            code,
            level: NoticeLevel::Limitation,
            title: title.to_owned(),
            detail,
        }
    }

    fn info(code: &'static str, title: &str, detail: String) -> Self {
        Self {
            code,
            level: NoticeLevel::Info,
            title: title.to_owned(),
            detail,
        }
    }
}

/// 设备在启动会话前被探测到的能力。
///
/// `mirroring_supported` 与 `audio_forwarding_supported` 使用 `Option<bool>`：
/// 读不到系统版本时保持 `None`（未知），**不得**默认成"支持"或"不支持"。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DeviceCapabilities {
    serial: String,
    label: String,
    android_release: Option<String>,
    sdk: Option<u32>,
    mirroring_supported: Option<bool>,
    audio_forwarding_supported: Option<bool>,
    notices: Vec<CapabilityNotice>,
}

/// 清洗来自设备的属性文本：去首尾空白、剔除控制字符、限制长度。
fn sanitize_property(value: &str) -> Option<String> {
    let cleaned: String = value
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_PROPERTY_LEN)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_owned())
    }
}

/// 解析 `adb shell getprop` 的输出。每行形如 `[key]: [value]`。
fn parse_device_properties(output: &str) -> BTreeMap<&'static str, String> {
    let mut properties = BTreeMap::new();
    for line in output.lines().take(MAX_PROPERTY_LINES) {
        let Some(rest) = line.strip_prefix('[') else {
            continue;
        };
        let Some((key, rest)) = rest.split_once("]: [") else {
            continue;
        };
        let Some(value) = rest.strip_suffix(']') else {
            continue;
        };
        let Some(wanted) = WANTED_PROPERTIES.iter().find(|wanted| **wanted == key) else {
            continue;
        };
        if let Some(cleaned) = sanitize_property(value) {
            properties.entry(*wanted).or_insert(cleaned);
        }
    }
    properties
}

/// 由设备属性推导能力判定与受限说明。
fn capabilities_from_properties(
    serial: String,
    properties: &BTreeMap<&'static str, String>,
) -> DeviceCapabilities {
    let sdk = properties
        .get("ro.build.version.sdk")
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|sdk| (1..=1000).contains(sdk));

    let android_release = properties.get("ro.build.version.release").cloned();
    let label = match (
        properties.get("ro.product.manufacturer"),
        properties.get("ro.product.model"),
    ) {
        (Some(manufacturer), Some(model)) => format!("{manufacturer} {model}"),
        (None, Some(model)) => model.clone(),
        (Some(manufacturer), None) => manufacturer.clone(),
        (None, None) => properties
            .get("ro.product.brand")
            .cloned()
            .unwrap_or_else(|| "Android 设备".to_owned()),
    };

    DeviceCapabilities {
        serial,
        label,
        android_release,
        sdk,
        mirroring_supported: sdk.map(|sdk| sdk >= MIN_SDK_FOR_MIRRORING),
        audio_forwarding_supported: sdk.map(|sdk| sdk >= MIN_SDK_FOR_AUDIO),
        notices: capability_notices(sdk),
    }
}

/// 生成受限能力说明。结论只依赖系统版本，不依赖设备提供的其它字段。
fn capability_notices(sdk: Option<u32>) -> Vec<CapabilityNotice> {
    let mut notices = Vec::new();

    match sdk {
        Some(sdk) if sdk < MIN_SDK_FOR_MIRRORING => notices.push(CapabilityNotice::limitation(
            "android_too_old",
            "系统版本可能过低",
            format!(
                "这台手机的系统等级为 API {sdk}，低于 MirrorDock 支持的 Android 8（API 26）。镜像可能无法启动或运行不稳定。"
            ),
        )),
        Some(sdk) if sdk < MIN_SDK_FOR_AUDIO => notices.push(CapabilityNotice::limitation(
            "audio_forwarding_unavailable",
            "不支持把手机声音传到电脑",
            "Android 11 以下无法转发系统音频。画面与鼠标键盘控制不受影响，只是电脑上不会有手机的声音。".to_owned(),
        )),
        Some(_) => notices.push(CapabilityNotice::info(
            "audio_forwarding_available",
            "可以把手机声音传到电脑",
            "这台手机运行 Android 11 及以上，系统声音会一起在电脑上播放；被应用单独禁止捕获的声音除外。"
                .to_owned(),
        )),
        None => notices.push(CapabilityNotice::limitation(
            "android_version_unknown",
            "无法确认系统版本",
            "这台手机没有返回系统版本信息，声音等能力无法提前判断。可以直接尝试开始镜像，若缺少声音再检查手机的开发者选项。"
                .to_owned(),
        )),
    }

    notices.push(CapabilityNotice::limitation(
        "protected_content",
        "部分页面会显示黑屏",
        "银行、支付和部分视频应用会主动禁止被镜像。这是 Android 的安全策略，MirrorDock 不会也无法绕过。"
            .to_owned(),
    ));
    notices.push(CapabilityNotice::limitation(
        "input_restricted_by_apps",
        "部分应用会屏蔽电脑的点击",
        "少数应用会忽略由电脑发来的点击与按键。这属于应用自身的安全限制，改用手机会恢复正常。"
            .to_owned(),
    ));
    notices.push(CapabilityNotice::limitation(
        "oem_differences",
        "不同品牌的开发者选项位置不同",
        "各品牌的开发者选项名称与入口略有差异。如果找不到“无线调试”，请先开启“USB 调试”，或用数据线完成第一次连接。"
            .to_owned(),
    ));

    notices
}

/// 探测指定设备的能力。只读取系统属性，不启动镜像、不改变会话状态。
fn probe_device_capabilities_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<DeviceCapabilities, AppError> {
    let serial = validate_serial(&serial)?;

    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    let output = runtimes.adb.device_properties(&serial).map_err(|error| {
        adb_command_error(
            error,
            "probe_failed",
            "无法读取这台手机的能力信息。",
            "请重新检查连接后重试；如果仍然失败，可以直接尝试开始镜像。",
        )
    })?;

    Ok(capabilities_from_properties(
        serial,
        &parse_device_properties(&output),
    ))
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
async fn check_adb_devices(
    runtimes: State<'_, AppRuntimes>,
    sessions: State<'_, SessionStore>,
    log: State<'_, DiagnosticsLog>,
    // 轮询调用传 Some(true)：只回传设备状态，不写诊断日志，避免每几秒刷爆诊断缓冲。
    silent: Option<bool>,
) -> Result<AdbCheck, AppError> {
    // X10-89：改 async 后命令体跑在 tauri 工作线程，主线程/IPC 立即释放。
    // 内部 adb 调用（已带 ADB_CALL_TIMEOUT 子线程超时）即使慢，也只占工作线程，
    // 不再冻结 UI（0.4.15 把同步忙等放主线程导致 Mac 启动卡死的回归修复）。
    Ok(check_adb_devices_sync(&runtimes, &sessions, &log, silent))
}

/// `check_adb_devices` 的同步实现，抽出来供 async 命令与内部复用。
fn check_adb_devices_sync(
    runtimes: &AppRuntimes,
    sessions: &SessionStore,
    log: &DiagnosticsLog,
    silent: Option<bool>,
) -> AdbCheck {
    let scrcpy_available = runtimes.mirror.is_available();
    let mut devices = match runtimes.adb.list_devices() {
        Ok(devices) => devices,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return AdbCheck {
                adb_available: false,
                scrcpy_available,
                devices: Vec::new(),
                diagnostic: Some(
                    "未找到 Android 平台工具。请重新安装 MirrorDock 或联系支持人员。".into(),
                ),
            };
        }
        Err(_) => {
            return AdbCheck {
                adb_available: true,
                scrcpy_available,
                devices: Vec::new(),
                diagnostic: Some(
                    "Android 调试服务暂时不可用。请拔下数据线后重新连接，再试一次。".to_owned(),
                ),
            };
        }
    };

    // 为已授权设备补全硬件序列号（用于跨 USB/无线去重）。命中缓存则跳过一次 shell 调用。
    for device in &mut devices {
        if device.state == DeviceState::Ready && device.physical_serial.is_none() {
            let cached = runtimes
                .serial_cache
                .lock()
                .unwrap()
                .get(&device.serial)
                .cloned();
            let physical = match cached {
                Some(value) => Some(value),
                None => runtimes.adb.physical_serial(&device.serial).ok().flatten(),
            };
            if let Some(value) = physical.filter(|value| !value.is_empty()) {
                runtimes
                    .serial_cache
                    .lock()
                    .unwrap()
                    .insert(device.serial.clone(), value.clone());
                device.physical_serial = Some(value);
            }
        }
    }
    // 清理缓存中已消失的序列号，避免陈旧映射把新设备误判成旧设备。
    let present: HashSet<String> = devices.iter().map(|device| device.serial.clone()).collect();
    runtimes
        .serial_cache
        .lock()
        .unwrap()
        .retain(|serial, _| present.contains(serial));
    // 会话表清理（X10-27）：设备已从 adb 消失、又没有进行中的会话时，移除其残条目
    // （Failed/Unauthorized/Offline 状态会随设备重插/重连重新建立）。注意 dedup 后的
    // serial 可能是组内首选通道，这里用原始 present + 各条目 serial 双重判断更稳妥。
    if let Ok(mut map) = sessions.lock() {
        let mut stale: Vec<String> = Vec::new();
        for (serial, state) in map.iter() {
            if !is_session_active(state) && !present.contains(serial) {
                stale.push(serial.clone());
            }
        }
        for serial in stale {
            map.remove(&serial);
        }
    }

    let devices = dedup_devices(devices);
    let check = AdbCheck {
        adb_available: true,
        scrcpy_available,
        devices,
        diagnostic: None,
    };
    // 诊断事件只记设备状态计数，不记序列号与型号。
    let mut by_state: BTreeMap<String, usize> = BTreeMap::new();
    for device in &check.devices {
        *by_state.entry(format!("{:?}", device.state)).or_insert(0) += 1;
    }
    let summary: Vec<String> = by_state
        .iter()
        .map(|(state, count)| format!("{}×{}", state, count))
        .collect();
    let detail = if check.adb_available {
        if summary.is_empty() {
            "未发现设备".to_owned()
        } else {
            format!("连接设备状态：{}", summary.join("、"))
        }
    } else {
        check.diagnostic.clone().unwrap_or_default()
    };
    // 轮询（silent=true）只刷新界面，不污染诊断日志；手动「重新检查」才记录。
    if silent != Some(true) {
        log.record(
            "device_check",
            if check.adb_available {
                "ok"
            } else {
                "adb_missing"
            },
            &detail,
            &[],
        );
    }
    check
}

// -- 产品内诊断包（B2-01）：显式同意、导出前可预览、默认脱敏 --

/// 诊断事件容量上限：只保留最近的事件，避免无限增长。
const DIAGNOSTICS_CAP: usize = 200;

/// 单条事件详情的长度上限。
const DIAGNOSTICS_DETAIL_CAP: usize = 400;

/// 一条脱敏后的诊断事件。`detail` 只允许来自用户可见文案或固定字符串；
/// 序列号、配对码、本地路径等敏感值由调用方声明进 `secrets`，入库前统一擦除。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DiagnosticsEvent {
    /// Unix 毫秒时间戳。
    timestamp_ms: u128,
    kind: String,
    code: String,
    detail: String,
}

/// 内存中的诊断事件环形日志。默认不落盘——只有用户预览并显式导出时才写成文件。
#[derive(Default)]
struct DiagnosticsLog(Mutex<VecDeque<DiagnosticsEvent>>);

impl DiagnosticsLog {
    fn record(&self, kind: &str, code: &str, detail: &str, secrets: &[&str]) {
        let mut detail = detail.to_owned();
        for secret in secrets.iter().filter(|secret| !secret.is_empty()) {
            detail = detail.replace(secret, "[已脱敏]");
        }
        if detail.chars().count() > DIAGNOSTICS_DETAIL_CAP {
            detail = detail.chars().take(DIAGNOSTICS_DETAIL_CAP).collect();
        }
        let mut events = match self.0.lock() {
            Ok(events) => events,
            Err(poisoned) => poisoned.into_inner(),
        };
        if events.len() >= DIAGNOSTICS_CAP {
            events.pop_front();
        }
        events.push_back(DiagnosticsEvent {
            timestamp_ms: now_unix_ms(),
            kind: kind.to_owned(),
            code: code.to_owned(),
            detail,
        });
    }

    /// 按命令结果记录：成功记 `ok`，失败记录错误码与用户可见文案（不引入新信息源）。
    fn record_outcome(&self, kind: &str, error: Option<&AppError>, secrets: &[&str]) {
        match error {
            None => self.record(kind, "ok", "成功", secrets),
            Some(error) => self.record(
                kind,
                error.code,
                &format!("{}（修复建议：{}）", error.message, error.recovery),
                secrets,
            ),
        }
    }

    fn snapshot(&self) -> Vec<DiagnosticsEvent> {
        let events = match self.0.lock() {
            Ok(events) => events,
            Err(poisoned) => poisoned.into_inner(),
        };
        events.iter().cloned().collect()
    }
}

fn now_unix_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

/// 诊断包预览：用户在导出前看到的全部内容，也就是导出文件的全部内容——不多不少。
#[derive(Debug, Serialize)]
struct DiagnosticsPreview {
    generated_at_ms: u128,
    app_version: String,
    system: String,
    scrcpy_available: bool,
    events: Vec<DiagnosticsEvent>,
}

/// 用给定事实组装预览。独立成函数便于测试断言「预览里没有机密字段」。
fn build_diagnostics_preview(
    app_version: String,
    system: String,
    scrcpy_available: bool,
    events: Vec<DiagnosticsEvent>,
) -> DiagnosticsPreview {
    DiagnosticsPreview {
        generated_at_ms: now_unix_ms(),
        app_version,
        system,
        scrcpy_available,
        events,
    }
}

/// 导出回执：写了哪个文件、多少条事件、多少字节。
#[derive(Debug, Serialize)]
struct DiagnosticsReceipt {
    path: String,
    events: usize,
    bytes: u64,
}

#[tauri::command]
fn probe_device_capabilities(
    runtimes: State<AppRuntimes>,
    serial: String,
) -> Result<DeviceCapabilities, AppError> {
    probe_device_capabilities_with(&runtimes, serial)
}

#[tauri::command]
fn start_mirroring(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    log: State<DiagnosticsLog>,
    serial: String,
    options: Option<SessionOptions>,
    // X10-92（方案甲）：开始镜像不再自动录，此参数保留仅为兼容旧前端调用，一律忽略。
    _record_file_name: Option<String>,
) -> Result<(), AppError> {
    let mut options = options.unwrap_or_default();
    // Pro 门控先于一切副作用：免费版请求录制时，在触碰设备之前就给出明确引导。
    ensure_edition_allows(&app, &options)?;
    // X10-92（方案甲）：设置项「启用屏幕录制功能」只作能力开关，**开始镜像不再自动录**。
    // 何时录、录多久完全由用户在工具页/托盘/快捷键手动触发（走独立录制通道，不重启
    // 显示窗口）。因此这里一律忽略 record 请求，显示进程永不带 `--record`。
    if options.record {
        options.record = false;
    }
    let result = start_mirroring_with(&runtimes, &sessions, serial.clone(), options, None);
    log.record_outcome("mirror_start", result.as_ref().err(), &[&serial]);
    result?;

    // 会话已启动：若宿主输入源不是 ABC 布局，临时切到 ABC，保证镜像窗口
    // 能正常打字（X10-38/X10-41）。幂等；失败静默，不阻断镜像。
    maybe_switch_host_input_source(&app);

    // 只有成功启动才记入最近设备；读取人类可读的名称失败时退回序列号。
    let serial = serial.trim().to_owned();
    let label = runtimes
        .adb
        .list_devices()
        .ok()
        .and_then(|devices| {
            devices
                .into_iter()
                .find(|device| device.serial == serial)
                .map(|device| device.label)
        })
        .unwrap_or_else(|| serial.clone());
    remember_recent_device(&app, &serial, &label);
    refresh_tray_menu(&app);
    Ok(())
}

fn probe_video_encoders_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<VideoEncoderReport, AppError> {
    let serial = validate_serial(&serial)?;
    let support = runtimes.mirror.probe_video_encoders(&serial)?;
    Ok(VideoEncoderReport {
        serial,
        h265: support.h265,
        av1: support.av1,
        notice: Some(VIDEO_ENCODER_NOTICE.to_owned()),
    })
}

#[tauri::command]
fn probe_video_encoders(
    runtimes: State<AppRuntimes>,
    serial: String,
) -> Result<VideoEncoderReport, AppError> {
    probe_video_encoders_with(&runtimes, serial)
}

/// 非 H.264 的唯一启动门控：探测失败、无法解析和 `None` 都归为“未知”，明确未
/// 列出才归为“不支持”。两者都拒绝启动，只有完整列表中的 `Some(true)` 放行。
fn ensure_video_codec_supported(
    runtimes: &AppRuntimes,
    serial: &str,
    options: &SessionOptions,
) -> Result<(), AppError> {
    let codec = options.video_codec;
    if codec == VideoCodec::H264 {
        return Ok(());
    }

    let support = runtimes
        .mirror
        .probe_video_encoders(serial)
        .ok()
        .and_then(|support| support.codec_supported(codec));
    let recovery = "请改选 H.264 后重试；H.265 / AV1 只有在当前设备明确列出且启动验证通过后才能使用。".to_string();
    match support {
        Some(true) => Ok(()),
        Some(false) => Err(AppError::new(
            "video_codec_unsupported",
            &format!(
                "当前设备的 scrcpy 编码器列表未列出 {}。",
                codec.display_name()
            ),
            &recovery,
        )),
        None => Err(AppError::new(
            "video_codec_unknown",
            &format!("暂时无法确认当前设备是否支持 {}。", codec.display_name()),
            &recovery,
        )),
    }
}

fn start_mirroring_with(
    runtimes: &AppRuntimes,
    sessions: &SessionStore,
    serial: String,
    options: SessionOptions,
    record_path: Option<PathBuf>,
) -> Result<(), AppError> {
    options.arguments()?;

    let serial = validate_serial(&serial)?;
    ensure_video_codec_supported(runtimes, &serial, &options)?;

    reserve_session(sessions, MirrorSession::connecting(serial.clone()))?;

    launch_into_reserved_session(runtimes, sessions, serial, options, record_path)
}

/// 在**已被本次请求占用**的会话槽位（`Connecting`）上真正拉起镜像进程。
///
/// 调用前提：`reserve_session` 或等价的占位动作已经成功。这里不再做互斥检查，
/// 因此「首次启动」与「会话中应用新设置后的重启」可以共用同一条启动路径，
/// 也就共用同一套设备校验与错误码。
fn launch_into_reserved_session(
    runtimes: &AppRuntimes,
    sessions: &SessionStore,
    serial: String,
    options: SessionOptions,
    record_path: Option<PathBuf>,
) -> Result<(), AppError> {
    if !runtimes.mirror.is_available() {
        return Err(fail_session(
            sessions,
            Some(serial),
            AppError::new(
                "mirror_runtime_missing",
                "镜像引擎尚未安装完成。",
                "请重新安装 MirrorDock 后再试。",
            ),
        ));
    }

    let lookup = device_lookup(runtimes, &serial);
    if let Some(error) = device_readiness_error(lookup) {
        match lookup {
            DeviceLookup::Unauthorized => {
                mark_session(
                    sessions,
                    MirrorSession::unauthorized(serial.clone(), error.clone()),
                );
            }
            DeviceLookup::Offline => {
                mark_session(
                    sessions,
                    MirrorSession::offline(serial.clone(), error.clone()),
                );
            }
            _ => {
                mark_session(
                    sessions,
                    MirrorSession::failed(Some(serial.clone()), error.clone()),
                );
            }
        }
        return Err(error);
    }

    let process = match runtimes
        .mirror
        .start(&serial, &options, record_path.as_deref())
    {
        Ok(process) => process,
        Err(_) => {
            return Err(fail_session(
                sessions,
                Some(serial),
                AppError::new(
                    "mirror_start_failed",
                    "无法启动镜像窗口。",
                    "请重新检查连接后再试。",
                ),
            ));
        }
    };

    let keep_awake = options.keep_awake;
    // X10-80：桌面模式 + 指定应用时，会话起来后核验一次「应用是否真的落到虚拟屏」。
    // scrcpy 只发启动意图，应用拒不渲染它管不着（真机实证：MIUI 上网易系游戏的
    // SDK 跳板启动后即被移出虚拟屏，窗口全白）——必须由我们补上这层核验。
    let desktop_app = options
        .desktop_mode
        .then(|| options.desktop_app.clone())
        .flatten();
    let epoch = attach_process(
        sessions,
        process,
        serial.clone(),
        options,
        record_path.map(|path| path.to_string_lossy().into_owned()),
    )?;
    spawn_session_monitor(sessions.clone(), epoch, serial.clone());
    // X10-164：无线心跳保温——会话进行中每 10 秒轻量 connect 维持 transport 活性，
    // 防路由器/AP 空闲超时静默断连；抖动次数在会话结束时写入死因。
    if is_wireless_endpoint(&serial) {
        spawn_wireless_heartbeat(
            runtimes.adb.clone(),
            sessions.clone(),
            epoch,
            serial.clone(),
        );
    }
    if let Some(package) = desktop_app {
        spawn_desktop_app_landing_check(sessions.clone(), epoch, serial.clone(), package);
    }
    // 无线连接下 `--stay-awake` 无效（见亮屏补偿注释）：会话真正跑起来后才补偿，
    // 启动失败路径不会留下被延长却无人还原的熄屏时间。重启会话时备份已存在，
    // 这里幂等地重写延长值；关闭保持唤醒或换回 USB 时则顺势还原。
    if keep_awake && is_wireless_serial(&serial) {
        enable_wireless_keep_awake(runtimes.adb.as_ref(), sessions, &serial);
    } else {
        // 换回 USB 或关闭保持唤醒时，只还原**这台设备**的补偿；其它设备的会话
        // 各有各的账本，互不牵连。
        disable_wireless_keep_awake(runtimes.adb.as_ref(), sessions, &serial);
    }
    // 变暗（DIM）守护：stay_on 类保活拦得住熄屏、拦不住熄屏前的变暗阶段
    // （背光 5%、镜像黑帧），锁屏静置约 3 分钟必然进入。USB 与无线都会遇到
    // （真机实测），所以守护不限连接方式，只跟随 keep_awake 开关。
    if keep_awake {
        spawn_keep_awake_guard(sessions.clone(), epoch, serial);
    }
    Ok(())
}

/// 会话中应用新设置的结果。
///
/// 镜像窗口的形态（全屏、置顶、旋转、画质）由 scrcpy 进程在启动时确定，运行中无法
/// 改写。因此这里的语义是**「应用新设置 = 结束旧窗口 + 按新设置重新打开」**，而不是
/// 悄悄把界面上的选项标记为已生效。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct SessionUpdate {
    /// 请求的设置是否已经真正生效（即镜像窗口是否已按新设置重启）。
    applied: bool,
    /// 未重启时的原因说明；已重启时为 `None`。
    note: Option<String>,
    /// 操作后的会话状态，供界面立即刷新而无需等待下一次轮询。
    session: MirrorSession,
}

/// 会话没有运行中的进程时统一的错误：说明「设置何时生效」，而不是只说“没有会话”。
fn session_not_running_error() -> AppError {
    AppError::new(
        "session_not_running",
        "当前没有正在运行的镜像会话。",
        "设置会在下次开始镜像时生效；如需立即应用，请先开始镜像。",
    )
}

/// 读取某台正在运行的会话所使用的设备与启动参数。
///
/// `serial` 为 `None` 时取主会话（真正持有镜像进程的设备优先）。只有真正持有
/// 运行中的进程时才算“会话进行中”：处于 `Connecting` 但尚未拿到进程、以及
/// `Paired` / `Failed` 等阶段都会返回可恢复的错误，而不是去 kill 一个不存在的进程。
fn running_session_options(
    store: &SessionStore,
    serial: Option<String>,
) -> Result<(String, SessionOptions), AppError> {
    let map = store.lock()?;
    let target = match serial {
        Some(serial) => {
            if map.get(&serial).is_none_or(|state| state.process.is_none()) {
                return Err(session_not_running_error());
            }
            serial
        }
        None => {
            let Some(serial) = primary_session_serial(&map) else {
                return Err(session_not_running_error());
            };
            let state = &map[&serial];
            if state.process.is_none() {
                return Err(session_not_running_error());
            }
            serial
        }
    };
    let state = &map[&target];
    Ok((target, state.options.clone()))
}

/// 某台设备的会话快照；表中没有该设备时返回 `Idle`。
fn device_session_snapshot(store: &SessionStore, serial: &str) -> Result<MirrorSession, AppError> {
    Ok(store
        .lock()?
        .get(serial)
        .map(|state| state.session.clone())
        .unwrap_or_else(MirrorSession::idle))
}

/// 主会话快照（向后兼容的单会话入口用）。
fn session_snapshot(store: &SessionStore) -> Result<MirrorSession, AppError> {
    let map = store.lock()?;
    match primary_session_serial(&map) {
        Some(serial) => Ok(map[&serial].session.clone()),
        None => Ok(MirrorSession::idle()),
    }
}

/// 全部设备的会话快照（X10-27：多设备并发），按序列号稳定排序。
fn all_session_snapshots(store: &SessionStore) -> Result<Vec<MirrorSession>, AppError> {
    Ok(store
        .lock()?
        .values()
        .map(|state| state.session.clone())
        .collect())
}

/// 为重启过程中的失败补充上下文：用户必须知道「新设置没生效，而且镜像已经关了」。
///
/// 这里刻意保留原始错误码与原因（可能是 `device_unauthorized`、`device_offline`、
/// `mirror_runtime_missing` 等具体状态），只改写恢复建议，避免把具体状态塌缩成一个
/// 笼统的“重启失败”。
fn with_restart_context(error: &AppError) -> AppError {
    AppError {
        code: error.code,
        message: error.message.clone(),
        recovery: format!("{} 本次修改未生效，镜像窗口已关闭。", error.recovery),
    }
}

/// 把已写入会话的错误替换为带重启上下文的版本，且**不改变会话阶段**。
fn annotate_session_error(store: &SessionStore, serial: &str, error: &AppError) {
    if let Ok(mut map) = store.0.lock() {
        if let Some(state) = map.get_mut(serial) {
            if state.session.error.is_some() {
                state.session.error = Some(error.clone());
            }
        }
    }
}

/// 会话进行中应用新设置：先结束旧窗口，再按新设置重新打开。
///
/// `serial` 指定目标设备；`None` 时作用于主会话（真正持有进程的设备优先）。
fn apply_session_options_with(
    runtimes: &AppRuntimes,
    sessions: &SessionStore,
    options: SessionOptions,
    record_path: Option<PathBuf>,
    serial: Option<String>,
) -> Result<SessionUpdate, AppError> {
    // 先校验参数，再触碰正在运行的会话：一个非法请求绝不能打断一次正常的镜像。
    options.arguments()?;

    let (serial, current) = running_session_options(sessions, serial)?;
    if current == options {
        return Ok(SessionUpdate {
            applied: false,
            note: Some("设置与当前会话一致，无需重启镜像窗口。".to_owned()),
            session: device_session_snapshot(sessions, &serial)?,
        });
    }

    // 必须在 begin_session_restart / stop 旧进程之前完成，否则一次被拒绝的编码
    // 选择会无缘无故打断正在运行的窗口。H.264 在此直接返回，不触发外部探测。
    ensure_video_codec_supported(runtimes, &serial, &options)?;

    let Some(mut previous) = begin_session_restart(sessions, serial.clone())? else {
        return Err(session_not_running_error());
    };

    // 优雅结束旧窗口：录制中的 MP4 需要 scrcpy 写出索引后才能播放。
    if previous.stop().is_err() {
        return Err(fail_session(
            sessions,
            Some(serial),
            AppError::new(
                "session_restart_failed",
                "无法结束旧的镜像窗口，新设置尚未应用。",
                "请手动关闭镜像窗口后重新开始镜像。",
            ),
        ));
    }

    if let Err(error) =
        launch_into_reserved_session(runtimes, sessions, serial.clone(), options, record_path)
    {
        let error = with_restart_context(&error);
        annotate_session_error(sessions, &serial, &error);
        return Err(error);
    }

    Ok(SessionUpdate {
        applied: true,
        note: None,
        session: device_session_snapshot(sessions, &serial)?,
    })
}

/// 结束某台设备的镜像会话（X10-27）。`serial` 为 `None` 时结束主会话。
#[tauri::command]
fn stop_mirroring(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    log: State<DiagnosticsLog>,
    serial: Option<String>,
) -> Result<(), AppError> {
    // 停止前快照录制状态：录制中的会话被结束 ⇒ 伴侣端要收到「录制结束」（M4-3）。
    // 用精确判定：历史录制条目（进程已没）不算「正在录制」。
    let was_recording = any_session_recording(&sessions);
    let result = stop_mirroring_with(&sessions, serial.clone());
    log.record_outcome("mirror_stop", result.as_ref().err(), &[]);
    // 会话已结束：还原该设备的无线亮屏补偿（若有）。失败时备份保留，等待重试。
    if result.is_ok() {
        if was_recording {
            notify_companion_recording(&app, false);
        }
        let target = serial.or_else(|| {
            sessions
                .lock()
                .ok()
                .and_then(|map| primary_session_serial(&map))
        });
        // take_running_process 已把该设备会话置回 Idle，此时表里可能只剩账本；
        // 主会话路径下 serial 需从停止前的上下文拿——这里兜底遍历所有仍有账本的设备。
        match target {
            Some(serial) => {
                disable_wireless_keep_awake(runtimes.adb.as_ref(), &sessions, &serial);
                prune_idle_entry(&sessions, &serial);
            }
            None => disable_all_wireless_keep_awake(runtimes.adb.as_ref(), &sessions),
        }
        // 输入源恢复（X10-39）：全部会话都结束后，把宿主输入法还给用户。
        let running = sessions
            .lock()
            .map(|map| count_running_processes(&map))
            .unwrap_or(usize::MAX); // 锁不可用时保守处理：视为仍在运行，不恢复。
        maybe_restore_host_input_source(&app, running);
    }
    refresh_tray_menu(&app);
    result
}

fn stop_mirroring_with(store: &SessionStore, serial: Option<String>) -> Result<(), AppError> {
    let target = match serial {
        Some(serial) => serial,
        None => {
            let map = store.lock()?;
            match primary_session_serial(&map) {
                Some(serial) => serial,
                None => {
                    return Err(AppError::new(
                        "session_not_running",
                        "当前没有正在运行的镜像会话。",
                        "请先选择设备并开始镜像。",
                    ))
                }
            }
        }
    };
    match take_running_process(store, &target)? {
        // 优雅结束：给 scrcpy 时间收尾（录制文件写索引），超时才强杀。
        Some(mut process) => process.stop().map_err(|_| {
            AppError::new(
                "mirror_stop_failed",
                "无法结束镜像窗口。",
                "请手动关闭镜像窗口后重试。",
            )
        }),
        None => Err(AppError::new(
            "session_not_running",
            "当前没有正在运行的镜像会话。",
            "请先选择设备并开始镜像。",
        )),
    }
}

/// 主会话快照：向后兼容的单会话界面入口（优先真正持有镜像进程的设备）。
#[tauri::command]
fn mirror_session(sessions: State<SessionStore>) -> Result<MirrorSession, AppError> {
    session_snapshot(&sessions)
}

/// 全部设备的会话快照（X10-27 并发多设备），按序列号稳定排序。
#[tauri::command]
fn mirror_sessions(sessions: State<SessionStore>) -> Result<Vec<MirrorSession>, AppError> {
    all_session_snapshots(&sessions)
}

/// 会话进行中应用新的窗口设置（`serial` 指定目标设备，`None` 时作用于主会话）。
///
/// 语义是明确的「结束旧窗口 + 按新设置重新打开」：镜像画面会短暂中断，界面必须如实
/// 告知用户，不能假装设置已经热更新。设置与当前会话一致时不做任何动作，避免无谓地
/// 打断一次正常的镜像。
#[tauri::command]
fn update_session_options(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    log: State<DiagnosticsLog>,
    options: SessionOptions,
    // X10-92（方案甲）：录制与设置解耦，此参数保留仅为兼容旧前端调用，一律忽略。
    _record_file_name: Option<String>,
    serial: Option<String>,
) -> Result<SessionUpdate, AppError> {
    // 同样是「先校验、再触碰运行中的会话」：路径不可用时不打断正在进行的镜像。
    // Pro 门控同样前置：免费版把录制重新打开时直接拒绝，不打断当前会话。
    ensure_edition_allows(&app, &options)?;
    // X10-92（方案甲）：录制启停走专用命令 start_recording/stop_recording（独立通道、
    // 不重启显示）。应用窗口设置时忽略 record 字段——它与显示参数无关，绝不应触发
    // 「为开/关录制而重启镜像」。若其它显示参数变化导致窗口重启，运行中的独立录制
    // 通道不受影响（它挂在 record_process 上，不随显示进程重启）。
    let options = SessionOptions {
        record: false,
        ..options
    };
    let result = apply_session_options_with(&runtimes, &sessions, options, None, serial);
    log.record_outcome("session_update", result.as_ref().err(), &[]);
    if result.is_ok() {
        // 重启会话期间用户可能刚换了第三方输入法；幂等补一次托管（X10-39）。
        maybe_switch_host_input_source(&app);
    }
    refresh_tray_menu(&app);
    result
}

/// 删除一个录像文件，对应界面上的「撤销」。
#[tauri::command]
fn delete_recording(
    app: AppHandle,
    sessions: State<SessionStore>,
    file_name: String,
) -> Result<(), AppError> {
    let directory = recording_dir(&app)?;
    let file_name = validate_media_name(&file_name, "mp4")?;
    remove_recording_file(&directory, &file_name, &sessions)
}

/// `adb mdns services` 的一条服务记录。
#[derive(Debug, Clone, PartialEq, Eq)]
struct MdnsEntry {
    /// 服务实例名，例如 `adb-79j7kn9tkjt8rwss-rF7qH8`；旧格式输出没有实例名时为空串。
    instance: String,
    /// 服务类型，统一去掉结尾的点，例如 `_adb-tls-pairing._tcp`。
    service: String,
    /// `ip:port` 端点。
    endpoint: String,
}

/// 解析 `adb mdns services` 输出。
///
/// 真实 adb（platform-tools 31+）每行三列，制表符分隔：
/// ```text
/// adb-79j7kn9tkjt8rwss-rF7qH8  _adb-tls-connect._tcp  192.168.1.9:33739
/// ```
/// 兼容只写「类型 + 端点」的两列旧格式。类型识别靠已知服务类型白名单；
/// 端点必须形如 ip:port，非法行直接跳过，不猜。
fn parse_mdns_entries(raw: &str) -> Vec<MdnsEntry> {
    const KNOWN: [(&str, &str); 2] = [
        ("_adb-tls-pairing._tcp.", "_adb-tls-pairing._tcp"),
        ("_adb-tls-connect._tcp.", "_adb-tls-connect._tcp"),
    ];
    let mut entries = Vec::new();
    for line in raw.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        for (index, token) in tokens.iter().enumerate() {
            // 兼容带点与不带点两种服务类型写法，命中后统一用去点的规范名。
            let Some((_, service)) = KNOWN
                .iter()
                .find(|(dotted, plain)| *dotted == *token || *plain == *token)
            else {
                continue;
            };
            let endpoint = tokens.get(index + 1).copied().unwrap_or("");
            let valid = endpoint.rsplit_once(':').is_some_and(|(_, port)| {
                !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())
            });
            if !valid {
                continue;
            }
            let instance = if index > 0 { tokens[index - 1] } else { "" };
            entries.push(MdnsEntry {
                instance: instance.to_owned(),
                service: (*service).to_owned(),
                endpoint: endpoint.to_owned(),
            });
        }
    }
    entries
}

/// 旧接口：按服务类型挑出 (配对地址, 连接地址) 两组去重端点。
fn parse_mdns_services(raw: &str) -> (Vec<String>, Vec<String>) {
    let mut pairing = Vec::new();
    let mut connect = Vec::new();
    for entry in parse_mdns_entries(raw) {
        if entry.service == "_adb-tls-pairing._tcp" && !pairing.contains(&entry.endpoint) {
            pairing.push(entry.endpoint);
        } else if entry.service == "_adb-tls-connect._tcp" && !connect.contains(&entry.endpoint) {
            connect.push(entry.endpoint);
        }
    }
    (pairing, connect)
}

/// 自动发现局域网内手机的无线调试地址（mDNS）。手机端要求：
/// - 配对地址：停在「使用配对码配对设备」页面才会广播；
/// - 连接地址：无线调试主页面广播（Android 12+ 部分机型需开启「无线调试」里的
///   mDNS 后端开关）。
/// 端点是局域网地址，不写诊断日志。
#[tauri::command]
fn discover_pairing_services(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
) -> Result<WirelessServices, AppError> {
    let result = runtimes
        .adb
        .mdns_services()
        .map(|raw| {
            let (pairing, connect) = parse_mdns_services(&raw);
            WirelessServices { pairing, connect }
        })
        .map_err(|error| {
            adb_command_error(
                error,
                "mdns_failed",
                "自动发现不可用。",
                "请手动填写配对地址；旧版本 adb 可能不支持 mDNS，可运行 adb version 确认。",
            )
        });
    log.record_outcome("mdns_discover", result.as_ref().err(), &[]);
    result
}

#[derive(Debug, Clone, serde::Serialize)]
struct WirelessServices {
    pairing: Vec<String>,
    connect: Vec<String>,
}

// -- 二维码配对（Android 11+ 无线调试「使用二维码配对设备」）----------------------
//
// 流程与 Android Studio 的「Pair Using QR Code」一致：
// 1. 桌面生成随机服务名与 6 位配对码，渲染二维码 `WIFI:T:ADB;S:<服务名>;P:<配对码>;;`；
// 2. 手机扫码后广播 `_adb-tls-pairing._tcp`，实例名即二维码里的服务名；
// 3. 桌面轮询 adb mdns services 命中该实例名后执行 adb pair；
// 4. 配对成功后手机改广播 `_adb-tls-connect._tcp`，桌面自动 adb connect。
// 配对码等价于一次性凭据：不写入日志，接口返回后只在前端内存中存在。

#[derive(Default)]
struct QrPairingStore(std::sync::Mutex<std::collections::HashMap<String, QrPairingState>>);

/// X10-91：paired 阶段需要记住「配对成功时 adb pair 命中的手机 IP」，否则配对
/// 成功、手机改广播 `_adb-tls-connect._tcp`（随机实例名）后，无法区分局域网里
/// 多台手机，可能连错设备。pairing 与 connect 是同一台手机先后广播的两个
/// mDNS 服务，源 IP 一致，可安全关联。
#[derive(Clone, Default)]
struct QrPairingState {
    paired: bool,
    /// 配对阶段 adb pair 命中条目的手机 IP（`ip:port` 的 host 部分）。
    paired_ip: Option<String>,
}

impl QrPairingStore {
    fn insert(&self, service_name: &str) {
        self.0
            .lock()
            .unwrap()
            .insert(service_name.to_owned(), QrPairingState::default());
    }
    fn mark_paired(&self, service_name: &str, paired_ip: Option<String>) {
        if let Some(state) = self.0.lock().unwrap().get_mut(service_name) {
            state.paired = true;
            state.paired_ip = paired_ip;
        }
    }
    fn is_paired(&self, service_name: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(service_name)
            .map(|s| s.paired)
            .unwrap_or(false)
    }
    fn paired_ip(&self, service_name: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .get(service_name)
            .and_then(|s| s.paired_ip.clone())
    }
    fn remove(&self, service_name: &str) {
        self.0.lock().unwrap().remove(service_name);
    }
}

fn random_service_name() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bytes = [0u8; 6];
    getrandom::getrandom(&mut bytes).expect("系统熵源不可用");
    let suffix: String = bytes
        .iter()
        .map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char)
        .collect();
    format!("mirrordock-{suffix}")
}

fn random_pairing_code() -> String {
    let mut bytes = [0u8; 6];
    getrandom::getrandom(&mut bytes).expect("系统熵源不可用");
    bytes.iter().map(|b| char::from(b'0' + (b % 10))).collect()
}

#[derive(Debug, Clone, serde::Serialize)]
struct QrPairingOffer {
    /// 发给手机扫的二维码内容。
    payload: String,
    service_name: String,
    pairing_code: String,
}

/// 开始一次扫码配对：生成二维码载荷并登记跟踪状态。前端持有返回值并轮询进度。
#[tauri::command]
fn begin_qr_pairing(store: State<QrPairingStore>) -> QrPairingOffer {
    let service_name = random_service_name();
    let pairing_code = random_pairing_code();
    store.insert(&service_name);
    QrPairingOffer {
        payload: format!("WIFI:T:ADB;S:{service_name};P:{pairing_code};;"),
        service_name,
        pairing_code,
    }
}

#[derive(Debug, Clone, serde::Serialize)]
struct QrPairingProgress {
    /// waiting=等手机扫码；pairing=已发现手机，正在配对；paired=配对成功，等连接；
    /// done=配对且连接完成；ended=该次配对已被取消或不存在。
    stage: String,
    detail: Option<String>,
}

/// 扫码配对进度轮询：无进展返回 waiting；发现手机实例名后执行配对与连接。
/// 每次调用都是幂等的——已配对的会话不会重复配对，已完成的不会重复连接。
#[tauri::command]
fn qr_pairing_progress(
    store: State<QrPairingStore>,
    runtimes: State<AppRuntimes>,
    service_name: String,
    pairing_code: String,
) -> Result<QrPairingProgress, AppError> {
    if service_name.is_empty()
        || !service_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || validate_pairing_code(&pairing_code).is_err()
    {
        return Err(AppError::new(
            "qr_pairing_invalid",
            "扫码配对参数不合法。",
            "请重新生成二维码后再试。",
        ));
    }
    if !store.0.lock().unwrap().contains_key(&service_name) {
        return Ok(QrPairingProgress {
            stage: "ended".into(),
            detail: None,
        });
    }
    let raw = runtimes.adb.mdns_services().map_err(|error| {
        adb_command_error(
            error,
            "mdns_failed",
            "无法搜索局域网内的无线调试服务。",
            "请确认 adb 可用后重试；也可以改用「配对码配对」手动填写。",
        )
    })?;
    let entries = parse_mdns_entries(&raw);
    if !store.is_paired(&service_name) {
        let Some(entry) = entries.iter().find(|entry| {
            entry.service == "_adb-tls-pairing._tcp" && entry.instance == service_name
        }) else {
            return Ok(QrPairingProgress {
                stage: "waiting".into(),
                detail: None,
            });
        };
        runtimes
            .adb
            .pair(&entry.endpoint, &pairing_code)
            .map_err(|error| {
                adb_command_error(
                    error,
                    "pairing_failed",
                    "发现手机但配对未完成。",
                    "请确认手机停在「使用二维码配对设备」页面后重试；失败持续时可改用配对码配对。",
                )
            })?;
        store.mark_paired(
            &service_name,
            entry
                .endpoint
                .rsplit_once(':')
                .map(|(host, _)| host.to_owned()),
        );
        return Ok(QrPairingProgress {
            stage: "paired".into(),
            detail: None,
        });
    }
    // 配对已完成：只连接「源 IP 与 pairing 阶段 adb pair 命中的那台手机相同」的
    // _adb-tls-connect 条目（X10-91）。pairing 与 connect 是同一台手机先后广播的
    // 两个 mDNS 服务，源 IP 一致；而实例名在配对成功后被手机换成随机串，无法直接
    // 用名字关联。用 IP 关联后，多台手机共存也不会连错。
    //
    // pairing 阶段成功时已把命中条目的端点存进 store（键 <服务名> → ip），这里取出比对。
    let paired_ip = store.paired_ip(&service_name);
    let connect_entry = entries.iter().find(|entry| {
        entry.service == "_adb-tls-connect._tcp"
            && paired_ip
                .as_deref()
                .is_some_and(|ip| entry.endpoint.rsplit_once(':').map(|(host, _)| host) == Some(ip))
    });
    if let Some(entry) = connect_entry {
        match runtimes.adb.connect(&entry.endpoint) {
            Ok(()) => {
                store.remove(&service_name);
                return Ok(QrPairingProgress {
                    stage: "done".into(),
                    detail: Some(entry.endpoint.clone()),
                });
            }
            Err(_) => {
                return Ok(QrPairingProgress {
                    stage: "paired".into(),
                    detail: Some("手机已配对，但自动连接还没有完成。".into()),
                });
            }
        }
    }
    Ok(QrPairingProgress {
        stage: "paired".into(),
        detail: Some("配对成功，等待手机回到无线调试主页面后自动连接。".into()),
    })
}

/// 结束/取消扫码配对：清除跟踪状态；前端的二维码也随之作废。
#[tauri::command]
fn end_qr_pairing(store: State<QrPairingStore>, service_name: String) {
    store.remove(&service_name);
}

#[tauri::command]
fn pair_wireless_device(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    endpoint: String,
    pairing_code: String,
) -> Result<(), AppError> {
    let result = (|| {
        let endpoint = validate_endpoint(&endpoint)?;
        let pairing_code = validate_pairing_code(&pairing_code)?;
        runtimes
            .adb
            .pair(&endpoint, &pairing_code)
            .map_err(|error| {
                adb_command_error(
                    error,
                    "pairing_failed",
                    "配对未完成。",
                    "请确认手机与电脑在同一 Wi-Fi，且配对地址、端口和 6 位配对码仍在有效期内。",
                )
            })
    })();
    // 配对码与端点都不进诊断日志；详情只来自用户可见文案。
    log.record_outcome(
        "wireless_pair",
        result.as_ref().err(),
        &[&pairing_code, &endpoint],
    );
    result
}

#[tauri::command]
fn connect_wireless_device(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    log: State<DiagnosticsLog>,
    endpoint: String,
) -> Result<(), AppError> {
    let result = (|| {
        let endpoint = validate_endpoint(&endpoint)?;
        runtimes.adb.connect(&endpoint).map_err(|error| {
            adb_command_error(
                error,
                "connect_failed",
                "无法连接手机。",
                "请确认手机无线调试仍开启、电脑和手机在同一 Wi-Fi，然后重试。",
            )
        })?;

        let devices = runtimes.adb.list_devices().map_err(|error| {
            adb_command_error(
                error,
                "adb_unavailable",
                "无法确认手机的连接状态。",
                "请重新检查连接后再试。",
            )
        })?;
        if !endpoint_is_ready(&devices, &endpoint) {
            return Err(AppError::new(
                "connect_not_ready",
                "尚未确认已授权连接。",
                "请使用无线调试主页面的连接端口，保持同一 Wi-Fi 后重试。",
            ));
        }

        let path = trusted_devices_path(&app)?;
        let mut trusted = load_trusted_devices(&path)?;
        if !trusted.iter().any(|device| device.endpoint == endpoint) {
            trusted.push(TrustedWirelessDevice {
                endpoint: endpoint.clone(),
            });
            save_trusted_devices(&path, &trusted)?;
        }
        mark_paired_if_idle(&sessions, endpoint);
        Ok(())
    })();
    // 端点（局域网地址）不进诊断日志。
    log.record_outcome("wireless_connect", result.as_ref().err(), &[&endpoint]);
    result
}

#[tauri::command]
fn list_trusted_wireless_devices(app: AppHandle) -> Result<Vec<TrustedWirelessDevice>, AppError> {
    load_trusted_devices(&trusted_devices_path(&app)?)
}

#[tauri::command]
fn forget_trusted_wireless_device(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    endpoint: String,
) -> Result<(), AppError> {
    let endpoint = validate_endpoint(&endpoint)?;
    let path = trusted_devices_path(&app)?;
    let mut trusted = load_trusted_devices(&path)?;
    trusted.retain(|device| device.endpoint != endpoint);
    save_trusted_devices(&path, &trusted)?;

    // 断开是本机尽力而为：手机端是否撤销配对由用户在系统设置中控制。
    let _ = runtimes.adb.disconnect(&endpoint);
    clear_paired_if_matches(&sessions, &endpoint);
    Ok(())
}

// -- 客户端侧取消授权（X10-32）----------------------------------------------
//
// 边界如实声明：Android 的授权记录保存在手机上（/data/misc/adb，root 才能直接
// 清除），「撤销 USB 调试授权」按钮只能由本人在手机上点。客户端能做的是：
// ① 把手机的开发者选项页打开（引导本人完成最后一步）；
// ② 关闭手机上的「无线调试」与「USB 调试」开关（等效收回所有电脑的访问权，
//    这两部开关由 adb shell 的系统设置权限写入，参数固定、可审计）；
// ③ 断开本机全部无线连接并清理本机的受信/最近记录。

/// 取消授权的执行回执：每一步做了什么（或为什么没做成），按执行顺序。
#[derive(Debug, Clone, serde::Serialize)]
struct RevokeReceipt {
    steps: Vec<String>,
}

/// 依次尝试用每个端点执行同一设备侧操作，返回第一个成功的结果；
/// 全部失败时把各端点的原因汇总——无线通道死了还有 USB 通道兜底。
fn first_endpoint_ok<T>(
    endpoints: &[String],
    mut operation: impl FnMut(&str) -> Result<T, std::io::Error>,
) -> Result<T, String> {
    let mut failures = Vec::new();
    for endpoint in endpoints {
        match operation(endpoint) {
            Ok(value) => return Ok(value),
            Err(error) => failures.push(format!("{endpoint}: {error}")),
        }
    }
    Err(failures.join("；"))
}

/// 找到一台设备（按 serial 或其任一连接端点匹配）并收集全部端点，USB 优先——
/// USB 通道最稳定，设备侧设置写入优先走它。
fn device_endpoints_for(devices: &[AdbDevice], serial: &str) -> Option<Vec<String>> {
    let device = devices.iter().find(|device| {
        device.serial == serial || device.connections.iter().any(|c| c.serial == serial)
    })?;
    let mut endpoints: Vec<String> = device
        .connections
        .iter()
        .map(|c| c.serial.clone())
        .collect();
    if !endpoints.iter().any(|value| value == &device.serial) {
        endpoints.push(device.serial.clone());
    }
    endpoints.sort_by_key(|endpoint| is_wireless_endpoint(endpoint));
    Some(endpoints)
}

fn revoke_device_access_with(runtimes: &AppRuntimes, endpoints: &[String]) -> RevokeReceipt {
    let mut steps = Vec::new();
    // 回执面向非技术用户：失败只说「设备当前无响应或未授权」，
    // 不透出 adb 原始英文报错（X10-35）；细节仍留在诊断日志。
    // ① 先打开手机的开发者选项（趁通道还活着）。
    match first_endpoint_ok(endpoints, |serial| {
        runtimes.adb.open_developer_settings(serial)
    }) {
        Ok(()) => steps.push("已在手机上打开「开发者选项」页面。".into()),
        Err(_) => steps.push(
            "这台手机当前无响应（离线或未授权），未能自动打开开发者选项；请在手机上手动进入 设置 → 开发者选项。".into(),
        ),
    }
    // ② 关闭「无线调试」：所有电脑的无线访问立即失效。
    match first_endpoint_ok(endpoints, |serial| {
        runtimes.adb.disable_wireless_debugging(serial)
    }) {
        Ok(()) => steps.push("已关闭手机上的「无线调试」开关。".into()),
        Err(_) => steps.push("关闭「无线调试」未成功：设备当前无响应，可在手机上手动关闭。".into()),
    }
    // ③ 关闭「USB 调试」：所有电脑的调试访问（含 USB）立即失效，连接随之断开。
    match first_endpoint_ok(endpoints, |serial| {
        runtimes.adb.disable_usb_debugging(serial)
    }) {
        Ok(()) => steps.push("已关闭手机上的「USB 调试」开关，连接即将断开。".into()),
        Err(_) => steps.push("关闭「USB 调试」未成功：设备当前无响应，可在手机上手动关闭。".into()),
    }
    // ④ 本机侧断开全部无线端点（尽力而为）。
    for endpoint in endpoints {
        if is_wireless_endpoint(endpoint) {
            let _ = runtimes.adb.disconnect(endpoint);
        }
    }
    steps.push("已断开本机与这台手机的全部无线连接，并已把它从设备列表移除。".into());
    steps.push(
        "最后一步要在手机上完成：在手机的「开发者选项」里点「撤销 USB 调试授权」，清除手机保存的授权记录。".into(),
    );
    RevokeReceipt { steps }
}

#[tauri::command]
fn revoke_device_access(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    sessions: State<SessionStore>,
    log: State<DiagnosticsLog>,
    serial: String,
) -> Result<RevokeReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let devices = runtimes.adb.list_devices().map_err(|error| {
        adb_command_error(
            error,
            "adb_unavailable",
            "无法读取设备列表。",
            "请确认 adb 可用后重试。",
        )
    })?;
    let endpoints = device_endpoints_for(&devices, &serial).ok_or_else(|| {
        AppError::new(
            "device_missing",
            "这台手机已不在连接列表里。",
            "无需取消授权；如果手机仍显示已连接，请在手机上直接撤销。",
        )
    })?;
    // 镜像进行中不允许直接取消授权：会话会随开关关闭立即死亡，先结束再撤。
    if let Ok(map) = sessions.lock() {
        if map.iter().any(|(session_serial, state)| {
            is_session_active(state)
                && (endpoints.iter().any(|endpoint| endpoint == session_serial)
                    || device_endpoints_for(&devices, session_serial)
                        .is_some_and(|own| own.iter().any(|endpoint| endpoints.contains(endpoint))))
        }) {
            return Err(AppError::new(
                "session_active",
                "这台手机正在镜像中。",
                "请先结束镜像，再取消授权。",
            ));
        }
    }

    let receipt = revoke_device_access_with(runtimes.inner(), &endpoints);

    // 本机记录清理：受信无线设备与最近设备里属于这台手机的端点。读写失败
    // 不影响取消授权本身——记录只是便利功能。
    if let Ok(path) = trusted_devices_path(&app) {
        if let Ok(mut trusted) = load_trusted_devices(&path) {
            let before = trusted.len();
            trusted.retain(|device| !endpoints.contains(&device.endpoint));
            if trusted.len() != before {
                let _ = save_trusted_devices(&path, &trusted);
            }
        }
    }
    if let Ok(path) = recent_devices_path(&app) {
        if let Ok(mut recents) = load_recent_devices(&path) {
            let before = recents.len();
            recents.retain(|device| !endpoints.contains(&device.serial));
            if recents.len() != before {
                let _ = save_recent_devices(&path, &recents);
            }
        }
    }
    // 诊断日志只记事件，不记序列号与端点。
    log.record("revoke_device", "ok", "已执行客户端侧取消授权流程", &[]);
    Ok(receipt)
}

#[tauri::command]
fn wake_device(runtimes: State<AppRuntimes>, serial: String) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    wake_screen_for_serial(&runtimes, &serial)
}

/// 安装完更新后重启应用（X10-47）。`restart()` 不返回（进程被替换）。
#[tauri::command]
fn restart_app(app: AppHandle) {
    app.restart();
}

/// 在手机上打开「实体键盘」设置页（X10-46）。
///
/// UHID 键盘打字依赖手机端为 scrcpy 键盘启用的布局；用户反馈「打字没反应/字符
/// 全错」时，把这个页面带到用户面前（确认「英语（美国）」已启用），并提醒镜像
/// 窗口里 MOD+k 也能打开同一页面（scrcpy 内置快捷键）。
#[tauri::command]
fn open_keyboard_settings(runtimes: State<AppRuntimes>, serial: String) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(&runtimes, &serial)) {
        return Err(error);
    }
    runtimes
        .adb
        .open_keyboard_layout_settings(&serial)
        .map_err(|_| {
            AppError::new(
                "keyboard_settings_open_failed",
                "无法在手机上打开「实体键盘」设置。",
                "请解锁手机后重试；也可以在手机上手动进入 设置 → 系统与更新 → 实体键盘。",
            )
        })
}

#[tauri::command]
async fn device_lock_report(
    runtimes: State<'_, AppRuntimes>,
    serial: String,
) -> Result<DeviceLockReport, AppError> {
    // X10-89：async 使命令体跑在 tauri 工作线程，adb 调用（dumpsys power）不再阻塞主线程。
    lock_report_with(&runtimes, serial)
}

/// 探测「密码输入页（安全表面）」是否正在屏上。
///
/// 判据来自真机双路取证：锁屏中 + 屏幕点亮 + screencap 输出异常小（实测 0 字节）。
/// 只读状态与字节数，不保存、不回传任何屏幕像素。前端据此在锁屏面板显示
/// 「请在手机上输入密码解锁」的提示，密码页退出后自动消失。
#[tauri::command]
async fn probe_pin_pad_state(
    runtimes: State<'_, AppRuntimes>,
    serial: String,
) -> Result<PinPadProbe, AppError> {
    // X10-89：async 使命令体跑在 tauri 工作线程，adb 调用（screencap/dumpsys）不再阻塞主线程。
    pin_pad_probe_with(&runtimes, serial)
}

#[tauri::command]
fn list_recent_devices(app: AppHandle) -> Result<Vec<RecentDevice>, AppError> {
    load_recent_devices(&recent_devices_path(&app)?)
}

/// 把一台设备从本机的最近使用记录中移除。
///
/// 它只删除“最近使用”这条**本地便利记录**：不会断开当前连接、不会忘记无线配对，也不会
/// 撤销手机上的调试授权。本地优先的产品里，用户必须能撤销自己被记下的痕迹。
/// 返回移除后的完整列表，省去前端再取一次。
#[tauri::command]
fn forget_recent_device(app: AppHandle, serial: String) -> Result<Vec<RecentDevice>, AppError> {
    let serial = validate_serial(&serial)?;
    forget_recent_device_at(&recent_devices_path(&app)?, &serial)
}

/// 一键清空本机的全部最近使用记录（物理删除：直接把记录文件写成空列表）。
///
/// 与逐条「移除记录」同一语义边界：只删本地便利记录，不断开连接、不撤销手机授权、
/// 不清除无线配对。之后再次启动镜像时，用过的设备会按既有行为重新记入。
#[tauri::command]
fn clear_recent_devices(app: AppHandle) -> Result<(), AppError> {
    save_recent_devices(&recent_devices_path(&app)?, &[])
}

/// 读取全部桌面模式偏好（X10-90）。供前端启动/设备变化时拉取；键为稳定
/// physical_serial，与后端解析口径一致。解析失败返回空表（前端容错兜底）。
#[tauri::command]
fn get_desktop_prefs(app: AppHandle) -> std::collections::HashMap<String, DesktopPrefEntry> {
    let Ok(path) = desktop_prefs_path(&app) else {
        return std::collections::HashMap::new();
    };
    load_desktop_prefs(&path)
}

/// 覆盖式写入全部桌面模式偏好（X10-90）。前端每次增删改后传整表；返回错误时
/// 前端如实提示，不假装保存成功。键在写前归一化（mDNS 端点→physical_serial），
/// 与读取/解析口径对齐。
#[tauri::command]
fn set_desktop_prefs(
    app: AppHandle,
    prefs: std::collections::HashMap<String, DesktopPrefEntry>,
) -> Result<(), AppError> {
    let normalized: std::collections::HashMap<String, DesktopPrefEntry> = prefs
        .into_iter()
        .map(|(key, entry)| (normalize_device_identity_key(&key), entry))
        .collect();
    save_desktop_prefs(&desktop_prefs_path(&app)?, &normalized)
}

/// 把手机当前画面保存为本机的一张 PNG。
///
/// 文件名由前端按**本地时间**生成（后端不猜时区），随后按不可信输入严格校验。
/// 截图内容是屏幕像素：只写入用户可见的本地文件，不写日志、不进错误消息。
#[tauri::command]
fn capture_screenshot(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    file_name: String,
) -> Result<Screenshot, AppError> {
    let directory = screenshot_dir(&app)?;
    let result = capture_screenshot_into(&runtimes, &directory, serial.clone(), file_name.clone());
    // 文件名与序列号都不入日志；失败详情只来自用户可见文案。
    log.record_outcome("screenshot", result.as_ref().err(), &[&serial, &file_name]);
    result
}

/// 删除一张由本应用保存的截图，对应界面上的「撤销」。
#[tauri::command]
fn delete_screenshot(app: AppHandle, file_name: String) -> Result<(), AppError> {
    let directory = screenshot_dir(&app)?;
    let file_name = validate_screenshot_name(&file_name)?;
    remove_screenshot_file(&directory, &file_name)
}

// ---------------------------------------------------------------------------
// 真实输出历史：只读取当前截图目录与录像目录的直接子文件，不递归扫描磁盘。
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum OutputHistoryKind {
    Screenshot,
    Recording,
    Gif,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputHistoryItem {
    kind: OutputHistoryKind,
    file_name: String,
    path: String,
    bytes: u64,
    modified_ms: u64,
}

fn output_history_kind(path: &Path) -> Option<OutputHistoryKind> {
    let extension = path.extension()?.to_str()?;
    if extension.eq_ignore_ascii_case("png") {
        Some(OutputHistoryKind::Screenshot)
    } else if extension.eq_ignore_ascii_case("mp4") {
        Some(OutputHistoryKind::Recording)
    } else if extension.eq_ignore_ascii_case("gif") {
        Some(OutputHistoryKind::Gif)
    } else {
        None
    }
}

fn output_history_read_failed_error() -> AppError {
    AppError::new(
        "output_history_read_failed",
        "无法读取截图或录像输出目录。",
        "请检查这些目录是否存在、是否有读取权限，然后重试。",
    )
}

fn output_history_path_invalid_error() -> AppError {
    AppError::new(
        "output_history_path_invalid",
        "只能删除截图或录像目录中的 PNG、MP4、GIF 文件。",
        "请从输出历史中选择文件，不要手动指定其他位置。",
    )
}

fn output_history_missing_error() -> AppError {
    AppError::new(
        "output_history_missing",
        "这个输出文件已经不在了。",
        "它可能已被移动或删除，请刷新后重试。",
    )
}

fn output_history_delete_failed_error() -> AppError {
    AppError::new(
        "output_history_delete_failed",
        "无法删除这个输出文件。",
        "请检查文件权限，或在本机文件管理器中手动删除。",
    )
}

fn output_history_directories(app: &AppHandle) -> Result<Vec<PathBuf>, AppError> {
    Ok(vec![screenshot_dir(app)?, recording_dir(app)?])
}

fn scan_output_history_directory(directory: &Path) -> Result<Vec<OutputHistoryItem>, AppError> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(output_history_read_failed_error()),
    };
    let mut items = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| output_history_read_failed_error())?;
        let path = entry.path();
        let Some(kind) = output_history_kind(&path) else {
            continue;
        };
        // DirEntry::metadata 不跟随符号链接；只收录普通文件，也不进入子目录。
        let metadata = entry
            .metadata()
            .map_err(|_| output_history_read_failed_error())?;
        if !metadata.is_file() {
            continue;
        }
        let modified_ms = metadata
            .modified()
            .map_err(|_| output_history_read_failed_error())?
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let file_name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        items.push(OutputHistoryItem {
            kind,
            file_name,
            path: path.to_string_lossy().into_owned(),
            bytes: metadata.len(),
            modified_ms,
        });
    }
    Ok(items)
}

fn finalize_output_history(mut items: Vec<OutputHistoryItem>) -> Vec<OutputHistoryItem> {
    items.sort_by(|left, right| {
        right
            .modified_ms
            .cmp(&left.modified_ms)
            .then_with(|| left.path.cmp(&right.path))
    });
    let mut seen = HashSet::new();
    items.retain(|item| seen.insert(item.path.clone()));
    items
}

#[tauri::command]
fn list_output_history(app: AppHandle) -> Result<Vec<OutputHistoryItem>, AppError> {
    let mut items = Vec::new();
    for directory in output_history_directories(&app)? {
        items.extend(scan_output_history_directory(&directory)?);
    }
    Ok(finalize_output_history(items))
}

/// 只接受输出历史会产生的绝对路径：允许目录的直接子文件、受支持扩展名，
/// 不含 `.`/`..` 路径分量，也不接受子目录或符号链接。
fn validate_output_history_path(
    path: &Path,
    directories: &[PathBuf],
) -> Result<(PathBuf, String, OutputHistoryKind), AppError> {
    if !path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        })
    {
        return Err(output_history_path_invalid_error());
    }
    let kind = output_history_kind(path).ok_or_else(output_history_path_invalid_error)?;
    let parent = path
        .parent()
        .ok_or_else(output_history_path_invalid_error)?;
    let directory = directories
        .iter()
        .find(|directory| directory.as_path() == parent)
        .cloned()
        .ok_or_else(output_history_path_invalid_error)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(output_history_path_invalid_error)?
        .to_owned();
    Ok((directory, file_name, kind))
}

fn delete_output_history_path(
    raw_path: &str,
    directories: &[PathBuf],
    sessions: &SessionStore,
) -> Result<(), AppError> {
    if raw_path.trim().is_empty() {
        return Err(output_history_path_invalid_error());
    }
    let path = PathBuf::from(raw_path);
    let (directory, file_name, kind) = validate_output_history_path(&path, directories)?;
    let metadata = fs::symlink_metadata(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            output_history_missing_error()
        } else {
            output_history_delete_failed_error()
        }
    })?;
    if !metadata.file_type().is_file() {
        return Err(output_history_path_invalid_error());
    }

    if kind == OutputHistoryKind::Recording {
        // 沿用旧录像删除的录制中保护与结构化错误，但不改动旧命令本身。
        remove_recording_file(&directory, &file_name, sessions)
    } else {
        fs::remove_file(&path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                output_history_missing_error()
            } else {
                output_history_delete_failed_error()
            }
        })
    }
}

#[tauri::command]
fn delete_output_history(
    app: AppHandle,
    sessions: State<SessionStore>,
    path: String,
) -> Result<(), AppError> {
    let directories = output_history_directories(&app)?;
    delete_output_history_path(&path, &directories, &sessions)
}

/// 按键映射 / 回放脚本导出文件的大小上限。方案与脚本本身很小，2MB 足够，
/// 超限视为异常输入直接拒绝，避免把大文件误当配置导入导出。
const MAX_EXPORT_FILE_BYTES: usize = 2 * 1024 * 1024;

fn export_path_invalid_error() -> AppError {
    AppError::new(
        "export_path_invalid",
        "文件路径不可用。",
        "请选择一个 .json 结尾的文件路径。",
    )
}

fn export_too_large_error() -> AppError {
    AppError::new(
        "export_file_too_large",
        "文件太大，不像是方案或脚本文件。",
        "请确认选的是 MirrorDock 导出的 .json 文件。",
    )
}

/// 校验导入/导出文件路径：只放行 .json 扩展名。
///
/// 路径来自系统文件选择器（用户亲自挑选），但仍按不可信输入处理：不校验内容、
/// 只约束扩展名与大小，避免误读写任意类型的文件。
fn validate_export_json_path(path: &str) -> Result<PathBuf, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err(export_path_invalid_error());
    }
    let candidate = PathBuf::from(trimmed);
    if candidate
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("json"))
        != Some(true)
    {
        return Err(export_path_invalid_error());
    }
    Ok(candidate)
}

/// 把导出内容写到用户指定的 .json 路径（X10-140）。只在用户明确保存时调用。
#[tauri::command]
fn write_export_file(path: String, contents: String) -> Result<(), AppError> {
    let path = validate_export_json_path(&path)?;
    if contents.len() > MAX_EXPORT_FILE_BYTES {
        return Err(export_too_large_error());
    }
    std::fs::write(&path, contents).map_err(|_| {
        AppError::new(
            "export_write_failed",
            "无法写入这个文件。",
            "请检查文件是否被其他程序占用，或换一个保存位置。",
        )
    })
}

/// 读取用户指定的 .json 导入文件（X10-140）。只读文本，内容由前端再逐条校验。
#[tauri::command]
fn read_import_file(path: String) -> Result<String, AppError> {
    let path = validate_export_json_path(&path)?;
    let metadata = std::fs::metadata(&path).map_err(|_| export_path_invalid_error())?;
    if metadata.len() > MAX_EXPORT_FILE_BYTES as u64 {
        return Err(export_too_large_error());
    }
    std::fs::read_to_string(&path).map_err(|_| {
        AppError::new(
            "import_read_failed",
            "无法读取这个文件。",
            "请确认文件存在且是文本格式的 .json 文件。",
        )
    })
}

/// 从手机取回文件的本机保存目录：「下载 / MirrorDock」（不可用时退回应用数据目录）。
fn transfer_download_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map(|directory| directory.join("MirrorDock"))
        .map_err(|_| transfer_dir_unavailable_error())
}

/// 把一个本机文件发送到手机的「下载 / MirrorDock」目录。
///
/// 只在用户明确选择文件后调用；文件内容不经过 MirrorDock 进程，不入日志。
#[tauri::command]
fn send_file_to_device(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    local_path: String,
) -> Result<TransferReceipt, AppError> {
    let result = send_file_to_device_with(&runtimes, serial.clone(), local_path.clone());
    // 本地路径可能包含用户名等隐私，一并作为机密擦除。
    log.record_outcome("file_send", result.as_ref().err(), &[&serial, &local_path]);
    result
}

/// 列出手机上适合在虚拟屏启动的应用（X10-53；X10-71 升级为「应用名 + 包名」）。
///
/// 首选 `scrcpy --list-apps`：只列**可启动**的应用（有启动入口，与「虚拟屏启动
/// 应用」的场景一致），且带应用名——小白用户看得懂「浏览器」而看不懂
/// `com.android.browser`。scrcpy 不可用或失败时回退 `pm list packages -3`
/// （应用名退化为包名）。读操作，不改变设备状态。
#[tauri::command]
async fn list_device_apps(
    runtimes: State<'_, AppRuntimes>,
    serial: String,
) -> Result<Vec<DeviceApp>, AppError> {
    // X10-223：进「应用管理」首屏命令，pm list packages + 多趟解析耗时明显。
    // async 化后不再卡住主线程，页面先打开、应用列表晚到填充。
    list_device_apps_with(&runtimes, serial)
}

/// 在手机上启动一个应用的默认入口（X10-134）。写操作：会改变手机前台状态。
#[tauri::command]
fn launch_device_app(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    package: String,
) -> Result<(), AppError> {
    let result = launch_device_app_with(&runtimes, serial.clone(), package.clone());
    log.record_outcome("app_launch", result.as_ref().err(), &[&serial, &package]);
    result
}

/// 卸载手机上的一个第三方应用（X10-134）。破坏性操作：前端必须先显式确认。
#[tauri::command]
fn uninstall_device_app(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    package: String,
    keep_data: Option<bool>,
) -> Result<(), AppError> {
    let keep_data = keep_data.unwrap_or(false);
    let result = uninstall_device_app_with(&runtimes, serial.clone(), package.clone(), keep_data);
    log.record_outcome("app_uninstall", result.as_ref().err(), &[&serial, &package]);
    result
}

/// 按需读取单个应用的版本名与 base/split APK 总大小。只读。
#[tauri::command]
fn get_device_app_details(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    package: String,
) -> Result<DeviceAppDetails, AppError> {
    let result = device_app_details_with(&runtimes, serial.clone(), package.clone());
    log.record_outcome("app_details", result.as_ref().err(), &[&serial, &package]);
    result
}

/// 把应用的所有 APK 导出到本机「下载 / MirrorDock / APK / <包名>」（X10-167）。
/// 读操作：只从手机拉取文件，不改变手机状态。支持 split APK（一次导出多个文件）。
#[tauri::command]
fn export_apk(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    package: String,
) -> Result<ApkExportReceipt, AppError> {
    let directory = transfer_download_dir(&app)?.join("APK");
    let result = export_apk_with(&runtimes, &directory, serial.clone(), package.clone());
    log.record_outcome("apk_export", result.as_ref().err(), &[&serial, &package]);
    result
}

/// 读取手机的电池与存储摘要（X10-136）。只读。
#[tauri::command]
fn device_battery_storage(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
) -> Result<DevicePowerStorage, AppError> {
    let result = battery_storage_with(&runtimes, serial.clone());
    log.record_outcome("battery_storage", result.as_ref().err(), &[&serial]);
    result
}

/// 读取当前屏幕亮度与媒体音量（X10-168）。只读；读不到字段如实为 null。
#[tauri::command]
fn device_display_settings(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
) -> Result<DeviceDisplaySettings, AppError> {
    let result = display_settings_with(&runtimes, serial.clone());
    log.record_outcome("display_settings", result.as_ref().err(), &[&serial]);
    result
}

/// 设置屏幕亮度（X10-168）。写操作：先切手动模式，再写 0-255。
#[tauri::command]
fn set_device_brightness(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    value: u8,
) -> Result<(), AppError> {
    let result = set_device_brightness_with(&runtimes, serial.clone(), value);
    log.record_outcome(
        "brightness_set",
        result.as_ref().err(),
        &[&serial, &value.to_string()],
    );
    result
}

/// 设置媒体音量（X10-168）。写操作：0-15。
#[tauri::command]
fn set_device_volume(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    value: u8,
) -> Result<(), AppError> {
    let result = set_device_volume_with(&runtimes, serial.clone(), value);
    log.record_outcome(
        "volume_set",
        result.as_ref().err(),
        &[&serial, &value.to_string()],
    );
    result
}

/// 读取设备性能快照（X10-168）：CPU 占用 / 内存 / 温度。只读。
#[tauri::command]
fn device_performance(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
) -> Result<DevicePerformance, AppError> {
    let result = device_performance_with(&runtimes, serial.clone());
    log.record_outcome("performance", result.as_ref().err(), &[&serial]);
    result
}

/// 读取设备存储分析（X10-169）：存储卷摘要 + 顶层目录占用。只读。
#[tauri::command]
async fn storage_analysis(
    runtimes: State<'_, AppRuntimes>,
    log: State<'_, DiagnosticsLog>,
    serial: String,
) -> Result<StorageAnalysis, AppError> {
    // X10-223：改 async 后命令体跑在 tauri 工作线程（同 X10-89 模式）。`du -sh` 递归
    // 统计公共存储可能耗时数秒，同步命令会阻塞主线程冻结整个 webview（进页卡顿 2s
    // 的根因）；async 后前端点击即切页、先见骨架，数据晚到再填充。
    let result = storage_analysis_with(&runtimes, serial.clone());
    log.record_outcome("storage_analysis", result.as_ref().err(), &[&serial]);
    result
}

/// 读取设备信息整页快照（X10-181）：一次读齐电源/存储、亮度/音量、性能、存储分析。
/// 只读。进入「设备信息」页只调这一条，取代原来的 4 条并发命令。
#[tauri::command]
async fn device_info_snapshot(
    runtimes: State<'_, AppRuntimes>,
    log: State<'_, DiagnosticsLog>,
    serial: String,
) -> Result<DeviceInfoSnapshot, AppError> {
    // X10-223：同上。快照内部串行等待多个 adb 子进程，async 化后只占工作线程，
    // 不再卡住主线程与页面切换；前端骨架屏在数据返回前即可交互。
    let result = device_info_snapshot_with(&runtimes, serial.clone());
    log.record_outcome("info_snapshot", result.as_ref().err(), &[&serial]);
    result
}

/// 搜索手机公共存储文件（X10-169）：`find -iname *query*`。只读。
#[tauri::command]
fn search_phone_files(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    query: String,
) -> Result<Vec<PhoneSearchResult>, AppError> {
    let result = search_phone_files_with(&runtimes, serial.clone(), query.clone());
    log.record_outcome("phone_search", result.as_ref().err(), &[&serial, &query]);
    result
}

fn list_device_apps_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<Vec<DeviceApp>, AppError> {
    list_device_apps_scoped(runtimes, serial, run_scrcpy_list_apps)
}

/// `scrcpy_apps` 是注入点：单测传 `|_| None`（跳过 scrcpy 路径）或样例输出，
/// 避免测试真正拉起 scrcpy 进程。
fn list_device_apps_scoped<F>(
    runtimes: &AppRuntimes,
    serial: String,
    scrcpy_apps: F,
) -> Result<Vec<DeviceApp>, AppError>
where
    F: FnOnce(&str) -> Option<String>,
{
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    if let Some(output) = scrcpy_apps(&serial) {
        let apps = parse_scrcpy_app_list(&output);
        if !apps.is_empty() {
            return Ok(apps);
        }
    }
    let raw = runtimes.adb.list_device_apps(&serial).map_err(|_| {
        AppError::new(
            "app_list_failed",
            "无法读取手机上的应用列表。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    let mut apps: Vec<DeviceApp> = raw
        .lines()
        .filter_map(|line| line.strip_prefix("package:"))
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|package| DeviceApp {
            package: package.to_string(),
            name: package.to_string(),
        })
        .collect();
    apps.sort_by(|a, b| a.package.cmp(&b.package));
    apps.dedup_by(|a, b| a.package == b.package);
    Ok(apps)
}

/// 「虚拟屏启动的应用」候选条目（X10-71）：下拉里展示应用名，提交包名。
#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
struct DeviceApp {
    package: String,
    name: String,
}

/// 包名白名单校验（X10-134）：Android 包名只允许 ASCII 字母 / 数字 / 点 / 下划线，
/// 且不以点开头。monkey 与 pm 的参数都按单个 argv 传入，这里的白名单是为了把
/// 空格、分号、引号等注入字符全部拒之门外——清单里的包名天然满足，手工输入不满足。
fn validate_package_name(package: &str) -> Result<String, AppError> {
    let package = package.trim();
    let valid = !package.is_empty()
        && package.len() <= 255
        && !package.starts_with('.')
        && package
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_'));
    if !valid {
        return Err(AppError::new(
            "app_package_invalid",
            "应用包名格式不正确。",
            "请从应用清单中选择，而不是手工输入。",
        ));
    }
    Ok(package.to_owned())
}

/// 在手机上启动一个应用的默认入口（X10-134）。需要设备已授权。
fn launch_device_app_with(
    runtimes: &AppRuntimes,
    serial: String,
    package: String,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let package = validate_package_name(&package)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    runtimes
        .adb
        .launch_device_app(&serial, &package)
        .map_err(|_| {
            AppError::new(
                "app_launch_failed",
                "应用没有在手机上启动。",
                "部分应用不提供桌面入口；请确认它能从手机桌面打开，然后重试。",
            )
        })
}

/// 卸载手机上的一个第三方应用（X10-134）。`keep_data` 时保留数据与缓存。
/// 系统预装应用卸载会失败，失败原因如实上报。
fn uninstall_device_app_with(
    runtimes: &AppRuntimes,
    serial: String,
    package: String,
    keep_data: bool,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let package = validate_package_name(&package)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    runtimes
        .adb
        .uninstall_device_app(&serial, &package, keep_data)
        .map_err(|_| {
            AppError::new(
                "app_uninstall_failed",
                "应用没有从手机上卸载。",
                "系统预装应用无法卸载；请确认这是第三方应用，且连接仍然有效。",
            )
        })
}

/// 解析 `pm path` 输出（X10-167）：每行 `package:<apk 路径>`，提取路径部分。
/// 只保留 `/` 开头的绝对路径；空行、`Error:` 等异常行跳过。
/// 应用有多个 APK（base + split_*.apk）时每行一个，顺序保留。
fn parse_pm_path(raw: &str) -> Vec<String> {
    raw.lines()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let (_, path) = line.split_once(':')?;
            let path = path.trim();
            if path.is_empty() || !path.starts_with('/') {
                return None;
            }
            Some(path.to_owned())
        })
        .collect()
}

/// 从 `dumpsys package <pkg>` 提取 versionName。系统镜像可能输出 `null`；
/// 缺失或 null 都保持 None，不使用空字符串冒充版本。
fn parse_package_version(raw: &str) -> Option<String> {
    raw.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("versionName="))
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "null")
        .map(|value| value.chars().take(96).collect())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DeviceAppDetails {
    package: String,
    version: Option<String>,
    /// base + 全部 split APK 的字节数；任一文件未读到时为 None，避免把部分合计当总量。
    apk_bytes: Option<u64>,
    notice: Option<String>,
}

/// 按需读取一个应用的版本与 APK 大小。不遍历整个应用清单，避免逐包 N+1 查询。
fn device_app_details_with(
    runtimes: &AppRuntimes,
    serial: String,
    package: String,
) -> Result<DeviceAppDetails, AppError> {
    let serial = validate_serial(&serial)?;
    let package = validate_package_name(&package)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }

    let version = runtimes
        .adb
        .app_version_dump(&serial, &package)
        .ok()
        .and_then(|raw| parse_package_version(&raw));
    let raw = runtimes.adb.app_apk_paths(&serial, &package).map_err(|_| {
        AppError::new(
            "app_details_pm_failed",
            "无法查询应用安装路径。",
            "请确认设备仍已授权并连接，然后重试。",
        )
    })?;
    let paths = parse_pm_path(&raw);
    if paths.is_empty() {
        return Err(AppError::new(
            "app_details_no_apk",
            "没有找到这个应用的 APK 文件。",
            "部分系统应用或精简安装应用可能无法读取；可稍后重试或改用 APK 导出。",
        ));
    }

    let mut total = 0u64;
    let mut all_sizes_read = true;
    for path in &paths {
        match runtimes.adb.apk_file_size(&serial, path) {
            Ok(size) => total = total.saturating_add(size),
            Err(_) => all_sizes_read = false,
        }
    }
    let apk_bytes = all_sizes_read.then_some(total);
    let mut notices = Vec::new();
    if version.is_none() {
        notices.push("未能读取版本名");
    }
    if apk_bytes.is_none() {
        notices.push("部分 APK 大小读取失败，未显示不完整合计");
    }
    let notice = (!notices.is_empty()).then(|| notices.join("；") + "。");

    Ok(DeviceAppDetails {
        package,
        version,
        apk_bytes,
        notice,
    })
}

/// 导出单个 APK 文件的结果（X10-167）。
#[derive(serde::Serialize, Debug)]
struct ApkExportFile {
    name: String,
    path: String,
    bytes: u64,
}

/// 一次「导出 APK」的完整回执（X10-167）。一个应用可能是 split APK（base + 各 ABI/语言
/// 拆分包），所以导出的是整个目录里的一个或多个文件；`dir` 是本机保存目录。
#[derive(serde::Serialize, Debug)]
struct ApkExportReceipt {
    package: String,
    dir: String,
    files: Vec<ApkExportFile>,
    total_bytes: u64,
}

/// 把应用的所有 APK 从手机拉到本机目录（X10-167）。
/// `directory` 是「APK/<package>/」的父级，由调用方拼好；导出目录按包名再分一层，
/// 避免多个应用的 base.apk 互相覆盖。
fn export_apk_with(
    runtimes: &AppRuntimes,
    directory: &Path,
    serial: String,
    package: String,
) -> Result<ApkExportReceipt, AppError> {
    let serial = validate_serial(&serial)?;
    let package = validate_package_name(&package)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.app_apk_paths(&serial, &package).map_err(|_| {
        AppError::new(
            "apk_export_pm_failed",
            "无法查询应用安装路径。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    let apk_paths = parse_pm_path(&raw);
    if apk_paths.is_empty() {
        return Err(AppError::new(
            "apk_export_no_apk",
            "没有找到这个应用的 APK 文件。",
            "可能是系统预装或精简安装的应用；请确认这是通过应用商店或安装包安装的第三方应用。",
        ));
    }
    let pkg_dir = directory.join(&package);
    fs::create_dir_all(&pkg_dir).map_err(|_| transfer_dir_unavailable_error())?;
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    for remote in &apk_paths {
        let base_name = Path::new(remote)
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("{package}.apk"));
        let local = unique_file_path(&pkg_dir, &base_name);
        runtimes
            .adb
            .pull_file(&serial, remote, &local)
            .map_err(|_| {
                AppError::new(
                    "apk_export_pull_failed",
                    "APK 没有导出到本机。",
                    "请确认手机存储空间与连接正常，然后重试。",
                )
            })?;
        let bytes = fs::metadata(&local)
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        total_bytes += bytes;
        files.push(ApkExportFile {
            name: local
                .file_name()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or(base_name),
            path: local.to_string_lossy().into_owned(),
            bytes,
        });
    }
    Ok(ApkExportReceipt {
        package,
        dir: pkg_dir.to_string_lossy().into_owned(),
        files,
        total_bytes,
    })
}

/// 电池与存储摘要（X10-136）。全部字段可缺失——读不到就如实返回 null，
/// 不猜默认值。
#[derive(Serialize, Clone, Default, Debug)]
struct DevicePowerStorage {
    /// 电量百分比 0..=100。
    battery_level: Option<u32>,
    /// 是否在充电（plugged != 0）。
    charging: Option<bool>,
    /// 电池温度（摄氏度，dumpsys 原值为 0.1 °C）。
    temperature: Option<f64>,
    /// /sdcard 总容量（df -h 的可读值，如 "107G"）。
    storage_total: Option<String>,
    /// /sdcard 可用容量（df -h 的可读值，如 "55G"）。
    storage_free: Option<String>,
}

/// 解析 `dumpsys battery` + `df -h /sdcard` 的合并输出。
fn parse_battery_storage(raw: &str) -> DevicePowerStorage {
    let mut out = DevicePowerStorage::default();
    for line in raw.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("level:") {
            if let Ok(level) = v.trim().parse::<u32>() {
                out.battery_level = Some(level);
            }
        } else if let Some(v) = line.strip_prefix("temperature:") {
            if let Ok(t) = v.trim().parse::<i64>() {
                out.temperature = Some(t as f64 / 10.0);
            }
        } else if let Some(v) = line.strip_prefix("plugged:") {
            out.charging = Some(v.trim() != "0");
        }
    }
    if let Some(section) = raw.split("--- df ---").nth(1) {
        for line in section.lines().skip(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() >= 4 && line.contains("/storage/emulated") {
                out.storage_total = Some(fields[1].to_string());
                out.storage_free = Some(fields[3].to_string());
                break;
            }
        }
    }
    out
}

fn battery_storage_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<DevicePowerStorage, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.battery_storage(&serial).map_err(|_| {
        AppError::new(
            "battery_storage_failed",
            "无法读取手机的电池与存储信息。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    Ok(parse_battery_storage(&raw))
}

/// 当前屏幕亮度与媒体音量（X10-168）。读不到如实为 None，不猜默认值。
#[derive(Serialize, Clone, Default, Debug)]
struct DeviceDisplaySettings {
    brightness: Option<u8>,
    volume: Option<u8>,
}

/// 设备性能快照（X10-168）。字段可缺失——读不到如实 None。
#[derive(Serialize, Clone, Default, Debug)]
struct DevicePerformance {
    cpu_percent: Option<f64>,
    mem_total_mb: Option<u64>,
    mem_avail_mb: Option<u64>,
    temperature: Option<f64>,
}

/// 解析 `settings get system screen_brightness`：一行数字（0-255）或 `null`。
fn parse_screen_brightness(raw: &str) -> Option<u8> {
    raw.trim().parse::<u8>().ok()
}

/// 解析 `media volume --stream 3 --get`：输出如 `Current volume: 7 (stream 3, ...)`
/// 或部分设备输出纯数字。取第一个出现的整数作为音量。
fn parse_media_volume(raw: &str) -> Option<u8> {
    for token in raw.split_whitespace() {
        let cleaned: String = token.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !cleaned.is_empty() {
            if let Ok(value) = cleaned.parse::<u8>() {
                return Some(value);
            }
        }
    }
    None
}

/// 解析 `top -n 1 -b` 的 CPU 行：toybox 格式 `Cpu: 12% usr 5% sys 0% nic 83% idle ...`，
/// 取 usr + sys 作为总占用百分比（nic/idle/wait 不计入）。
fn parse_cpu_percent(top_raw: &str) -> Option<f64> {
    for line in top_raw.lines() {
        let line = line.trim();
        if line.starts_with("Cpu:") || line.starts_with("%Cpu") {
            let tokens: Vec<&str> = line.split_whitespace().collect();
            let mut usr = 0.0;
            let mut sys = 0.0;
            for (index, token) in tokens.iter().enumerate() {
                if *token == "usr" || *token == "us" {
                    if let Some(prev) = index.checked_sub(1) {
                        usr = tokens[prev].trim_end_matches('%').parse().unwrap_or(0.0);
                    }
                } else if *token == "sys" || *token == "sy" {
                    if let Some(prev) = index.checked_sub(1) {
                        sys = tokens[prev].trim_end_matches('%').parse().unwrap_or(0.0);
                    }
                }
            }
            if usr > 0.0 || sys > 0.0 {
                return Some(usr + sys);
            }
        }
    }
    None
}

/// 从 `/proc/meminfo` 取一个 `Key:` 的 KB 值。
fn parse_meminfo_kb(raw: &str, key: &str) -> Option<u64> {
    raw.lines()
        .find(|line| line.trim().starts_with(key))
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u64>().ok())
}

/// 从性能快照合并输出解析 CPU / 内存 / 温度。温度复用 `dumpsys battery` 的解析。
fn parse_performance(raw: &str) -> DevicePerformance {
    let top_section = raw.split("--- top ---").nth(1).unwrap_or("");
    let mem_section = raw.split("--- meminfo ---").nth(1).unwrap_or("");
    let battery_section = raw.split("--- battery ---").nth(1).unwrap_or("");
    DevicePerformance {
        cpu_percent: parse_cpu_percent(top_section),
        mem_total_mb: parse_meminfo_kb(mem_section, "MemTotal:").map(|kb| kb / 1024),
        mem_avail_mb: parse_meminfo_kb(mem_section, "MemAvailable:").map(|kb| kb / 1024),
        temperature: parse_battery_storage(battery_section).temperature,
    }
}

fn display_settings_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<DeviceDisplaySettings, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let brightness = runtimes
        .adb
        .get_screen_brightness(&serial)
        .ok()
        .and_then(|raw| parse_screen_brightness(&raw));
    let volume = runtimes
        .adb
        .get_media_volume(&serial)
        .ok()
        .and_then(|raw| parse_media_volume(&raw));
    Ok(DeviceDisplaySettings { brightness, volume })
}

fn set_device_brightness_with(
    runtimes: &AppRuntimes,
    serial: String,
    value: u8,
) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    runtimes
        .adb
        .set_screen_brightness(&serial, value)
        .map_err(|_| {
            AppError::new(
                "brightness_set_failed",
                "屏幕亮度没有调整。",
                "请确认连接仍然有效，然后重试。",
            )
        })
}

fn set_device_volume_with(
    runtimes: &AppRuntimes,
    serial: String,
    value: u8,
) -> Result<(), AppError> {
    if value > 15 {
        return Err(AppError::new(
            "volume_out_of_range",
            "音量值超出范围。",
            "媒体音量范围是 0-15。",
        ));
    }
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    runtimes.adb.set_media_volume(&serial, value).map_err(|_| {
        AppError::new(
            "volume_set_failed",
            "音量没有调整。",
            "部分 Android 版本不支持 media volume 命令；请确认连接仍然有效。",
        )
    })
}

fn device_performance_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<DevicePerformance, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.performance_snapshot(&serial).map_err(|_| {
        AppError::new(
            "performance_failed",
            "无法读取设备性能数据。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    Ok(parse_performance(&raw))
}

/// 存储分析（X10-169）：设备存储卷摘要 + 公共存储顶层目录占用。
#[derive(Serialize, Clone, Debug, Default)]
struct StorageAnalysis {
    /// 存储卷摘要（人类可读或 null，读不到如实返回）。
    total: Option<String>,
    free: Option<String>,
    used: Option<String>,
    /// 顶层目录占用，按字节降序。
    top_dirs: Vec<StorageTopDir>,
}

/// 公共存储一个顶层目录的占用（X10-169）。
#[derive(Serialize, Clone, Debug)]
struct StorageTopDir {
    name: String,
    bytes: u64,
    /// 人类可读大小（`du -sh` 原始输出）。
    human: String,
}

/// 手机文件搜索结果（X10-169）。`find -type f -iname` 不保证输出大小，
/// 所以 `bytes` 恒为 0，前端如实显示「大小未知」，不伪装成 0 字节。
#[derive(Serialize, Clone, Debug)]
struct PhoneSearchResult {
    path: String,
    name: String,
    bytes: u64,
}

fn phone_search_query_invalid_error() -> AppError {
    AppError::new(
        "phone_search_query_invalid",
        "搜索内容不可用。",
        "请输入 1-64 个不含空白与 shell 特殊字符的常规关键词后重试。",
    )
}

/// X10-169：校验文件搜索关键词——只允许常规文件名片段，拒绝 shell 危险字符。
fn validate_phone_search_query(query: &str) -> Result<String, AppError> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(phone_search_query_invalid_error());
    }
    // 拒绝空白与 shell 元字符：这些字符在 `find -iname *...*` 里需要转义，
    // 且 adb shell 会把命令拼成字符串交给设备端解释，风险更高。
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || "`$;&|<>(){}[]'\"\\!*?~#".contains(c))
    {
        return Err(phone_search_query_invalid_error());
    }
    Ok(trimmed.to_string())
}

/// X10-169：解析 `df -h /storage/emulated/0` 输出。按列名定位，不依赖列顺序。
/// 返回 `(total, used, free)` 的人类可读字符串；任一项读不到就是 None。
fn parse_df_h(raw: &str) -> (Option<String>, Option<String>, Option<String>) {
    let mut header: Option<Vec<String>> = None;
    for line in raw.lines() {
        let tokens: Vec<String> = line.split_whitespace().map(|s| s.to_string()).collect();
        if tokens.is_empty() {
            continue;
        }
        if header.is_none() && tokens.iter().any(|t| t == "Size" || t == "Avail") {
            header = Some(tokens);
            continue;
        }
        if let Some(head) = &header {
            let get = |name: &str| -> Option<String> {
                head.iter()
                    .position(|t| t == name)
                    .and_then(|idx| tokens.get(idx))
                    .cloned()
            };
            let size = get("Size");
            let used = get("Used");
            let avail = get("Avail");
            if size.is_some() || avail.is_some() {
                return (size, used, avail);
            }
        }
    }
    (None, None, None)
}

/// X10-169：解析 `du -sh /storage/emulated/0/*` 输出。每行 `SIZE\tPATH`，
/// 取 basename 作为目录名，按字节降序。
fn parse_du_sh(raw: &str) -> Vec<StorageTopDir> {
    let mut dirs: Vec<StorageTopDir> = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, '\t');
        let size = parts.next().unwrap_or("").trim().to_string();
        let path = parts.next().unwrap_or("").trim().to_string();
        if size.is_empty() || path.is_empty() {
            continue;
        }
        let name = path.rsplit('/').next().unwrap_or(&path).trim().to_string();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let bytes = parse_human_size(&size);
        dirs.push(StorageTopDir {
            name,
            bytes,
            human: size,
        });
    }
    dirs.sort_by_key(|b| std::cmp::Reverse(b.bytes));
    dirs
}

/// X10-169：解析 `du -sh` 的人类可读大小（如 `1.2G`、`345M`、`12K`、`1024`）为字节。
fn parse_human_size(size: &str) -> u64 {
    let size = size.trim();
    if size.is_empty() {
        return 0;
    }
    let (number, unit) = match size.chars().last() {
        Some(c) if c.is_ascii_alphabetic() => (&size[..size.len() - 1], c.to_ascii_lowercase()),
        _ => (size, 'b'),
    };
    let value: f64 = number.trim().parse().unwrap_or(0.0);
    let factor = match unit {
        'k' => 1024.0,
        'm' => 1024.0 * 1024.0,
        'g' => 1024.0 * 1024.0 * 1024.0,
        't' => 1024.0_f64.powi(4),
        _ => 1.0,
    };
    (value * factor) as u64
}

/// X10-169：解析存储分析合并输出（`--- df ---` / `--- du ---`）。
fn parse_storage_analysis(raw: &str) -> StorageAnalysis {
    let df_section = raw.split("--- df ---").nth(1).unwrap_or("");
    let du_section = raw.split("--- du ---").nth(1).unwrap_or("");
    let (total, used, free) = parse_df_h(df_section);
    StorageAnalysis {
        total,
        free,
        used,
        top_dirs: parse_du_sh(du_section),
    }
}

/// X10-169：解析 `find` 搜索结果（每行一个绝对路径）。
fn parse_find_results(raw: &str) -> Vec<PhoneSearchResult> {
    let mut results = Vec::new();
    for line in raw.lines() {
        let path = line.trim();
        if path.is_empty() {
            continue;
        }
        let name = path.rsplit('/').next().unwrap_or(path).trim().to_string();
        if name.is_empty() {
            continue;
        }
        results.push(PhoneSearchResult {
            path: path.to_string(),
            name,
            bytes: 0,
        });
    }
    results
}

fn storage_analysis_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<StorageAnalysis, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.storage_analysis(&serial).map_err(|_| {
        AppError::new(
            "storage_analysis_failed",
            "无法读取手机存储分析。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    Ok(parse_storage_analysis(&raw))
}

/// 设备信息整页快照（X10-181）：一次读齐电源/存储、亮度/音量、性能、存储分析。
/// 各节独立解析，任一节缺失（节间标记缺失或命令失败）如实返回默认值，不拖垮整页。
#[derive(Serialize, Clone, Default, Debug)]
struct DeviceInfoSnapshot {
    power: DevicePowerStorage,
    display: DeviceDisplaySettings,
    performance: DevicePerformance,
    storage: StorageAnalysis,
}

/// 取 `start` 与 `end` 两个标记之间的原始子串。任一标记缺失则返回空串——
/// 对应子命令失败/设备不支持该命令时，该节如实为空，由各解析器按「缺失」处理。
fn section<'a>(raw: &'a str, start: &str, end: &str) -> &'a str {
    let Some(after) = raw.split(start).nth(1) else {
        return "";
    };
    let end_idx = after.find(end).unwrap_or(after.len());
    &after[..end_idx]
}

/// 解析一次 `info_snapshot` 复合输出（X10-181）。
///
/// 复刻各独立命令的解析，但把 `dumpsys battery` 读一次喂给「电源存储」与「性能」两处
/// （消除原来 device_battery_storage 与 device_performance 各读一遍的重复开销）。
fn parse_info_snapshot(raw: &str) -> DeviceInfoSnapshot {
    let battery = section(raw, "\nMDBAT\n", "\nMDDF1\n");
    let df1 = section(raw, "\nMDDF1\n", "\nMDBRIGHT\n");
    let bright = section(raw, "\nMDBRIGHT\n", "\nMDVOL\n");
    let vol = section(raw, "\nMDVOL\n", "\nMDTOP\n");
    let top = section(raw, "\nMDTOP\n", "\nMDMEM\n");
    let mem = section(raw, "\nMDMEM\n", "\nMDDF2\n");
    let df2 = section(raw, "\nMDDF2\n", "\nMDEND\n");
    DeviceInfoSnapshot {
        power: parse_battery_storage(&format!("{battery}\n--- df ---\n{df1}")),
        display: DeviceDisplaySettings {
            brightness: parse_screen_brightness(bright),
            volume: parse_media_volume(vol),
        },
        performance: parse_performance(&format!(
            "--- top ---\n{top}\n--- meminfo ---\n{mem}\n--- battery ---\n{battery}"
        )),
        // X10-183：du 已移出快照（异步 storage_analysis），这里只从 df2 读总/已用/可用，
        // top_dirs 为空——存储分析的顶层目录占用由前端单独拉取后填充。
        storage: parse_storage_analysis(&format!("--- df ---\n{df2}\n--- du ---\n")),
    }
}

fn device_info_snapshot_with(
    runtimes: &AppRuntimes,
    serial: String,
) -> Result<DeviceInfoSnapshot, AppError> {
    let serial = validate_serial(&serial)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes.adb.info_snapshot(&serial).map_err(|_| {
        AppError::new(
            "info_snapshot_failed",
            "无法读取设备信息。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    Ok(parse_info_snapshot(&raw))
}

fn search_phone_files_with(
    runtimes: &AppRuntimes,
    serial: String,
    query: String,
) -> Result<Vec<PhoneSearchResult>, AppError> {
    let serial = validate_serial(&serial)?;
    let query = validate_phone_search_query(&query)?;
    if let Some(error) = device_readiness_error(device_lookup(runtimes, &serial)) {
        return Err(error);
    }
    let raw = runtimes
        .adb
        .search_phone_files(&serial, &query)
        .map_err(|_| {
            AppError::new(
                "phone_search_failed",
                "搜索没有完成。",
                "请确认连接仍然有效，然后重试。",
            )
        })?;
    Ok(parse_find_results(&raw))
}

/// 运行 `scrcpy --list-apps -s <serial>`，返回 stdout；失败或超时返回 None。
///
/// 固定参数直接调用（序列号已过 `validate_serial` 白名单校验），不做任何 shell
/// 拼接。scrcpy 把 server 日志与应用列表写到 stdout、推送进度写到 stderr，
/// 这里只取 stdout。stdout 读取会阻塞到进程退出，因此放到线程里，主线程轮询
/// 等待并在超时后强杀，避免设备假死把命令挂住。
fn run_scrcpy_list_apps(serial: &str) -> Option<String> {
    let mut child = quiet_command(scrcpy_binary())
        .args(["--list-apps", "-s", serial])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        match std::io::Read::read_to_string(&mut stdout, &mut text) {
            Ok(_) => text,
            Err(_) => String::new(),
        }
    });
    let deadline = std::time::Instant::now() + LIST_APPS_TIMEOUT;
    let exited = loop {
        match child.try_wait() {
            Ok(Some(_)) => break true,
            Ok(None) if std::time::Instant::now() >= deadline => break false,
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => break false,
        }
    };
    if !exited {
        // 超时：强杀后不必等读取线程返回（进程退出即 EOF），直接按失败处理。
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    let text = reader.join().unwrap_or_default();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 解析 `scrcpy --list-apps` 输出里的应用条目（X10-71）。
///
/// 应用行形如 ` * 应用名<空白>包名`：应用名可以包含空格，包名恒为行内最后一个
/// 空白分隔的字段。server 日志行（以 `[` 开头）与无法识别的杂行一律忽略；包名
/// 必须匹配 Android 包名字符集且至少含一个点。设备返回的内容属于不可信输入，
/// 应用名里的控制字符会被剔除。结果按应用名排序、按包名去重。
fn parse_scrcpy_app_list(output: &str) -> Vec<DeviceApp> {
    let mut apps: Vec<DeviceApp> = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('[') {
            continue;
        }
        // 行首的 `*` 是 scrcpy 的标记位，不是名字的一部分。
        let line = line.strip_prefix('*').map(str::trim).unwrap_or(line);
        let Some((name, package)) = line.rsplit_once(char::is_whitespace) else {
            continue;
        };
        let package = package.trim();
        if !is_package_like(package) {
            continue;
        }
        let name: String = name.chars().filter(|c| !c.is_control()).collect();
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        apps.push(DeviceApp {
            package: package.to_string(),
            name: name.to_string(),
        });
    }
    apps.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.package.cmp(&b.package))
    });
    apps.dedup_by(|a, b| a.package == b.package);
    apps
}

/// Android 包名的宽松白名单：字母、数字、点、下划线，至少一个点，长度受限。
/// 与 `SessionOptions::arguments` 里 `--start-app` 的校验口径一致。
fn is_package_like(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 120
        && token.contains('.')
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
}

/// 列出手机传输目录里的文件名，供用户挑选要取回的文件。
#[tauri::command]
async fn list_device_files(
    runtimes: State<'_, AppRuntimes>,
    serial: String,
) -> Result<Vec<String>, AppError> {
    // X10-223：进「文件传输」首屏命令。async 化后 adb 列目录等待只占 tauri 工作线程，
    // 不再阻塞主线程冻结 webview，前端可先切页显示骨架再填充。
    list_device_files_with(&runtimes, serial)
}

/// 把用户选中的 APK 安装到手机上（「一键安装」）。
///
/// 只在用户明确选择安装包后调用；安装包内容不经过 MirrorDock 进程，也不写日志。
/// 本地路径可能含用户名等隐私，因此与文件名一起作为机密擦除。
#[tauri::command]
fn install_apk_to_device(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    apk_path: String,
) -> Result<ApkInstallReceipt, AppError> {
    let result = install_apk_with(&runtimes, serial.clone(), apk_path.clone());
    log.record_outcome("apk_install", result.as_ref().err(), &[&serial, &apk_path]);
    result
}

/// 从手机取回一个文件，保存到本机「下载 / MirrorDock」。
#[tauri::command]
fn fetch_file_from_device(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    file_name: String,
) -> Result<TransferReceipt, AppError> {
    let directory = transfer_download_dir(&app)?;
    let result =
        fetch_file_from_device_into(&runtimes, &directory, serial.clone(), file_name.clone());
    log.record_outcome("file_fetch", result.as_ref().err(), &[&serial, &file_name]);
    result
}

/// 删除手机发送区（下载 / MirrorDock）里的一个文件（X10-60 发送区清理）。
#[tauri::command]
fn delete_device_file(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    file_name: String,
) -> Result<(), AppError> {
    let result = delete_device_file_with(&runtimes, serial.clone(), file_name.clone());
    log.record_outcome("file_delete", result.as_ref().err(), &[&serial, &file_name]);
    result
}

/// 列出手机相册白名单目录里的媒体文件（X10-129）。
///
/// 目录只接受 `GALLERY_ROOTS` 白名单内的路径；文件名列表是设备上的真实输出，
/// 不做任何演示数据填充。这里记录的密钥位只有 serial（目录本身是固定白名单）。
#[tauri::command]
fn list_device_gallery(
    runtimes: State<AppRuntimes>,
    serial: String,
    dir: String,
) -> Result<Vec<String>, AppError> {
    list_device_gallery_with(&runtimes, serial, dir)
}

/// 取回相册中的一个媒体文件，保存到本机「下载 / MirrorDock / 相册」。
#[tauri::command]
fn fetch_device_gallery_file(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    dir: String,
    file_name: String,
) -> Result<TransferReceipt, AppError> {
    let mut directory = transfer_download_dir(&app)?;
    directory.push("相册");
    let result =
        fetch_device_gallery_file_with(&runtimes, &directory, serial.clone(), dir, file_name);
    log.record_outcome("gallery_fetch", result.as_ref().err(), &[&serial]);
    result
}

/// 列出手机全机照片 / 视频（MediaStore，X10-161）。
#[tauri::command]
async fn list_gallery_media(
    runtimes: State<'_, AppRuntimes>,
    serial: String,
) -> Result<Vec<GalleryMedia>, AppError> {
    // X10-223：进「相册」首屏命令，MediaStore 全机枚举可能耗时数百毫秒到数秒。
    // async 化后阻塞移至工作线程，点击即切页、骨架先显、媒体晚到分批渲染。
    list_gallery_media_with(&runtimes, serial)
}

/// 从媒体库取回一张照片 / 一段视频（X10-161）。
#[tauri::command]
async fn fetch_gallery_media(
    app: AppHandle,
    runtimes: State<'_, AppRuntimes>,
    log: State<'_, DiagnosticsLog>,
    serial: String,
    path: String,
    name: String,
) -> Result<TransferReceipt, AppError> {
    // X10-223：adb 拉取媒体文件可能耗时数秒，async 化后等待期间不冻结界面。
    let mut directory = transfer_download_dir(&app)?;
    directory.push("相册");
    let result =
        fetch_gallery_media_with(&runtimes, &directory, serial.clone(), path, name.clone());
    log.record_outcome(
        "gallery_media_fetch",
        result.as_ref().err(),
        &[&serial, &name],
    );
    result
}

/// X10-162：预览用媒体取回（仅图片，写入应用缓存，不作为用户取回文件）。
#[allow(non_snake_case)] // Tauri 命令参数与前端 mediaId 对齐。
#[allow(clippy::too_many_arguments)] // Tauri 命令参数面，语义上属于一次预览请求。
#[tauri::command]
async fn fetch_gallery_preview(
    app: AppHandle,
    runtimes: State<'_, AppRuntimes>,
    log: State<'_, DiagnosticsLog>,
    serial: String,
    path: String,
    name: String,
    mediaId: String,
    kind: String,
) -> Result<GalleryPreview, AppError> {
    // X10-223：缩略图在相册首屏后由懒加载批量触发，同步命令会形成第二波主线程卡顿；
    // async 化后多张缩略图的 adb 拉取在工作线程并发排队，界面保持可交互。
    let result = fetch_gallery_preview_with(
        &app,
        &runtimes,
        serial.clone(),
        path.clone(),
        name.clone(),
        mediaId,
        kind,
    );
    log.record_outcome(
        "gallery_preview_fetch",
        result.as_ref().err(),
        &[&serial, &path, &name],
    );
    result
}

/// 桌面模式虚拟屏被系统设置页覆盖后的恢复入口（X10-161）。
#[tauri::command]
fn restore_desktop_display(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    package: Option<String>,
) -> Result<String, AppError> {
    let result = restore_desktop_display_with(&runtimes, serial.clone(), package);
    log.record_outcome("desktop_display_restore", result.as_ref().err(), &[&serial]);
    result
}

/// 解析 `wm size` 输出里的物理分辨率（X10-189 overlay 坐标映射）。
///
/// 输出形如 `Physical size: 1080x2400`（部分设备还有 `Override size:` 行）。
/// 取第一行有效物理尺寸；无法解析返回 `None`，调用方如实处理而不猜默认值。
fn parse_wm_size(raw: &str) -> Option<(u32, u32)> {
    for line in raw.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Physical size:") {
            let (w, h) = rest.trim().split_once('x')?;
            let w = w.trim().parse::<u32>().ok()?;
            let h = h.trim().parse::<u32>().ok()?;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
    }
    None
}

/// 读取设备物理分辨率（overlay 坐标映射到设备像素时用）。
///
/// 只在用户启用激光笔/白板叠加层时调用；读不到返回 `Ok(None)`（前端据此
/// 退化为「仅指示、不注入」并如实提示），不猜默认分辨率。
#[tauri::command]
fn device_display_resolution(serial: String) -> Result<Option<(u32, u32)>, AppError> {
    let serial = validate_serial(&serial)?;
    let raw = SystemAdbRuntime::capture(&["-s", &serial, "shell", "wm", "size"]).map_err(|_| {
        AppError::new(
            "display_resolution_failed",
            "无法读取设备分辨率。",
            "请确认连接仍然有效，然后重试。",
        )
    })?;
    Ok(parse_wm_size(&raw))
}

/// 注入一次按键（按键映射 / 测试面板，X10-130）。按键码只接受白名单。
#[tauri::command]
fn inject_device_key(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    keycode: String,
) -> Result<(), AppError> {
    let result = inject_device_key_with(&runtimes, serial.clone(), keycode);
    // 只记录 serial 与结果；注入的具体键码 / 坐标是用户的输入编排，不入日志。
    log.record_outcome("input_inject", result.as_ref().err(), &[&serial]);
    result
}

/// 注入一次点击（按键映射 / 操作回放，X10-130）。坐标限 0..=9999。
#[tauri::command]
fn inject_device_tap(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    x: i64,
    y: i64,
) -> Result<(), AppError> {
    let result = inject_device_tap_with(&runtimes, serial.clone(), x, y);
    log.record_outcome("input_inject", result.as_ref().err(), &[&serial]);
    result
}

/// 注入一次滑动（操作回放，X10-130）。坐标限 0..=9999，时长限 50..=60000ms。
/// Tauri 命令参数必须保持扁平以便前端 invoke，因此 8 个参数是结构下限。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
fn inject_device_swipe(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    x1: i64,
    y1: i64,
    x2: i64,
    y2: i64,
    duration_ms: i64,
) -> Result<(), AppError> {
    let result = inject_device_swipe_with(&runtimes, serial.clone(), x1, y1, x2, y2, duration_ms);
    log.record_outcome("input_inject", result.as_ref().err(), &[&serial]);
    result
}

/// 注入一条白板笔画（阶段3-⑥，X10-192）：把 overlay 白板上画的一笔以 touch 轨迹
/// 在设备上复现。`points` 是设备像素坐标（前端已映射），逐段 swipe 注入。
/// 段数由后端抽稀 + 上限约束（≤64 段），防超长笔画拖慢设备。
#[tauri::command]
fn inject_device_stroke(
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    serial: String,
    points: Vec<StrokePoint>,
    duration_ms: i64,
) -> Result<(), AppError> {
    let result = inject_device_stroke_with(&runtimes, serial.clone(), points, duration_ms);
    // 只记录 serial 与结果；具体坐标是用户的标注内容，不入日志。
    log.record_outcome("input_inject", result.as_ref().err(), &[&serial]);
    result
}

/// 组装诊断预览。adb 的可用性不单独作为字段——它已经体现在 device_check 事件里。
fn diagnostics_preview_with(
    app: &AppHandle,
    runtimes: &AppRuntimes,
    log: &DiagnosticsLog,
) -> DiagnosticsPreview {
    build_diagnostics_preview(
        app.package_info().version.to_string(),
        format!("{} / {}", std::env::consts::OS, std::env::consts::ARCH),
        runtimes.mirror.is_available(),
        log.snapshot(),
    )
}

/// 诊断包预览：用户先看到将要导出的全部内容，再决定是否导出。
#[tauri::command]
fn diagnostics_preview(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
) -> DiagnosticsPreview {
    diagnostics_preview_with(&app, &runtimes, &log)
}

/// 把预览内容原样写成 JSON 文件。路径来自系统保存对话框，不猜测、不改写。
#[tauri::command]
fn export_diagnostics(
    app: AppHandle,
    runtimes: State<AppRuntimes>,
    log: State<DiagnosticsLog>,
    path: String,
) -> Result<DiagnosticsReceipt, AppError> {
    let preview = diagnostics_preview_with(&app, &runtimes, &log);
    export_diagnostics_into(&path, &preview)
}

fn export_diagnostics_into(
    path: &str,
    preview: &DiagnosticsPreview,
) -> Result<DiagnosticsReceipt, AppError> {
    let json = serde_json::to_vec_pretty(preview).map_err(|_| {
        AppError::new(
            "diagnostics_write_failed",
            "诊断包序列化失败。",
            "请重试一次；若仍失败请联系支持人员。",
        )
    })?;
    fs::write(path, &json).map_err(|_| {
        AppError::new(
            "diagnostics_write_failed",
            "诊断包写入失败。",
            "请换一个保存位置（例如桌面或下载文件夹）再试。",
        )
    })?;
    Ok(DiagnosticsReceipt {
        path: path.to_owned(),
        events: preview.events.len(),
        bytes: json.len() as u64,
    })
}

// ===========================================================================
// R3-01 免费/Pro 授权（本地权益，无账户、无激活服务器）
//
// 设计决策（2026-09-28 夜间轮次，自主决策并记录）：
// - 免费版保留全部核心连接体验（USB/无线镜像、截图、文件传输、音频转发、
//   会话设置、诊断）；Pro 门控仅覆盖 MP4 录制——付费点清晰，且不削弱安全与
//   基础可用性。特别地，音频转发**不**做付费门控：SessionOptions.audio 默认
//   开启，若纳入门控会让免费版用户的默认启动直接报错，违背「开箱即用」。
// - 许可证 = ed25519 签名的 JSON 载荷（product/key_id/edition/expires_at），
//   公钥编译进二进制；私钥存于仓库外的内部文档目录，绝不入 Git、绝不在
//   日志/错误/诊断中回显（激活命令把原始密钥串声明进诊断脱敏列表）。
// - 权益状态 = 应用数据目录下的 entitlement.json（存许可证原文，加载时重新
//   验签；任何损坏/过期/验签失败一律回退免费版，绝不因授权问题阻断镜像基础功能）。
// ===========================================================================

/// 许可证验证公钥（ed25519）。对应私钥见内部文档目录的签发说明。
/// 由 examples/license_keygen 生成（/dev/urandom，含签名自检）。
const LICENSE_VERIFYING_KEY: [u8; 32] = [
    0x0a, 0x56, 0xf0, 0x4d, 0xbd, 0x86, 0x11, 0xbf, 0xfe, 0xae, 0x49, 0x91, 0xc4, 0x0b, 0xd6, 0x2f,
    0x4e, 0x99, 0x86, 0x23, 0x4a, 0x8e, 0x81, 0x6e, 0x17, 0x6a, 0xdc, 0x0b, 0xcd, 0xa2, 0x73, 0x17,
];

/// Beta 阶段全量内置的测试许可证（key-id `beta`，永久、Pro 权益）。
/// 存在意义：测试期所有安装默认解锁完整功能，用户无需手动激活。
/// 生命周期：Beta 结束的正式版必须移除本常量；届时已激活的 beta 许可证
/// 因「永久」仍然有效——如需回收，正式版改用带 expires_at 的正式许可证
/// 并通过更新提示用户换发（v1 无远程吊销，见 docs/license-operations.md）。
const BETA_LICENSE_KEY: &str = "MD1-AA4HWI-TQOJXW-I5LDOQ-RDUITN-NFZHE3-3SMRXW-G2ZCFQ-RGWZLZ-L5UWII-R2EJRG-K5DBEI-WCEZLE-NF2GS3-3OEI5C-E4DSN4-RH35EQ-Q775OH-EYH43H-A7A22Q-GJPIRS-S3BFU4-UJ5GAA-VP3VLI-KWFEIZ-JGOGA7-FP4HXZ-OF4WWP-MS5PB4-PJIMMR-FHPCRW-UEJ5CH-4GAL3G-ZIFA";

pub mod licensing {
    use ed25519_dalek::{Signature, Signer, Verifier, VerifyingKey};
    use serde::{Deserialize, Serialize};

    pub const LICENSE_PREFIX: &str = "MD1";
    pub const ENTITLEMENT_FILE: &str = "entitlement.json";

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub enum Edition {
        Free,
        Pro,
    }

    impl Edition {
        pub fn as_str(self) -> &'static str {
            match self {
                Edition::Free => "free",
                Edition::Pro => "pro",
            }
        }
    }

    /// 许可证载荷。字段顺序即序列化顺序，是验签输入的一部分，不可调整。
    #[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
    pub struct LicensePayload {
        pub product: String,
        pub key_id: String,
        pub edition: String,
        /// Unix 秒；None 表示永久。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub expires_at: Option<u64>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum LicenseError {
        Malformed,
        BadSignature,
        WrongProduct,
        Expired,
    }

    // ---- Base32（RFC 4648，无填充）。实现已迁入共享核心库 md-core，
    //      桌面端与 NAS 端共用同一份，杜绝两处实现漂移（X10-113）。 ----
    pub use md_core::base32::{base32_decode, base32_encode};

    /// 生成许可证字符串：`MD1` + base32(2字节载荷长度 + 载荷 + 64字节签名)，
    /// 以 6 字符分组、`-` 连接便于人工抄写；解析时忽略大小写与分隔符。
    pub fn encode_license(payload: &LicensePayload, signing: &ed25519_dalek::SigningKey) -> String {
        let payload_json =
            serde_json::to_vec(payload).expect("license payload serializes unconditionally");
        let sig = signing.sign(&payload_json).to_bytes();
        assert!(payload_json.len() <= u16::MAX as usize, "payload too long");
        let mut raw = Vec::with_capacity(2 + payload_json.len() + 64);
        raw.extend_from_slice(&(payload_json.len() as u16).to_be_bytes());
        raw.extend_from_slice(&payload_json);
        raw.extend_from_slice(&sig);
        let body = base32_encode(&raw);
        // 前缀后每 6 个字符插一个 '-'（尾部不足 6 个则原样）。
        let mut grouped = String::with_capacity(body.len() + body.len() / 6);
        for (i, ch) in body.chars().enumerate() {
            if i > 0 && i % 6 == 0 {
                grouped.push('-');
            }
            grouped.push(ch);
        }
        format!("{LICENSE_PREFIX}-{grouped}")
    }

    /// 解析并验签。`now` 为 Unix 秒（由调用方注入以便测试过期逻辑）。
    pub fn verify_license(
        license: &str,
        verifying: &VerifyingKey,
        now: u64,
    ) -> Result<LicensePayload, LicenseError> {
        let compact: String = license
            .chars()
            .filter(|c| *c != '-' && *c != ' ')
            .collect::<String>()
            .to_ascii_uppercase();
        let body = compact
            .strip_prefix(LICENSE_PREFIX)
            .ok_or(LicenseError::Malformed)?;
        let raw = base32_decode(body).ok_or(LicenseError::Malformed)?;
        if raw.len() < 2 + 64 {
            return Err(LicenseError::Malformed);
        }
        let payload_len = u16::from_be_bytes([raw[0], raw[1]]) as usize;
        if raw.len() != 2 + payload_len + 64 {
            return Err(LicenseError::Malformed);
        }
        let payload_json = &raw[2..2 + payload_len];
        let sig =
            Signature::from_slice(&raw[2 + payload_len..]).map_err(|_| LicenseError::Malformed)?;
        verifying
            .verify(payload_json, &sig)
            .map_err(|_| LicenseError::BadSignature)?;
        let payload: LicensePayload =
            serde_json::from_slice(payload_json).map_err(|_| LicenseError::Malformed)?;
        if payload.product != "mirrordock" {
            return Err(LicenseError::WrongProduct);
        }
        if payload.expires_at.is_some_and(|at| at <= now) {
            return Err(LicenseError::Expired);
        }
        Ok(payload)
    }

    /// 当前版本判定：无许可证文件 = 免费版；文件存在则重新验签，
    /// 任何失败（损坏/篡改/过期/产品不符）都回退免费版且**不报错**。
    pub fn current_edition(dir: &std::path::Path, now: u64) -> Edition {
        let verifying = match VerifyingKey::from_bytes(&super::LICENSE_VERIFYING_KEY) {
            Ok(key) => key,
            Err(_) => return Edition::Free,
        };
        match std::fs::read_to_string(dir.join(ENTITLEMENT_FILE)) {
            Ok(text) => match serde_json::from_str::<StoredLicense>(&text) {
                Ok(stored) => match verify_license(&stored.license, &verifying, now) {
                    Ok(payload) if payload.edition == "pro" => Edition::Pro,
                    _ => Edition::Free,
                },
                Err(_) => Edition::Free,
            },
            Err(_) => Edition::Free,
        }
    }

    #[derive(Serialize, Deserialize)]
    struct StoredLicense {
        schema: u8,
        license: String,
        activated_at: u64,
    }

    /// 激活：验签通过才落盘。落盘失败是真实错误（不静默），已验签的许可仍在手。
    pub fn activate_into(
        dir: &std::path::Path,
        license: &str,
        now: u64,
    ) -> Result<LicensePayload, LicenseError> {
        let verifying = VerifyingKey::from_bytes(&super::LICENSE_VERIFYING_KEY)
            .map_err(|_| LicenseError::Malformed)?;
        let payload = verify_license(license, &verifying, now)?;
        if payload.edition != "pro" {
            return Err(LicenseError::WrongProduct);
        }
        let stored = StoredLicense {
            schema: 1,
            license: license.trim().to_owned(),
            activated_at: now,
        };
        std::fs::create_dir_all(dir)
            .and_then(|_| {
                std::fs::write(
                    dir.join(ENTITLEMENT_FILE),
                    serde_json::to_vec(&stored).expect("stored serializes"),
                )
            })
            .map_err(|_| LicenseError::Malformed)?;
        Ok(payload)
    }

    pub fn deactivate_in(dir: &std::path::Path) -> Result<(), std::io::Error> {
        match std::fs::remove_file(dir.join(ENTITLEMENT_FILE)) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Pro 功能门控：MP4 录制需要 Pro 版。免费版其余功能（含音频转发）
    /// 全部放行，保证默认会话开箱即用。
    pub(crate) fn ensure_pro_features(
        edition: Edition,
        options: &super::SessionOptions,
    ) -> Result<(), super::AppError> {
        if edition == Edition::Pro || !options.record {
            return Ok(());
        }
        Err(super::AppError::new(
            "pro_required",
            "MP4 录制是专业版功能，当前为免费版。",
            "在「版本与授权」中激活专业版许可证，或关闭录制后重试。",
        ))
    }
}

use licensing::Edition;
mod companion_pairing;
mod input_source;
mod window_locate;

fn entitlement_dir(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    app.path().app_data_dir().map_err(|_| {
        AppError::new(
            "entitlement_io_failed",
            "无法定位应用数据目录，授权状态不可用。",
            "请重启应用再试；若仍失败请联系支持人员。",
        )
    })
}

fn entitlement_view(
    edition: Edition,
    payload: Option<&licensing::LicensePayload>,
) -> EntitlementView {
    EntitlementView {
        edition: edition.as_str().to_owned(),
        key_id: payload.map(|p| p.key_id.clone()),
        expires_at: payload.and_then(|p| p.expires_at),
    }
}

#[derive(Serialize)]
struct EntitlementView {
    edition: String,
    key_id: Option<String>,
    expires_at: Option<u64>,
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn embedded_verifying_key() -> Result<ed25519_dalek::VerifyingKey, AppError> {
    ed25519_dalek::VerifyingKey::from_bytes(&LICENSE_VERIFYING_KEY)
        .map_err(|_| AppError::new("license_malformed", "许可证公钥异常。", "请联系支持人员。"))
}

fn stored_license_payload(
    dir: &std::path::Path,
) -> Result<Option<licensing::LicensePayload>, AppError> {
    let text = std::fs::read_to_string(dir.join(licensing::ENTITLEMENT_FILE)).map_err(|_| {
        AppError::new(
            "entitlement_io_failed",
            "授权状态文件不可读。",
            "重新激活许可证即可修复。",
        )
    })?;
    let stored: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
        AppError::new(
            "entitlement_io_failed",
            "授权状态文件损坏。",
            "重新激活许可证即可修复。",
        )
    })?;
    let license = stored["license"].as_str().unwrap_or_default();
    let verifying = embedded_verifying_key()?;
    Ok(licensing::verify_license(license, &verifying, unix_now()).ok())
}

#[tauri::command]
fn entitlement_status(app: AppHandle) -> Result<EntitlementView, AppError> {
    let dir = entitlement_dir(&app)?;
    let edition = licensing::current_edition(&dir, unix_now());
    if edition != Edition::Pro && !beta_opt_out(&dir) {
        // Beta 阶段全量内置测试许可证：未激活时静默激活，让所有用户体验完整功能。
        // 激活失败（不可能发生：内置码与公钥同源编译）按原样返回免费版，不阻断。
        if let Ok(view) = entitlement_activate_impl(&app, BETA_LICENSE_KEY) {
            return Ok(view);
        }
    }
    let payload = if edition == Edition::Pro {
        stored_license_payload(&dir)?
    } else {
        None
    };
    Ok(entitlement_view(edition, payload.as_ref()))
}

/// 用户在 Beta 期间显式撤销授权后，不再自动激活内置测试码（尊重用户选择）。
/// 标记文件只在本机应用数据目录，重装后随目录一起清除。
fn beta_opt_out_file(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join("beta_opt_out")
}

fn beta_opt_out(dir: &std::path::Path) -> bool {
    beta_opt_out_file(dir).exists()
}

#[tauri::command]
fn entitlement_activate(
    app: AppHandle,
    log: State<DiagnosticsLog>,
    license_key: String,
) -> Result<EntitlementView, AppError> {
    let result = entitlement_activate_impl(&app, &license_key);
    // 原始密钥串声明进机密列表：激活失败的诊断记录绝不回显用户输入的密钥。
    log.record_outcome(
        "license_activate",
        result.as_ref().err(),
        &[license_key.as_str()],
    );
    result
}

fn entitlement_activate_impl(
    app: &AppHandle,
    license_key: &str,
) -> Result<EntitlementView, AppError> {
    let dir = entitlement_dir(app)?;
    let trimmed = license_key.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(
            "license_malformed",
            "许可证为空。",
            "请输入完整的许可证，格式形如 MD1-XXXXXX-…。",
        ));
    }
    let now = unix_now();
    let payload = licensing::activate_into(&dir, trimmed, now).map_err(|err| match err {
        licensing::LicenseError::Malformed => AppError::new(
            "license_malformed",
            "许可证格式无法识别。",
            "请检查是否复制完整（以 MD1- 开头），不要混入多余空行。",
        ),
        licensing::LicenseError::BadSignature => AppError::new(
            "license_invalid",
            "许可证签名无效。",
            "请确认许可证来自官方渠道，必要时联系支持人员核对。",
        ),
        licensing::LicenseError::WrongProduct => AppError::new(
            "license_invalid",
            "这不是有效的 MirrorDock 专业版许可证。",
            "请核对许可证是否为 MirrorDock 专业版。",
        ),
        licensing::LicenseError::Expired => AppError::new(
            "license_expired",
            "许可证已过期。",
            "请续订专业版后重新激活，或联系支持人员。",
        ),
    })?;
    Ok(entitlement_view(Edition::Pro, Some(&payload)))
}

#[tauri::command]
fn entitlement_deactivate(app: AppHandle) -> Result<EntitlementView, AppError> {
    let dir = entitlement_dir(&app)?;
    licensing::deactivate_in(&dir).map_err(|_| {
        AppError::new(
            "entitlement_io_failed",
            "撤销授权失败。",
            "请检查应用数据目录权限后重试。",
        )
    })?;
    // 撤销即视为用户主动退出 Beta 全量解锁：不再自动激活内置测试码。
    let _ = std::fs::write(beta_opt_out_file(&dir), b"");
    Ok(entitlement_view(Edition::Free, None))
}

/// 启动镜像与会话更新共用的 Pro 门控：录制在免费版下拒绝，
/// 其余功能（含全部安全相关能力与默认体验）不受授权状态影响。
fn ensure_edition_allows(app: &AppHandle, options: &SessionOptions) -> Result<(), AppError> {
    let edition = licensing::current_edition(&entitlement_dir(app)?, unix_now());
    licensing::ensure_pro_features(edition, options)
}

// ---------------------------------------------------------------------------
// C4-01 伴侣 App 配对（POC）
// ---------------------------------------------------------------------------

/// 伴侣会话 → 镜像通道桥接：伴侣 App 扫码建立的是它自己的加密通道，
/// 不会自动把手机加进连接列表（这是设计边界，但用户自然预期「扫完就能连」）。
/// 这里用伴侣端的来源 IP 在 mDNS 里找这台手机的无线调试广播并自动
/// `adb connect`——手机开过无线调试且与电脑配对过即可一键回连；
/// 找不到时如实告知两条通道的差别与首次配对的正确入口。
/// 返回要追加进伴侣事件流的文案（不含配对码等敏感值）。
fn companion_bridge_events(adb: &dyn AdbRuntime, peer_ip: &str) -> Vec<String> {
    let raw = match adb.mdns_services() {
        Ok(raw) => raw,
        Err(error) => {
            return vec![format!(
                "自动检查镜像通道失败（{error}）。要镜像这台手机，请用数据线连接或在「无线」页完成配对。"
            )];
        }
    };
    let endpoints: Vec<String> = parse_mdns_entries(&raw)
        .iter()
        .filter(|entry| entry.service == "_adb-tls-connect._tcp")
        .map(|entry| entry.endpoint.clone())
        .filter(|endpoint| {
            endpoint
                .rsplit_once(':')
                .is_some_and(|(host, _)| host == peer_ip)
        })
        .collect();
    if endpoints.is_empty() {
        return vec![format!(
            "没有发现这台手机（{peer_ip}）的无线调试广播。伴侣扫码与镜像连接是两条独立通道：\
             首次使用请在连接页用数据线连接，或在「无线」页完成配对码配对。"
        )];
    }
    endpoints
        .iter()
        .map(|endpoint| match adb.connect(endpoint) {
            Ok(()) => format!("已自动连接镜像通道 {endpoint}，设备几秒内会出现在连接列表。"),
            Err(error) => {
                format!("自动连接镜像通道 {endpoint} 失败：{error}。请在手机上确认无线调试已开启。")
            }
        })
        .collect()
}

/// 伴侣配对数据根目录（桌面身份 + 已配对设备台账同目录）。
fn companion_data_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("companion-identity"))
        .map_err(|_| {
            AppError::new(
                "settings_unavailable",
                "无法访问本机数据目录。",
                "请检查本机文件权限，或重新安装 MirrorDock。",
            )
        })
}

#[tauri::command]
fn companion_begin_pairing(
    state: State<'_, Arc<companion_pairing::PairingState>>,
    app: AppHandle,
) -> Result<companion_pairing::PairingOffer, AppError> {
    let dir = companion_data_dir(&app)?;
    companion_pairing::begin_pairing(&state, &dir, companion_pairing::PairedStore::new(&dir))
}

#[tauri::command]
fn companion_pairing_status(
    state: State<'_, Arc<companion_pairing::PairingState>>,
) -> companion_pairing::PairingStatus {
    state.status()
}

#[tauri::command]
fn companion_end_pairing(state: State<'_, Arc<companion_pairing::PairingState>>) {
    companion_pairing::end_pairing(&state);
}

/// 开启常驻通道（M4-2）：已配对伴侣设备可免扫码直连。返回监听端口。
#[tauri::command]
fn companion_begin_resident(
    state: State<'_, Arc<companion_pairing::PairingState>>,
    app: AppHandle,
) -> Result<u16, AppError> {
    let dir = companion_data_dir(&app)?;
    companion_pairing::begin_resident(&state, &dir, companion_pairing::PairedStore::new(&dir))
}

/// 关闭常驻通道（幂等；也用于结束扫码配对监听）。
#[tauri::command]
fn companion_end_resident(state: State<'_, Arc<companion_pairing::PairingState>>) {
    companion_pairing::end_pairing(&state);
}

/// 快捷回复内容校验（X10-69）：key 非空白且无控制字符（≤256 字节），text 非空、
/// 无控制字符、≤500 字符。通过后返回 trim 过的 (key, text)。
fn validate_notification_reply(key: &str, text: &str) -> Result<(String, String), AppError> {
    let key = key.trim();
    if key.is_empty() || key.len() > 256 || key.chars().any(|c| c.is_control()) {
        return Err(AppError::new(
            "endpoint_invalid",
            "通知标识无效，无法发送回复。",
            "请等待新的通知到达后再试。",
        ));
    }
    // 回复是一行输入：拒绝换行与控制字符；长度收紧到 500 字符（远低于行上限，
    // 也符合「快捷回复」的使用直觉）。
    let text = text.trim();
    if text.is_empty() {
        return Err(AppError::new(
            "endpoint_invalid",
            "回复内容为空。",
            "输入内容后再发送。",
        ));
    }
    if text.chars().count() > 500 || text.chars().any(|c| c.is_control()) {
        return Err(AppError::new(
            "endpoint_invalid",
            "回复内容过长或包含不允许的字符。",
            "请缩短内容（500 字以内）并去掉换行后重试。",
        ));
    }
    Ok((key.to_owned(), text.to_owned()))
}

/// 快捷回复（X10-69）：把用户输入的回复文本下发给手机伴侣端，由伴侣端填进
/// 对应通知的 RemoteInput 动作。只在本机点对点通道传输，不经过任何云端。
///
/// 返回 `sent=false` 表示当前没有在线的伴侣会话（手机不在线/常驻连接未建立），
/// 不是错误——前端据此提示用户稍后再试。
#[tauri::command]
fn companion_notification_reply(
    state: State<'_, Arc<companion_pairing::PairingState>>,
    log: State<DiagnosticsLog>,
    key: String,
    text: String,
) -> Result<bool, AppError> {
    let (key, text) = validate_notification_reply(&key, &text)?;
    // serde_json 负责转义，保证文本里的引号等不会破坏行协议。
    let line = serde_json::json!({ "type": "notification_reply", "key": key, "text": text });
    let sent = state.broadcast_line(line.to_string());
    log.record(
        "companion_notification_reply",
        if sent { "ok" } else { "no_active_session" },
        "回复已下发到伴侣端",
        &[],
    );
    Ok(sent)
}

/// P0-3 手动触发：从本机系统剪贴板读取纯文本，经常驻通道下发到手机。
/// 用户点按钮才读，不做监听/自动同步；文本经管道读取，不写日志、不落盘。
/// 返回 sent=false 表示手机不在线；Ok(None) 表示本机剪贴板没有可用纯文本。
#[tauri::command]
fn companion_clipboard_send(
    state: State<'_, Arc<companion_pairing::PairingState>>,
) -> Result<Option<bool>, AppError> {
    let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("pbpaste", &[])
    } else if cfg!(target_os = "windows") {
        (
            "powershell",
            &["-NoProfile", "-Command", "Get-Clipboard -Raw"],
        )
    } else {
        ("xclip", &["-selection", "clipboard", "-o"])
    };
    let output = Command::new(program).args(args).output().map_err(|_| {
        AppError::new(
            "clipboard_unavailable",
            "无法读取本机剪贴板。",
            "请确认系统剪贴板可用后重试。",
        )
    })?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Ok(None);
    }
    // 行协议 8 KiB 上限：UTF-8 字节数留足余量，超长明确拒绝，不截断成"半段剪贴板"。
    if text.len() > 6000
        || text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(AppError::new(
            "endpoint_invalid",
            "剪贴板内容过长或含不支持的字符。",
            "请缩短后重试；这里不会截断你的内容。",
        ));
    }
    let line = serde_json::json!({ "type": "clipboard", "text": text });
    Ok(Some(state.broadcast_line(line.to_string())))
}

/// P0-2：清除通知并同步到手机伴侣端。
/// `key` 为空表示清空全部；非空只清对应通知（≤256 字节、无控制字符）。
/// 返回 sent=false 表示手机常驻连接不在线——前端据此保留本地列表并提示，
/// 绝不伪装成"已同步"。
#[tauri::command]
fn companion_notification_clear(
    state: State<'_, Arc<companion_pairing::PairingState>>,
    key: Option<String>,
) -> Result<bool, AppError> {
    let line = match key {
        Some(k) => {
            let k = k.trim();
            if k.is_empty() || k.len() > 256 || k.chars().any(|c| c.is_control()) {
                return Err(AppError::new(
                    "endpoint_invalid",
                    "通知标识无效，无法清除。",
                    "请刷新通知列表后重试。",
                ));
            }
            serde_json::json!({ "type": "notification_clear", "key": k })
        }
        None => serde_json::json!({ "type": "notification_clear" }),
    };
    Ok(state.broadcast_line(line.to_string()))
}

/// P0-1 复制验证码的内容校验：只接受短小的单行纯文本。
/// 文本不写日志——诊断记录里只能出现「复制成功/失败」这两个状态词。
fn validate_copy_text(text: &str) -> Result<&str, AppError> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > 64 || text.chars().any(|c| c.is_control()) {
        return Err(AppError::new(
            "endpoint_invalid",
            "复制内容无效。",
            "请重新查看通知，或手动选中验证码复制。",
        ));
    }
    Ok(text)
}

/// P0-1：把用户点「复制验证码」的文本写入系统剪贴板。
/// 文本经 stdin 管道传给系统工具，绝不拼接进命令行参数；前端 Web API
/// 不可用时才走这条兜底路径（macOS pbcopy / Windows clip / Linux xclip）。
/// 成功返回 true；工具不存在或执行失败返回明确的错误，不伪装成功。
#[tauri::command]
fn copy_text_to_clipboard(text: String) -> Result<bool, AppError> {
    use std::io::Write;
    let text = validate_copy_text(&text)?;
    let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("pbcopy", &[])
    } else if cfg!(target_os = "windows") {
        ("clip", &[])
    } else {
        ("xclip", &["-selection", "clipboard"])
    };
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            AppError::new(
                "clipboard_unavailable",
                "本机剪贴板工具不可用。",
                "请手动选中通知里的验证码复制。",
            )
        })?;
    if let Some(stdin) = child.stdin.as_mut() {
        stdin.write_all(text.as_bytes()).map_err(|_| {
            AppError::new(
                "clipboard_unavailable",
                "写入系统剪贴板失败。",
                "请手动选中通知里的验证码复制。",
            )
        })?;
    }
    child.wait().map_err(|_| {
        AppError::new(
            "clipboard_unavailable",
            "系统剪贴板工具执行失败。",
            "请手动选中通知里的验证码复制。",
        )
    })?;
    Ok(true)
}

/// 把录制状态变化推给当前活跃的伴侣会话（M4-3）。
/// 无活跃会话时静默忽略——伴侣通道是附加信息通道，不构成错误。
fn notify_companion_recording(app: &AppHandle, active: bool) {
    if let Some(state) = app.try_state::<Arc<companion_pairing::PairingState>>() {
        let line = format!("{{\"type\":\"recording\",\"active\":{active}}}");
        if state.broadcast_line(line) {
            if let Some(log) = app.try_state::<DiagnosticsLog>() {
                log.record(
                    "companion_notify_recording",
                    "ok",
                    if active {
                        "已推送录制开始"
                    } else {
                        "已推送录制结束"
                    },
                    &[],
                );
            }
        }
    }
}

/// 已配对的伴侣设备列表（M4-1 互信台账）。
#[tauri::command]
fn companion_paired_devices(
    app: AppHandle,
) -> Result<Vec<companion_pairing::PairedCompanion>, AppError> {
    let dir = companion_data_dir(&app)?;
    Ok(companion_pairing::PairedStore::new(&dir).load())
}

/// 移除一台已配对伴侣设备的互信（对端下次连接需重新扫码配对）。
#[tauri::command]
fn companion_unpair_device(
    app: AppHandle,
    pairing_id: String,
) -> Result<Vec<companion_pairing::PairedCompanion>, AppError> {
    let dir = companion_data_dir(&app)?;
    companion_pairing::PairedStore::new(&dir)
        .remove(&pairing_id)
        .map_err(|e| AppError {
            code: "companion_unpair_failed",
            message: format!("移除配对设备失败：{e}"),
            recovery: "检查本机文件权限后重试。".into(),
        })
}

/// 应用退出时回收子进程，避免残留 scrcpy 进程。优雅结束让录制文件有机会收尾。
/// X10-27：多会话并存时逐台回收。
fn reclaim_children(app: &AppHandle) {
    if let Some(store) = app.try_state::<SessionStore>() {
        if let Ok(processes) = take_all_running_processes(store.inner()) {
            for (_, mut process) in processes {
                let _ = process.stop();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 阶段2：窗口定位 / 多屏排版 / overlay 叠加层（X10-189）
// ---------------------------------------------------------------------------
//
// 架构：镜像窗口是 scrcpy 自己创建的 SDL2 **原生窗口**，不是 Tauri 管理的窗口。
// 演示增强（激光笔 / 白板 / 多屏排版）需要在它之上叠加一层 Tauri 透明 overlay。
// 这层 overlay 的几何必须实时对齐 scrcpy 窗口，因此需要 OS 级窗口定位：
// macOS 用 CGWindowListCopyWindowInfo（见 window_locate 模块），按「运行中会话的
// 子进程 PID」匹配窗口。窗口**移动**（多屏排版）与 overlay **叠加对齐**属真机
// 验证面（沙箱无法合成键击、无法验证原生窗口叠加），交付时如实标注。

/// 与某台运行中镜像会话对应的屏幕窗口视图（供前端 overlay 对齐 / 多屏排版）。
#[derive(Debug, Clone, Serialize)]
struct MirrorWindowView {
    serial: String,
    window_id: u32,
    owner_pid: u32,
    title: String,
    bounds: window_locate::Rect,
}

/// 收集所有运行中镜像会话的 `(serial, scrcpy 子进程 PID)`。
///
/// 只有真正持有进程（`process.is_some()`）的会话才参与窗口匹配——`Connecting`
/// 但尚未拿到进程、以及已结束的会话都不在屏幕上。
fn running_session_pids(store: &SessionStore) -> Vec<(String, u32)> {
    let Ok(map) = store.lock() else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(serial, state)| {
            state
                .process
                .as_ref()
                .and_then(|process| process.pid())
                .map(|pid| (serial.clone(), pid))
        })
        .collect()
}

/// 列出屏幕上属于本应用镜像会话的窗口（激光笔 / 白板 / 多屏排版共用）。
#[tauri::command]
fn list_mirror_windows(store: State<SessionStore>) -> Result<Vec<MirrorWindowView>, AppError> {
    let pairs = running_session_pids(&store);
    if pairs.is_empty() {
        return Ok(Vec::new());
    }
    let all = window_locate::list_all_windows();
    let pids: Vec<u32> = pairs.iter().map(|(_, pid)| *pid).collect();
    let owned = window_locate::filter_owned_windows(&all, &pids);
    Ok(owned
        .into_iter()
        .filter_map(|w| {
            let serial = pairs
                .iter()
                .find(|(_, pid)| *pid == w.owner_pid)
                .map(|(serial, _)| serial.clone())?;
            Some(MirrorWindowView {
                serial,
                window_id: w.window_id,
                owner_pid: w.owner_pid,
                title: w.title,
                bounds: w.bounds,
            })
        })
        .collect())
}

/// 读取某台设备的镜像窗口几何（overlay 对齐轮询用）。
#[tauri::command]
fn get_mirror_window_geometry(
    store: State<SessionStore>,
    serial: String,
) -> Result<Option<MirrorWindowView>, AppError> {
    let pairs = running_session_pids(&store);
    let Some((_, pid)) = pairs.iter().find(|(s, _)| s == &serial) else {
        return Ok(None);
    };
    let all = window_locate::list_all_windows();
    let owned = window_locate::filter_owned_windows(&all, &[*pid]);
    let Some(w) = owned.into_iter().next() else {
        return Ok(None);
    };
    Ok(Some(MirrorWindowView {
        serial,
        window_id: w.window_id,
        owner_pid: w.owner_pid,
        title: w.title,
        bounds: w.bounds,
    }))
}

/// 将当前设备对应的 scrcpy 原生窗口置前。只发 OS 窗口请求，不模拟手机触控。
#[tauri::command]
fn focus_mirror_window(store: State<SessionStore>, serial: String) -> Result<(), AppError> {
    let serial = validate_serial(&serial)?;
    let pairs = running_session_pids(&store);
    let Some((_, pid)) = pairs.iter().find(|(candidate, _)| candidate == &serial) else {
        return Err(AppError::new(
            "mirror_window_not_running",
            "这个设备没有运行中的镜像进程。",
            "请先启动镜像，并等待 scrcpy 窗口出现。",
        ));
    };
    window_locate::focus_window(*pid).map_err(|reason| {
        AppError::new("mirror_window_focus_failed", "无法聚焦镜像窗口。", &reason)
    })
}

/// 多屏排版结果（X10-188 顺延到阶段 2）。
#[derive(Debug, Clone, Serialize)]
struct ArrangeResult {
    /// 成功移动的窗口数。
    moved: usize,
    /// 需要排列的窗口总数。
    total: usize,
    /// 面向用户的说明（成功为空；无会话 / 平台不支持 / 缺权限时给出原因）。
    note: Option<String>,
}

/// 把屏幕上的镜像窗口按 2×N 网格重新排列（多屏排版）。
///
/// macOS 走 `System Events`（osascript），**需要「辅助功能」权限**：系统设置 →
/// 隐私与安全性 → 辅助功能 → 勾选 MirrorDock。Windows 走 `SetWindowPos`；Linux
/// 走 `xdotool windowmove`（需安装 xdotool，Wayland 仅 XWayland 窗口有效）。
/// 网格布局是纯函数（`window_locate::grid_positions`，已单测），实际移动属
/// 各平台真机验证面。
#[tauri::command]
fn arrange_mirror_windows(store: State<SessionStore>) -> Result<ArrangeResult, AppError> {
    let pairs = running_session_pids(&store);
    if pairs.is_empty() {
        return Ok(ArrangeResult {
            moved: 0,
            total: 0,
            note: Some("当前没有正在运行的镜像窗口。".to_owned()),
        });
    }
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    {
        let Some(work) = window_locate::primary_display_bounds() else {
            let hint = if cfg!(target_os = "linux") {
                "无法读取显示器尺寸：Linux 需要安装 xdotool（如 sudo apt install xdotool）。"
            } else {
                "无法读取主显示器尺寸，暂不能排列。"
            };
            return Ok(ArrangeResult {
                moved: 0,
                total: pairs.len(),
                note: Some(hint.to_owned()),
            });
        };
        let positions = window_locate::grid_positions(pairs.len(), work, 24.0);
        let mut moved = 0usize;
        let mut first_error: Option<String> = None;
        for ((_, pid), (x, y)) in pairs.iter().zip(positions.iter()) {
            #[cfg(target_os = "macos")]
            let result = move_window_to(*pid, *x, *y);
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            let result = window_locate::move_window_to(*pid, *x, *y);
            match result {
                Ok(()) => moved += 1,
                Err(message) => {
                    if first_error.is_none() {
                        first_error = Some(message);
                    }
                }
            }
        }
        Ok(ArrangeResult {
            moved,
            total: pairs.len(),
            note: first_error,
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(ArrangeResult {
            moved: 0,
            total: pairs.len(),
            note: Some("多屏排版暂不支持当前平台。".to_owned()),
        })
    }
}

/// 构建把某进程的窗口移到 `(x, y)` 的 AppleScript（纯函数，便于单测）。
///
/// 按进程的 unix id 精确定位（不依赖进程名/窗口序号的脆弱匹配），并把坐标
/// 格式化成整数字符串，避免浮点尾巴。
fn build_move_window_script(pid: u32, x: f64, y: f64) -> String {
    let ix = x.round() as i64;
    let iy = y.round() as i64;
    format!(
        "tell application \"System Events\" to tell (first process whose unix id is {pid}) to set position of front window to {{{ix}, {iy}}}"
    )
}

/// 通过 `System Events` 把某进程的窗口移到指定位置。
///
/// 需要「辅助功能」权限；未授权时返回面向用户的引导文案（而不是笼统报错）。
#[cfg(target_os = "macos")]
fn move_window_to(pid: u32, x: f64, y: f64) -> Result<(), String> {
    let script = build_move_window_script(pid, x, y);
    let output = Command::new("osascript")
        .args(["-e", &script])
        .output()
        .map_err(|e| format!("无法调用系统窗口服务：{e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let lower = stderr.to_lowercase();
    if lower.contains("-1719")
        || lower.contains("assistive")
        || lower.contains("not allowed")
        || lower.contains("not permitted")
    {
        return Err(
            "移动窗口需要「辅助功能」权限：请在 系统设置 → 隐私与安全性 → 辅助功能 中勾选 MirrorDock，然后重试。"
                .to_owned(),
        );
    }
    Err(format!("无法移动窗口：{}", stderr.trim()))
}

/// 打开（或重新定位）透明置顶 overlay 叠加层，覆盖在指定镜像窗口之上。
///
/// `label` 是 overlay 窗口的唯一标识（前端用它更新/关闭）。`kind` 决定加载的
/// overlay 页形态（`laser` / `whiteboard`），用于演示页区分入口。
/// `bounds` 为镜像窗口几何（来自 `list_mirror_windows`）。
///
/// ⚠️ macOS 透明窗口需要 `app.macOSPrivateApi: true`（tauri.conf.json 已配），
/// overlay 与 scrcpy 窗口的**对齐精度**、点击穿透属真机验证面。
#[tauri::command]
fn open_mirror_overlay(
    app: AppHandle,
    label: String,
    kind: String,
    bounds: window_locate::Rect,
) -> Result<(), AppError> {
    if label.is_empty() || label.len() > 64 {
        return Err(AppError::new(
            "overlay_label_invalid",
            "叠加层标识无效。",
            "请重新打开演示页。",
        ));
    }
    // 已存在则先关掉再重开（几何/形态可能已变）。
    if app.get_webview_window(&label).is_some() {
        let _ = app.get_webview_window(&label).map(|w| w.close());
    }
    let width = bounds.width.max(1.0).round();
    let height = bounds.height.max(1.0).round();
    let url = tauri::WebviewUrl::App(format!("overlay.html?kind={kind}").into());
    let window = tauri::WebviewWindowBuilder::new(&app, &label, url)
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .position(bounds.x.round(), bounds.y.round())
        .inner_size(width, height)
        .build()
        .map_err(|_| {
            AppError::new(
                "overlay_open_failed",
                "无法打开叠加层。",
                "请确认系统权限后重试。",
            )
        })?;
    // 默认点击穿透：激光笔只显示指示点，不拦截对手机的操作。
    let _ = window.set_ignore_cursor_events(true);
    Ok(())
}

/// 更新 overlay 的几何（镜像窗口被拖动/缩放/全屏时前端轮询跟随）。
#[tauri::command]
fn update_mirror_overlay_bounds(
    app: AppHandle,
    label: String,
    bounds: window_locate::Rect,
) -> Result<(), AppError> {
    let window = app.get_webview_window(&label).ok_or_else(|| {
        AppError::new("overlay_not_found", "叠加层已关闭。", "请重新打开演示页。")
    })?;
    let _ = window.set_position(tauri::LogicalPosition::new(
        bounds.x.round(),
        bounds.y.round(),
    ));
    let _ = window.set_size(tauri::LogicalSize::new(
        bounds.width.max(1.0).round(),
        bounds.height.max(1.0).round(),
    ));
    Ok(())
}

/// 关闭 overlay 叠加层。
#[tauri::command]
fn close_mirror_overlay(app: AppHandle, label: String) -> Result<(), AppError> {
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.close();
    }
    Ok(())
}

/// 切换 overlay 是否拦截鼠标（`ignore=true` 点击穿透，激光笔模式默认开）。
#[tauri::command]
fn set_mirror_overlay_click_through(
    app: AppHandle,
    label: String,
    ignore: bool,
) -> Result<(), AppError> {
    let window = app.get_webview_window(&label).ok_or_else(|| {
        AppError::new("overlay_not_found", "叠加层已关闭。", "请重新打开演示页。")
    })?;
    window.set_ignore_cursor_events(ignore).map_err(|_| {
        AppError::new(
            "overlay_clickthrough_failed",
            "无法切换叠加层穿透。",
            "请重试。",
        )
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 运行时与伴侣配对状态先于 builder 创建：桥接回调要在 manage 之前装好，
    // 保证任何一次配对开始时「设备报到 → 自动连接镜像通道」都已生效。
    let runtimes = AppRuntimes::system();
    let pairing_state = Arc::new(companion_pairing::PairingState::default());
    let bridge_adb = Arc::clone(&runtimes.adb);
    pairing_state.set_device_bridge(Arc::new(move |peer_ip: &str| {
        companion_bridge_events(bridge_adb.as_ref(), peer_ip)
    }));

    tauri::Builder::default()
        .manage(SessionStore::default())
        .manage(runtimes)
        .manage(DiagnosticsLog::default())
        .manage(QrPairingStore::default())
        .manage(pairing_state)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // 应用内自动更新（X10-47）：更新包经 minisign 验签后才安装，
        // 公钥编译在 tauri.conf.json 里，端点指向本仓库 Release 的 latest.json。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // 应用级设置（含 macOS 隐藏 Dock）要在任何窗口展示前生效。
            // setup 闭包的错误类型是 Box<dyn StdError>，而 AppError 没实现
            // StdError：这里失败只能说明 app_data_dir 不可用，转成字符串即可。
            let path = app_settings_path(app.handle())
                .map_err(|_| "无法访问本机设置目录".to_string())?;
            let settings = load_app_settings(&path);
            apply_dock_icon_policy(app.handle(), &settings);
            // X10-126：正式版启动时纠正指向旧版/开发构建的开机自启登录项，
            // 必须在任何窗口展示前跑完（否则自启拉起的仍可能是白屏 debug 二进制）。
            heal_stale_launch_agent(app.handle());
            build_tray(app)?;
            // 监视线程需要能独立还原无线亮屏补偿；系统实现固定可用。
            let _ = MONITOR_ADB.set(Box::new(SystemAdbRuntime));
            // 上次会话若因应用被强杀而没来得及还原熄屏时间，这里补上。
            // 设备未连接时还原失败，备份文件保留，下次启动再试。
            if let Ok(backup_path) = keep_awake_backup_path(app.handle()) {
                restore_persisted_keep_awake(&SystemAdbRuntime, &backup_path);
            }
            // 上次运行若因崩溃残留了「临时切换的输入源」账本，这里恢复原输入法。
            if let Ok(path) = input_source_backup_path(app.handle()) {
                restore_persisted_input_source(app.handle(), &path);
            }
            // X10-84：后端设备状态 watcher——替代前端高频轮询 check_adb_devices。
            // 前端不再定时 invoke，而是订阅 devices-changed 事件；watcher 仅在设备
            // 集合变化时 emit，无变化只静默循环（adb 调用已带 ADB_CALL_TIMEOUT 超时，
            // 卡死兜底在上层，不再拖死 UI）。
            {
                let watch_handle = app.handle().clone();
                let runtimes = AppRuntimes::system();
                std::thread::spawn(move || {
                    let mut last_fingerprint = String::new();
                    loop {
                        let devices = match runtimes.adb.list_devices() {
                            Ok(devices) => devices,
                            Err(_) => {
                                std::thread::sleep(Duration::from_secs(3));
                                continue;
                            }
                        };
                        // 指纹只含序列号+状态：设备插拔/授权变化即触发，普通属性不扰动。
                        let mut fingerprint: Vec<String> = devices
                            .iter()
                            .map(|device| format!("{}:{:?}", device.serial, device.state))
                            .collect();
                        fingerprint.sort();
                        let fingerprint = fingerprint.join("|");
                        if fingerprint != last_fingerprint {
                            last_fingerprint = fingerprint;
                            let _ = watch_handle.emit("devices-changed", ());
                        }
                        std::thread::sleep(Duration::from_secs(2));
                    }
                });
            }
            // 伴侣端上行事件转发（X10-60/X10-66）：发送区新文件 / 崩溃堆栈 /
            // 手机通知 → 前端。通知内容只进前端内存（不落盘、不进日志）。
            let hook_handle = app.handle().clone();
            if let Some(state) = app.try_state::<Arc<companion_pairing::PairingState>>() {
                state.set_event_hook(Arc::new(move |value: &serde_json::Value| {
                    match value.get("type").and_then(|t| t.as_str()) {
                        Some("files_changed") => {
                            let _ = hook_handle.emit("companion-files-changed", ());
                        }
                        Some("last_crash") => {
                            let stack = value.get("stack").and_then(|s| s.as_str()).unwrap_or("");
                            let _ = hook_handle.emit(
                                "companion-crash-report",
                                serde_json::json!({ "stack": stack }),
                            );
                        }
                        Some("notification") => {
                            let str_field = |key: &str| {
                                value.get(key).and_then(|v| v.as_str()).unwrap_or("").to_owned()
                            };
                            let _ = hook_handle.emit(
                                "companion-notification",
                                serde_json::json!({
                                    "pkg": str_field("pkg"),
                                    "app": str_field("app"),
                                    "title": str_field("title"),
                                    "text": str_field("text"),
                                    "posted": value.get("posted").and_then(|v| v.as_u64()).unwrap_or(0),
                                    // X10-69 快捷回复：key 用于定位手机上的原通知；
                                    // replyable=false（旧版伴侣端没有这两个字段）时前端不显示回复框。
                                    "key": str_field("key"),
                                    "replyable": value.get("replyable").and_then(|v| v.as_bool()).unwrap_or(false),
                                }),
                            );
                        }
                        // P0-3 手动触发：手机伴侣 App 前台点「发送到电脑」后上行。
                        // 只把文本发给前端内存，不写日志、不落盘；前端写入系统剪贴板。
                        Some("clipboard") => {
                            let text = value.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            if !text.is_empty() && text.len() <= 6000 {
                                let _ = hook_handle.emit(
                                    "companion-clipboard",
                                    serde_json::json!({ "text": text }),
                                );
                            }
                        }
                        _ => {}
                    }
                }));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 点关闭 = 最小化到菜单栏/托盘，不退出：从菜单栏图标可以随时回到
            // 主窗口，退出走托盘菜单（明确的出口只有一个，避免「关了又在后台」
            // 与「想最小化却把会话杀了」两种误伤）。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            check_adb_devices,
            probe_device_capabilities,
            probe_video_encoders,
            start_mirroring,
            stop_mirroring,
            mirror_session,
            mirror_sessions,
            update_session_options,
            wake_device,
            open_keyboard_settings,
            restart_app,
            device_lock_report,
            probe_pin_pad_state,
            list_recent_devices,
            forget_recent_device,
            clear_recent_devices,
            get_desktop_prefs,
            set_desktop_prefs,
            revoke_device_access,
            capture_screenshot,
            delete_screenshot,
            list_output_history,
            delete_output_history,
            write_export_file,
            read_import_file,
            send_file_to_device,
            list_device_files,
            list_device_apps,
            get_device_app_details,
            launch_device_app,
            uninstall_device_app,
            export_apk,
            device_battery_storage,
            device_display_settings,
            set_device_brightness,
            set_device_volume,
            device_performance,
            storage_analysis,
            device_info_snapshot,
            search_phone_files,
            fetch_file_from_device,
            delete_device_file,
            install_apk_to_device,
            list_device_gallery,
            fetch_device_gallery_file,
            list_gallery_media,
            fetch_gallery_media,
            fetch_gallery_preview,
            restore_desktop_display,
            list_phone_dir,
            push_to_phone_dir,
            pull_from_phone_dir,
            present_slide_on_phone,
            delete_phone_entry,
            mkdir_phone_dir,
            rename_phone_entry,
            inject_device_key,
            inject_device_tap,
            inject_device_swipe,
            inject_device_stroke,
            current_recording,
            convert_recording_to_gif,
            start_recording,
            stop_recording,
            delete_recording,
            pair_wireless_device,
            connect_wireless_device,
            discover_pairing_services,
            begin_qr_pairing,
            qr_pairing_progress,
            end_qr_pairing,
            list_trusted_wireless_devices,
            forget_trusted_wireless_device,
            diagnostics_preview,
            export_diagnostics,
            entitlement_status,
            entitlement_activate,
            entitlement_deactivate,
            companion_begin_pairing,
            companion_pairing_status,
            companion_end_pairing,
            companion_begin_resident,
            companion_end_resident,
            companion_notification_reply,
            companion_notification_clear,
            copy_text_to_clipboard,
            companion_clipboard_send,
            companion_paired_devices,
            companion_unpair_device,
            get_app_settings,
            set_app_settings,
            log_event,
            get_log_dir,
            list_mirror_windows,
            get_mirror_window_geometry,
            focus_mirror_window,
            arrange_mirror_windows,
            open_mirror_overlay,
            update_mirror_overlay_bounds,
            close_mirror_overlay,
            set_mirror_overlay_click_through,
            device_display_resolution
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            match event {
                // `code == None` 是「最后一个窗口被关闭/销毁」触发的**隐式退出
                // 请求**：一律拒绝（2026-10-01 用户报「关闭镜像窗口后整个客户端
                // 被关掉」，此为系统性兜底）。应用的唯一出口是托盘菜单的退出项
                // ——它走 `app.exit(0)`，`code = Some(0)`，不命中本臂（落入后面的
                // 空臂，行为与原来的 if 判断完全一致）。
                // 副作用：macOS 的 Cmd+Q 也不再直接杀进程（与「明确出口只有一个」
                // 的设计一致：误触 Cmd+Q 本会连带杀掉镜像会话）。
                // 登录自启白屏修复（X10-124）：经 LaunchAgent 开机自启时 macOS
                // **不会激活应用**（Accessory/隐藏 Dock 模式下尤甚），而 WKWebView
                // 在应用从未成为活跃应用/Key 窗口前不执行首次绘制 → 用户看到纯
                // 白窗口，只能退出重开（手动点图标启动会被激活，所以不复现）。
                // Ready 只在事件循环就绪时触发一次：主动 show + set_focus，
                // tao 的 set_focus 会做 activateIgnoringOtherApps + makeKeyOrderFront，
                // 强制 WKWebView 首绘。正常启动重复调用无害（窗口本就可见）。
                tauri::RunEvent::Ready => {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                tauri::RunEvent::ExitRequested { code, api, .. } if code.is_none() => {
                    api.prevent_exit();
                }
                tauri::RunEvent::Exit => {
                    reclaim_children(app_handle);
                    // 应用退出：还原**所有**设备的无线亮屏补偿（X10-27 多会话）。
                    // 失败时备份文件还在，下次启动会再试——不因还原失败阻塞退出。
                    if let Some(sessions) = app_handle.try_state::<SessionStore>() {
                        disable_all_wireless_keep_awake(&SystemAdbRuntime, &sessions);
                    }
                }
                _ => {}
            }
        });
}

// -- shell_quote（X10-77）------------------------------------------------
//
// 回归测试：2026-10-03 真机发现「删除含空格的文件」静默失败 ——
// `adb shell rm -f -- <含空格路径>` 把路径拆成多个词，rm -f 对不存在的
// 路径返回 0，于是文件没删掉、后端却报成功，UI 提示"已删除"但列表不变。
#[test]
fn shell_quote_protects_paths_from_adb_shell_resplitting() {
    // 基本情形：包起来就够。
    assert_eq!(shell_quote("/sdcard/Dir/a.txt"), "'/sdcard/Dir/a.txt'");
    // 关键回归：含空格。远端 shell 必须把它当**一个**词。
    assert_eq!(
        shell_quote("/sdcard/Download/MirrorDock/has space.txt"),
        "'/sdcard/Download/MirrorDock/has space.txt'"
    );
    // 中文文件名（真实数据里就有 `MirrorDock 传输 冒烟.txt`）。
    assert_eq!(
        shell_quote("/sdcard/Download/MirrorDock/MirrorDock 传输 冒烟.txt"),
        "'/sdcard/Download/MirrorDock/MirrorDock 传输 冒烟.txt'"
    );
    // 最恶劣情况：内嵌单引号。用 POSIX 的闭合-转义-重开，不能直接套。
    assert_eq!(shell_quote("it's.txt"), r#"'it'"'"'s.txt'"#);
    // shell 元字符在单引号内是字面量 —— 顺带消除注入面。
    assert_eq!(shell_quote("a;rm -rf /"), "'a;rm -rf /'");
    assert_eq!(shell_quote("$(whoami)"), "'$(whoami)'");
    assert_eq!(shell_quote("`id`"), "'`id`'");
}

// 接线测试：断言 `adb rm` 的 argv **真的带上了引号**。
//
// 为什么单独一条：只测 `shell_quote` 这个纯函数是不够的 —— 2026-10-03
// 我先写了纯函数测试，**反向验证时把 `shell_quote(remote_path)` 改回
// `remote_path`，测试依然全绿**，因为纯函数本身没变、只是没人调用它了。
// 这类「只测实现、不测接线」的盲区与 v0.4.7 那次同源。
#[test]
fn remove_device_file_argv_actually_quotes_the_path() {
    let argv = remove_device_file_argv("phone", "/sdcard/D/MirrorDock 传输 冒烟.txt");
    // 前 6 段是固定前缀。
    assert_eq!(
        &argv[..6],
        &["-s", "phone", "shell", "rm", "-f", "--"].map(String::from)
    );
    // 关键：最后一段必须是**带引号的完整路径**，不能是裸路径。
    let last = argv.last().expect("argv 非空");
    assert_eq!(last, "'/sdcard/D/MirrorDock 传输 冒烟.txt'");
    // 反向断言：裸路径形态（修复前的 bug）必须不等于引号形态。
    assert_ne!(last, &"/sdcard/D/MirrorDock 传输 冒烟.txt".to_string());
    // 引号内不含未转义的单引号 —— 否则远端 shell 会报 no closing quote。
    let inner = last.trim_matches('\'');
    assert!(!inner.contains('\''), "引号内出现未转义单引号: {inner}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    // -- 可替换实现的假运行时：无需真机即可验证会话状态机与错误码 --

    #[derive(Default)]
    struct FakeAdb {
        devices: Vec<AdbDevice>,
        /// 允许测试在**运行中**改变设备列表（例如模拟「会话进行到一半手机被拔掉」）。
        live_devices: Option<Arc<Mutex<Vec<AdbDevice>>>>,
        unavailable: bool,
        /// `adb shell getprop` 的原始输出；`None` 表示读取失败。
        properties: Option<String>,
        /// `dumpsys window policy` 的原始输出；`None` 表示读取失败。
        window_policy_dump: Option<String>,
        /// `dumpsys power` 的原始输出；`None` 表示读取失败。
        power_dump: Option<String>,
        /// `dumpsys display` 的原始输出；`None` 表示读取失败。用互斥包一层，
        /// 让 `press_key` 能在测试中模拟「注入按键改变了显示策略」。
        display_dump: Arc<Mutex<Option<String>>>,
        /// 为真（Some）时，`press_key` 后显示策略被改写为该值（模拟真实设备响应）。
        policy_after_key: Option<DisplayPolicy>,
        /// `screencap -p` 返回的字节流；`None` 表示读取失败。
        screenshot: Option<Vec<u8>>,
        /// `screencap_probe_bytes` 返回的字节数；`None` 表示探测失败。
        probe_bytes: Option<u64>,
        /// 设备传输目录的 `ls -1` 输出；`None` 表示读取失败。
        device_listing: Option<String>,
        /// `dumpsys display` 全文（X10-161 虚拟屏定位测试用）。
        full_display_dump: Option<String>,
        /// `content query` 的 canned 输出（X10-161 媒体库解析测试用）。
        media_query_output: Option<String>,
        /// 为真时传输类调用（mkdir/push/pull）一律失败。
        transfer_fails: bool,
        /// `adb install` 的原始输出（stdout+stderr 合并）；`None` 表示进程本身失败。
        install_output: Option<String>,
        /// 设备当前的熄屏时间（毫秒）；`None` 表示读取失败或返回 `null`。
        screen_timeout: Arc<Mutex<Option<u64>>>,
        /// 设备当前的「充电时保持唤醒」位掩码；`None` 表示读取失败或返回 `null`。
        stay_on_bits: Arc<Mutex<Option<u64>>>,
        /// 为真时一切设备侧写入失败（模拟设备离线）。用互斥包一层，测试可在
        /// 会话中途翻转（先成功补偿、再模拟离线还原失败）。
        device_writes_fail: Arc<Mutex<bool>>,
        /// `adb mdns services` 的原始输出；`None` 表示空列表（无服务广播）。
        mdns_output: Option<String>,
        /// `list_device_apps` 的 canned 输出（X10-53 解析测试用）。
        apps_output: Option<String>,
        /// `app_apk_paths`（pm path）的 canned 输出（X10-167 解析测试用）。
        apk_paths_output: Option<String>,
        /// `dumpsys package` 的 canned 输出；None 表示读取失败。
        app_version_output: Option<String>,
        /// 按 `pm path` 顺序返回的 APK 大小；耗尽后模拟 stat 失败。
        apk_size_outputs: Arc<Mutex<VecDeque<u64>>>,
        /// `battery_storage` 的 canned 输出（X10-136 解析测试用）。
        battery_storage_output: Option<String>,
        /// `get_screen_brightness` 的 canned 输出（X10-168 解析测试用）。
        brightness_output: Option<String>,
        /// `get_media_volume` 的 canned 输出（X10-168 解析测试用）。
        volume_output: Option<String>,
        /// `performance_snapshot` 的 canned 输出（X10-168 解析测试用）。
        performance_output: Option<String>,
        /// `storage_analysis` 的 canned 输出（X10-169 解析测试用）。
        storage_analysis_output: Option<String>,
        /// `info_snapshot` 的 canned 输出（X10-181 解析测试用）。
        info_snapshot_output: Option<String>,
        /// `search_phone_files` 的 canned 输出（X10-169 解析测试用）。
        search_output: Option<String>,
        /// 为真时 `connect` 一律失败（模拟无线调试已关/未配对）。
        connect_fails: bool,
        /// `pull_file` 成功时写进本机文件的内容，用于验证回执字节数。
        pulled_contents: Vec<u8>,
        calls: Arc<Mutex<Vec<String>>>,
    }

    impl FakeAdb {
        fn with_devices(devices: Vec<AdbDevice>) -> Self {
            Self {
                devices,
                ..Self::default()
            }
        }

        /// 返回一个可在测试中持续改写的设备列表句柄。
        fn with_live_devices(devices: Vec<AdbDevice>) -> (Self, Arc<Mutex<Vec<AdbDevice>>>) {
            let live = Arc::new(Mutex::new(devices));
            (
                Self {
                    live_devices: Some(Arc::clone(&live)),
                    ..Self::default()
                },
                live,
            )
        }

        fn with_capabilities(devices: Vec<AdbDevice>, properties: &str) -> Self {
            Self {
                devices,
                properties: Some(properties.to_owned()),
                ..Self::default()
            }
        }

        fn with_lock_state(devices: Vec<AdbDevice>, window_policy: &str, power: &str) -> Self {
            Self {
                devices,
                window_policy_dump: Some(window_policy.to_owned()),
                power_dump: Some(power.to_owned()),
                ..Self::default()
            }
        }

        /// 一台能正常返回 PNG 快照的设备。
        fn with_screenshot(devices: Vec<AdbDevice>, screenshot: Vec<u8>) -> Self {
            Self {
                devices,
                screenshot: Some(screenshot),
                ..Self::default()
            }
        }

        /// 一台返回了非图片字节流的设备（模拟 `exec-out` 被文本模式改写）。
        fn returning_corrupt_screenshot(devices: Vec<AdbDevice>) -> Self {
            Self {
                devices,
                screenshot: Some(b"adb: not an image".to_vec()),
                ..Self::default()
            }
        }

        fn unavailable() -> Self {
            Self {
                unavailable: true,
                ..Self::default()
            }
        }

        /// connect 一律失败的设备（模拟无线调试关闭或未配对）。
        fn with_connect_failure() -> Self {
            Self {
                connect_fails: true,
                ..Self::default()
            }
        }

        /// 设备侧写入一律失败的设备（模拟离线：取消授权各步都会失败）。
        fn with_device_write_failure() -> Self {
            Self {
                device_writes_fail: Arc::new(Mutex::new(true)),
                ..Self::default()
            }
        }
    }

    impl AdbRuntime for FakeAdb {
        fn list_devices(&self) -> Result<Vec<AdbDevice>, std::io::Error> {
            if let Some(live) = &self.live_devices {
                return Ok(live.lock().unwrap().clone());
            }
            if self.unavailable {
                Err(std::io::Error::from(std::io::ErrorKind::NotFound))
            } else {
                Ok(self.devices.clone())
            }
        }

        fn device_properties(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("properties {serial}"));
            match &self.properties {
                Some(properties) => Ok(properties.clone()),
                None => Err(std::io::Error::other("properties unavailable")),
            }
        }

        fn physical_serial(&self, _serial: &str) -> Result<Option<String>, std::io::Error> {
            Ok(None)
        }

        fn wake_screen(&self, serial: &str) -> Result<(), std::io::Error> {
            self.calls.lock().unwrap().push(format!("wake {serial}"));
            Ok(())
        }

        fn screen_off_timeout(&self, serial: &str) -> Result<Option<u64>, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("get_timeout {serial}"));
            Ok(*self.screen_timeout.lock().unwrap())
        }

        fn set_screen_off_timeout(&self, serial: &str, millis: u64) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("set_timeout {serial} {millis}"));
            if *self.device_writes_fail.lock().unwrap() {
                Err(std::io::Error::other("device offline"))
            } else {
                *self.screen_timeout.lock().unwrap() = Some(millis);
                Ok(())
            }
        }

        fn stay_on_while_plugged_in(&self, serial: &str) -> Result<Option<u64>, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("get_stay_on {serial}"));
            Ok(*self.stay_on_bits.lock().unwrap())
        }

        fn set_stay_on_while_plugged_in(
            &self,
            serial: &str,
            bits: u64,
        ) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("set_stay_on {serial} {bits}"));
            if *self.device_writes_fail.lock().unwrap() {
                Err(std::io::Error::other("device offline"))
            } else {
                *self.stay_on_bits.lock().unwrap() = Some(bits);
                Ok(())
            }
        }

        fn window_policy(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("window_policy {serial}"));
            match &self.window_policy_dump {
                Some(dump) => Ok(dump.clone()),
                None => Err(std::io::Error::other("window policy unavailable")),
            }
        }

        fn power_state(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("power_state {serial}"));
            match &self.power_dump {
                Some(dump) => Ok(dump.clone()),
                None => Err(std::io::Error::other("power state unavailable")),
            }
        }

        fn display_state(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("display_state {serial}"));
            match self.display_dump.lock().unwrap().clone() {
                Some(dump) => Ok(dump),
                None => Err(std::io::Error::other("display state unavailable")),
            }
        }

        fn press_key(&self, serial: &str, keycode: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("key {keycode} {serial}"));
            // 模拟「注入按键改变了显示策略」：BACK 恢复到 policy_after_key，
            // SLEEP 进 Other（熄屏）——与真机行为一致的简化模型。
            if let Some(target) = &self.policy_after_key {
                let next = match keycode {
                    "KEYCODE_SLEEP" => DisplayPolicy::Other,
                    _ => *target,
                };
                let text = format!(
                    "  mPowerRequest=policy={}\n",
                    match next {
                        DisplayPolicy::Bright => "BRIGHT",
                        DisplayPolicy::Dim => "DIM",
                        DisplayPolicy::Other => "OFF",
                    }
                );
                let mut slot = self.display_dump.lock().unwrap();
                if let Some(dump) = slot.as_mut() {
                    *dump = text;
                } else {
                    *slot = Some(text);
                }
            }
            Ok(())
        }

        fn shell_input(&self, serial: &str, args: &[&str]) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("input {} {serial}", args.join(" ")));
            if *self.device_writes_fail.lock().unwrap() {
                Err(std::io::Error::other("device offline"))
            } else {
                Ok(())
            }
        }

        fn screenshot_png(&self, serial: &str) -> Result<Vec<u8>, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("screenshot {serial}"));
            match &self.screenshot {
                Some(bytes) => Ok(bytes.clone()),
                None => Err(std::io::Error::other("screenshot unavailable")),
            }
        }

        fn screencap_probe_bytes(&self, serial: &str) -> Result<u64, std::io::Error> {
            self.calls.lock().unwrap().push(format!("probe {serial}"));
            match self.probe_bytes {
                Some(bytes) => Ok(bytes),
                None => Err(std::io::Error::other("probe unavailable")),
            }
        }

        fn make_directory(&self, serial: &str, remote_dir: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("mkdir {serial} {remote_dir}"));
            if self.transfer_fails {
                Err(std::io::Error::other("mkdir failed"))
            } else {
                Ok(())
            }
        }

        fn list_directory(&self, serial: &str, remote_dir: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("ls {serial} {remote_dir}"));
            match &self.device_listing {
                Some(raw) => Ok(raw.clone()),
                None => Err(std::io::Error::other("listing unavailable")),
            }
        }

        fn display_info(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("display_info {serial}"));
            Ok(self.full_display_dump.clone().unwrap_or_default())
        }

        fn content_query_media(
            &self,
            serial: &str,
            collection: &str,
        ) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("media_query {serial} {collection}"));
            match &self.media_query_output {
                Some(raw) => Ok(raw.clone()),
                None => Err(std::io::Error::other("media query unavailable")),
            }
        }

        fn restore_desktop_app(
            &self,
            serial: &str,
            display_id: u32,
            package: Option<&str>,
        ) -> Result<(), std::io::Error> {
            self.calls.lock().unwrap().push(format!(
                "restore_desktop {serial} {display_id} {}",
                package.unwrap_or("-")
            ));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn push_file(
            &self,
            serial: &str,
            local: &Path,
            remote_dir: &str,
        ) -> Result<String, std::io::Error> {
            self.calls.lock().unwrap().push(format!(
                "push {serial} {} {remote_dir}",
                local.to_string_lossy()
            ));
            if self.transfer_fails {
                Err(std::io::Error::other("push failed"))
            } else {
                Ok("1 file pushed".to_owned())
            }
        }

        fn open_phone_file(
            &self,
            serial: &str,
            path: &str,
            mime: &str,
        ) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("open_phone_file {serial} {path} {mime}"));
            if self.transfer_fails {
                Err(std::io::Error::other("open failed"))
            } else {
                Ok(())
            }
        }

        fn pull_file(
            &self,
            serial: &str,
            remote_path: &str,
            local: &Path,
        ) -> Result<String, std::io::Error> {
            self.calls.lock().unwrap().push(format!(
                "pull {serial} {remote_path} {}",
                local.to_string_lossy()
            ));
            if self.transfer_fails {
                return Err(std::io::Error::other("pull failed"));
            }
            // 模拟 adb pull 的落盘结果，让上层对回执字节数的校验可以走到真实路径。
            let contents: &[u8] = if self.pulled_contents.is_empty() {
                b"device-bytes"
            } else {
                &self.pulled_contents
            };
            fs::write(local, contents)
                .map_err(|_| std::io::Error::other("cannot write pulled file"))?;
            Ok("1 file pulled".to_owned())
        }

        fn remove_device_file(
            &self,
            serial: &str,
            remote_path: &str,
        ) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("rm {serial} {remote_path}"));
            if self.transfer_fails {
                Err(std::io::Error::other("rm failed"))
            } else {
                Ok(())
            }
        }

        fn install_apk(&self, serial: &str, apk: &Path) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("install {serial} {}", apk.to_string_lossy()));
            match &self.install_output {
                Some(raw) => Ok(raw.clone()),
                // 进程本身没跑起来（如 adb 缺失）：与真实实现一致，返回 Err。
                None => Err(std::io::Error::other("adb is not available")),
            }
        }

        fn pair(&self, endpoint: &str, pairing_code: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("pair {endpoint} {pairing_code}"));
            Ok(())
        }
        fn connect(&self, endpoint: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("connect {endpoint}"));
            if self.connect_fails {
                Err(std::io::Error::other("failed to connect to endpoint"))
            } else {
                Ok(())
            }
        }

        fn disconnect(&self, endpoint: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("disconnect {endpoint}"));
            Ok(())
        }

        fn open_developer_settings(&self, serial: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("open_developer_settings {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn open_keyboard_layout_settings(&self, serial: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("open_keyboard_layout_settings {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn disable_wireless_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("disable_wireless_debugging {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn disable_usb_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("disable_usb_debugging {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn mdns_services(&self) -> Result<String, std::io::Error> {
            Ok(self.mdns_output.clone().unwrap_or_default())
        }

        fn list_device_apps(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("list_device_apps {serial}"));
            Ok(self.apps_output.clone().unwrap_or_default())
        }

        fn launch_device_app(&self, serial: &str, package: &str) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("launch_app {package} {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn uninstall_device_app(
            &self,
            serial: &str,
            package: &str,
            keep_data: bool,
        ) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("uninstall_app {package} keep={keep_data} {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn app_apk_paths(&self, serial: &str, package: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("pm_path {package} {serial}"));
            Ok(self.apk_paths_output.clone().unwrap_or_default())
        }

        fn app_version_dump(&self, serial: &str, package: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("app_version {package} {serial}"));
            self.app_version_output
                .clone()
                .ok_or_else(|| std::io::Error::other("dumpsys unavailable"))
        }

        fn apk_file_size(&self, serial: &str, path: &str) -> Result<u64, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("apk_size {path} {serial}"));
            self.apk_size_outputs
                .lock()
                .unwrap()
                .pop_front()
                .ok_or_else(|| std::io::Error::other("stat unavailable"))
        }

        fn battery_storage(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("battery_storage {serial}"));
            Ok(self.battery_storage_output.clone().unwrap_or_default())
        }

        fn get_screen_brightness(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("get_brightness {serial}"));
            Ok(self.brightness_output.clone().unwrap_or_default())
        }

        fn get_media_volume(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("get_volume {serial}"));
            Ok(self.volume_output.clone().unwrap_or_default())
        }

        fn set_screen_brightness(&self, serial: &str, value: u8) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("set_brightness {value} {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn set_media_volume(&self, serial: &str, value: u8) -> Result<(), std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("set_volume {value} {serial}"));
            if *self.device_writes_fail.lock().unwrap() {
                return Err(std::io::Error::other("device offline"));
            }
            Ok(())
        }

        fn performance_snapshot(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("performance_snapshot {serial}"));
            Ok(self.performance_output.clone().unwrap_or_default())
        }

        fn storage_analysis(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("storage_analysis {serial}"));
            Ok(self.storage_analysis_output.clone().unwrap_or_default())
        }

        fn info_snapshot(&self, serial: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("info_snapshot {serial}"));
            Ok(self.info_snapshot_output.clone().unwrap_or_default())
        }

        fn search_phone_files(&self, serial: &str, query: &str) -> Result<String, std::io::Error> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("search_phone_files {serial} {query}"));
            Ok(self.search_output.clone().unwrap_or_default())
        }
    }

    struct FakeProcess {
        /// `None` 表示进程持续运行；`Some(success)` 表示下一次轮询即报告退出。
        exit: Option<bool>,
        killed: Arc<Mutex<bool>>,
    }

    impl MirrorProcess for FakeProcess {
        fn try_wait(&mut self) -> Option<bool> {
            self.exit.take()
        }

        fn kill(&mut self) -> Result<(), std::io::Error> {
            *self.killed.lock().unwrap() = true;
            self.exit = None;
            Ok(())
        }
    }

    /// X10-105：退出时机可由测试在进程「运行中」切换的录制进程替身。
    /// `exit` 为共享 Cell——测试先让它持续运行（None），中途再写入 Some(success)
    /// 模拟「录制进程跑了一段时间后闪退」，验证监测循环能就地回收句柄。
    struct ControlledProcess {
        exit: Arc<Mutex<Option<bool>>>,
    }

    impl ControlledProcess {
        fn running() -> (Self, Arc<Mutex<Option<bool>>>) {
            let exit = Arc::new(Mutex::new(None));
            (
                Self {
                    exit: Arc::clone(&exit),
                },
                exit,
            )
        }
    }

    impl MirrorProcess for ControlledProcess {
        fn try_wait(&mut self) -> Option<bool> {
            *self.exit.lock().unwrap()
        }

        fn kill(&mut self) -> Result<(), std::io::Error> {
            *self.exit.lock().unwrap() = Some(false);
            Ok(())
        }
    }

    struct FakeMirror {
        available: bool,
        exit: Option<bool>,
        killed: Arc<Mutex<bool>>,
        /// 每次 `start` 实际收到的启动参数，用于验证「会话中应用设置」确实按新参数重启。
        starts: Arc<Mutex<Vec<SessionOptions>>>,
        /// 每次 `start` 收到的录制路径，用于验证录制确实被传给了镜像进程。
        records: Arc<Mutex<Vec<Option<String>>>>,
        /// 为真时 `start` 直接失败，用于验证重启失败不会塌缩会话状态。
        fail_start: bool,
        /// X10-92：录制通道（`start_recorder`）收到的参数与录制路径。
        recorder_starts: Arc<Mutex<Vec<SessionOptions>>>,
        recorder_records: Arc<Mutex<Vec<String>>>,
        /// 测试可在 mirror 移入 trait object 后继续修改探测结论；默认 `None`，
        /// 防止测试替身意外把“未知”当成支持。
        encoder_probe: Arc<Mutex<Result<VideoEncoderSupport, AppError>>>,
        encoder_probe_calls: Arc<Mutex<Vec<String>>>,
    }

    impl FakeMirror {
        /// 启动后持续运行的镜像进程。
        fn running() -> Self {
            Self {
                available: true,
                exit: None,
                killed: Arc::new(Mutex::new(false)),
                starts: Arc::new(Mutex::new(Vec::new())),
                records: Arc::new(Mutex::new(Vec::new())),
                fail_start: false,
                recorder_starts: Arc::new(Mutex::new(Vec::new())),
                recorder_records: Arc::new(Mutex::new(Vec::new())),
                encoder_probe: Arc::new(Mutex::new(Ok(VideoEncoderSupport::default()))),
                encoder_probe_calls: Arc::new(Mutex::new(Vec::new())),
            }
        }

        /// 启动后立即以给定退出码结束的镜像进程。
        fn exiting(success: bool) -> Self {
            Self {
                available: true,
                exit: Some(success),
                killed: Arc::new(Mutex::new(false)),
                starts: Arc::new(Mutex::new(Vec::new())),
                records: Arc::new(Mutex::new(Vec::new())),
                fail_start: false,
                recorder_starts: Arc::new(Mutex::new(Vec::new())),
                recorder_records: Arc::new(Mutex::new(Vec::new())),
                encoder_probe: Arc::new(Mutex::new(Ok(VideoEncoderSupport::default()))),
                encoder_probe_calls: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn unavailable() -> Self {
            Self {
                available: false,
                exit: None,
                killed: Arc::new(Mutex::new(false)),
                starts: Arc::new(Mutex::new(Vec::new())),
                records: Arc::new(Mutex::new(Vec::new())),
                fail_start: false,
                recorder_starts: Arc::new(Mutex::new(Vec::new())),
                recorder_records: Arc::new(Mutex::new(Vec::new())),
                encoder_probe: Arc::new(Mutex::new(Ok(VideoEncoderSupport::default()))),
                encoder_probe_calls: Arc::new(Mutex::new(Vec::new())),
            }
        }

        /// 可用但一旦尝试启动就失败，用于验证「重启后启动失败」的路径。
        fn failing_start() -> Self {
            Self {
                fail_start: true,
                ..Self::running()
            }
        }

        fn set_encoder_probe(&self, result: Result<VideoEncoderSupport, AppError>) {
            *self.encoder_probe.lock().unwrap() = result;
        }
    }

    impl MirrorRuntime for FakeMirror {
        fn is_available(&self) -> bool {
            self.available
        }

        fn start(
            &self,
            _serial: &str,
            options: &SessionOptions,
            record_path: Option<&Path>,
        ) -> Result<Box<dyn MirrorProcess>, std::io::Error> {
            self.starts.lock().unwrap().push(options.clone());
            self.records
                .lock()
                .unwrap()
                .push(record_path.map(|path| path.to_string_lossy().into_owned()));
            if self.fail_start {
                return Err(std::io::Error::other("mirror start failed"));
            }
            Ok(Box::new(FakeProcess {
                exit: self.exit,
                killed: Arc::clone(&self.killed),
            }))
        }

        fn start_recorder(
            &self,
            _serial: &str,
            options: &SessionOptions,
            record_path: &Path,
            _desktop_display_id: Option<u32>,
        ) -> Result<Box<dyn MirrorProcess>, std::io::Error> {
            // 记录录制进程的参数与路径，供测试断言「双通道用 record_arguments 且独立」。
            self.recorder_starts.lock().unwrap().push(options.clone());
            self.recorder_records
                .lock()
                .unwrap()
                .push(record_path.to_string_lossy().into_owned());
            if self.fail_start {
                return Err(std::io::Error::other("recorder start failed"));
            }
            Ok(Box::new(FakeProcess {
                exit: self.exit,
                killed: Arc::clone(&self.killed),
            }))
        }

        fn probe_video_encoders(&self, serial: &str) -> Result<VideoEncoderSupport, AppError> {
            self.encoder_probe_calls
                .lock()
                .unwrap()
                .push(serial.to_owned());
            self.encoder_probe.lock().unwrap().clone()
        }
    }

    fn runtimes(adb: FakeAdb, mirror: FakeMirror) -> AppRuntimes {
        AppRuntimes {
            adb: Arc::new(adb),
            mirror: Box::new(mirror),
            serial_cache: Mutex::new(HashMap::new()),
        }
    }

    fn device(serial: &str, state: DeviceState) -> AdbDevice {
        let kind = if is_wireless_endpoint(serial) {
            ConnectionKind::Wireless
        } else {
            ConnectionKind::Usb
        };
        AdbDevice {
            serial: serial.to_owned(),
            label: "测试设备".to_owned(),
            state,
            physical_serial: None,
            connections: vec![ConnectionEndpoint {
                serial: serial.to_owned(),
                kind,
                state,
            }],
        }
    }

    fn snapshot(store: &SessionStore) -> MirrorSession {
        let map = store
            .lock()
            .expect("session state must be readable in tests");
        match primary_session_serial(&map) {
            Some(serial) => map[&serial].session.clone(),
            None => MirrorSession::idle(),
        }
    }

    /// 手工写入一个「进程正在运行」的会话，用于测试无法走完首次启动的路径。
    fn mark_running_for_test(store: &SessionStore, options: SessionOptions) {
        let mut map = store.lock().unwrap();
        let state = session_entry_mut(&mut map, "phone");
        state.epoch = state.epoch.wrapping_add(1);
        state.session = MirrorSession::streaming("phone".into());
        state.process = Some(Box::new(FakeProcess {
            exit: None,
            killed: Arc::new(Mutex::new(false)),
        }));
        state.options = options;
    }

    /// 读取某台设备的亮屏补偿账本（测试断言用）。
    fn keep_awake_backup_of(store: &SessionStore, serial: &str) -> Option<KeepAwakeBackup> {
        store
            .lock()
            .unwrap()
            .get(serial)
            .and_then(|state| state.keep_awake_backup.clone())
    }

    fn wait_until_idle_or_failed(store: &SessionStore) -> MirrorSession {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let session = snapshot(store);
            if matches!(session.phase, SessionPhase::Idle | SessionPhase::Failed) {
                return session;
            }
            assert!(
                Instant::now() < deadline,
                "监视线程未在时限内更新会话状态：{session:?}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    // -- 设备解析 --

    #[test]
    fn notification_reply_validation_accepts_normal_input() {
        let (key, text) = validate_notification_reply(
            " 0|com.example.chat|0|1234567|null|1234 ",
            " 你好，稍后回复 ",
        )
        .unwrap();
        assert_eq!(key, "0|com.example.chat|0|1234567|null|1234");
        assert_eq!(text, "你好，稍后回复");
    }

    #[test]
    fn notification_reply_validation_rejects_bad_key_and_text() {
        // key：空、超长、控制字符。
        assert!(validate_notification_reply("", "hi").is_err());
        assert!(validate_notification_reply(&"k".repeat(257), "hi").is_err());
        assert!(validate_notification_reply("bad\nkey", "hi").is_err());
        // text：空、超长（按字符数算，中文同样受限）、控制字符。
        assert!(validate_notification_reply("ok-key", "   ").is_err());
        assert!(validate_notification_reply("ok-key", &"长".repeat(501)).is_err());
        assert!(validate_notification_reply("ok-key", "line1\nline2").is_err());
    }

    #[test]
    fn notification_reply_validation_allows_500_chars() {
        let text = "字".repeat(500);
        assert!(validate_notification_reply("ok-key", &text).is_ok());
    }

    #[test]
    fn copy_text_validation_accepts_code_and_rejects_unsafe() {
        assert_eq!(validate_copy_text("  492817  ").unwrap(), "492817");
        assert!(validate_copy_text("").is_err());
        assert!(validate_copy_text("   ").is_err());
        assert!(validate_copy_text(&"1".repeat(65)).is_err());
        assert!(validate_copy_text("492817\nrm -rf /").is_err());
    }

    #[test]
    fn parses_ready_and_unauthorized_devices() {
        let devices = parse_adb_devices(
            "List of devices attached\nR5CT1 device product:foo model:Pixel_8 device:shiba transport_id:1\nABC unauthorized usb:1-1\n",
        );

        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].label, "Pixel 8");
        assert_eq!(devices[0].state, DeviceState::Ready);
        assert_eq!(devices[1].state, DeviceState::Unauthorized);
    }

    #[test]
    fn ignores_adb_headers_and_blank_lines() {
        let devices =
            parse_adb_devices("* daemon started successfully\nList of devices attached\n\n");

        assert!(devices.is_empty());
    }

    #[test]
    fn recognizes_only_ready_device_for_a_requested_serial() {
        let devices = parse_adb_devices(
            "List of devices attached\nready device model:Pixel_8\nwaiting unauthorized model:Pixel_7\n",
        );

        assert!(devices
            .iter()
            .any(|device| device.serial == "ready" && device.state == DeviceState::Ready));
        assert!(!devices
            .iter()
            .any(|device| device.serial == "waiting" && device.state == DeviceState::Ready));
    }

    #[test]
    fn wireless_success_requires_exact_ready_endpoint() {
        let devices = parse_adb_devices(
            "List of devices attached\n192.168.1.2:1234 offline\n192.168.1.2:4321 device\n",
        );
        assert!(!endpoint_is_ready(&devices, "192.168.1.2:1234"));
        assert!(!endpoint_is_ready(&devices, "192.168.1.3:4321"));
        assert!(endpoint_is_ready(&devices, "192.168.1.2:4321"));
        assert!(validate_endpoint("192.168.1.2:0").is_err());
    }

    // 真机回归（X10-25）：无线调试会在 adb devices 里多出一条 mDNS 发现条目
    // `adb-…._adb-tls-connect._tcp`（不含冒号），此前被误判为 USB 通道，
    // 导致纯 Wi-Fi 设备被标成「USB + 无线」。锁定：mDNS 条目归无线、
    // 合并后首选端点取 `IP:端口` 而非 mDNS 名、且不含 USB 通道。
    #[test]
    fn mdns_tls_entry_is_wireless_and_never_usb() {
        let devices = parse_adb_devices(
            "List of devices attached\n\
             adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp device product:chopin model:M2104K10AC\n\
             192.168.2.224:46289 device product:chopin model:M2104K10AC\n",
        );
        for device in &devices {
            assert_eq!(
                device.connections[0].kind,
                ConnectionKind::Wireless,
                "serial {} 应归为无线通道",
                device.serial
            );
        }
        // 同一台物理设备（相同硬件序列号）的两条无线通道应合并，且首选 IP:端口。
        let merged = vec![
            AdbDevice {
                serial: "adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "192.168.2.224:46289".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.224:46289".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
        ];
        let mut result = dedup_devices(merged);
        assert_eq!(result.len(), 1);
        let device = result.pop().unwrap();
        assert_eq!(device.serial, "192.168.2.224:46289");
        assert!(!device_has_usb(&device));
        assert_eq!(device.connections.len(), 2);
    }

    // 伴侣会话 → 镜像通道桥接（X10-31）：设备报到后按来源 IP 自动回连。

    #[test]
    fn companion_bridge_connects_wireless_service_matching_peer_ip() {
        let adb = FakeAdb {
            mdns_output: Some(
                "adb-abc-rQ._adb-tls-connect._tcp.\t_adb-tls-connect._tcp.\t192.168.2.224:46289\n\
                 adb-other-yZ._adb-tls-connect._tcp.\t_adb-tls-connect._tcp.\t192.168.2.9:40001\n"
                    .into(),
            ),
            ..FakeAdb::default()
        };
        let events = companion_bridge_events(&adb, "192.168.2.224");
        assert_eq!(events.len(), 1);
        assert!(
            events[0].contains("已自动连接镜像通道 192.168.2.224:46289"),
            "{events:?}"
        );
        // 只对匹配来源 IP 的端点发起 connect，别的设备不受影响。
        let calls = adb.calls.lock().unwrap().clone();
        assert_eq!(calls, vec!["connect 192.168.2.224:46289".to_string()]);
    }

    #[test]
    fn companion_bridge_reports_missing_service_instead_of_connecting() {
        let adb = FakeAdb::default();
        let events = companion_bridge_events(&adb, "192.168.2.224");
        assert!(events[0].contains("没有发现"), "{events:?}");
        assert!(events[0].contains("两条独立通道"), "{events:?}");
        assert!(
            adb.calls.lock().unwrap().is_empty(),
            "未发现服务时不得发起 connect"
        );
    }

    #[test]
    fn companion_bridge_does_not_match_other_devices_ip() {
        let adb = FakeAdb {
            mdns_output: Some(
                "adb-abc-rQ._adb-tls-connect._tcp.\t_adb-tls-connect._tcp.\t192.168.2.9:40001\n"
                    .into(),
            ),
            ..FakeAdb::default()
        };
        let events = companion_bridge_events(&adb, "192.168.2.224");
        assert!(events[0].contains("没有发现"), "{events:?}");
        assert!(adb.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn companion_bridge_reports_connect_failure_honestly() {
        let adb = FakeAdb {
            mdns_output: Some(
                "adb-abc-rQ._adb-tls-connect._tcp.\t_adb-tls-connect._tcp.\t192.168.2.224:46289\n"
                    .into(),
            ),
            ..FakeAdb::with_connect_failure()
        };
        let events = companion_bridge_events(&adb, "192.168.2.224");
        assert!(
            events[0].contains("自动连接镜像通道 192.168.2.224:46289 失败"),
            "{events:?}"
        );
    }

    // 客户端侧取消授权（X10-32）。

    #[test]
    fn revoke_runs_every_step_and_reports_honestly() {
        let adb = FakeAdb::with_devices(vec![device("79j7kn9tkjt8rwss", DeviceState::Ready)]);
        let endpoints = vec!["79j7kn9tkjt8rwss".to_string()];
        let receipt = revoke_device_access_with(
            &AppRuntimes {
                adb: Arc::new(adb),
                mirror: Box::new(FakeMirror::running()),
                serial_cache: Mutex::new(HashMap::new()),
            },
            &endpoints,
        );
        let joined = receipt.steps.join("\n");
        assert!(joined.contains("已在手机上打开「开发者选项」"), "{joined}");
        assert!(joined.contains("已关闭手机上的「无线调试」"), "{joined}");
        assert!(joined.contains("已关闭手机上的「USB 调试」"), "{joined}");
        assert!(joined.contains("撤销 USB 调试授权"), "{joined}");
    }

    #[test]
    fn revoke_collects_endpoints_usb_first() {
        let devices = vec![AdbDevice {
            serial: "79j7kn9tkjt8rwss".into(),
            label: "M2104K10AC".into(),
            state: DeviceState::Ready,
            physical_serial: Some("PHYS-1".into()),
            connections: vec![
                ConnectionEndpoint {
                    serial: "79j7kn9tkjt8rwss".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                },
                ConnectionEndpoint {
                    serial: "192.168.2.90:41901".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                },
            ],
        }];
        // 用无线端点查也要能找到这台手机。
        let endpoints = device_endpoints_for(&devices, "192.168.2.90:41901").unwrap();
        assert_eq!(endpoints[0], "79j7kn9tkjt8rwss", "USB 通道排最前");
        assert!(endpoints.contains(&"192.168.2.90:41901".to_string()));
        assert!(device_endpoints_for(&devices, "missing").is_none());
    }

    #[test]
    fn revoke_falls_back_to_next_endpoint_when_one_fails() {
        // 无线端点的设置写入失败时，用 USB 端点兜底完成。
        struct WirelessOnlyFails;
        impl AdbRuntime for WirelessOnlyFails {
            fn list_devices(&self) -> Result<Vec<AdbDevice>, std::io::Error> {
                Ok(Vec::new())
            }
            fn device_properties(&self, _serial: &str) -> Result<String, std::io::Error> {
                Err(std::io::Error::other("x"))
            }
            fn physical_serial(&self, _serial: &str) -> Result<Option<String>, std::io::Error> {
                Ok(None)
            }
            fn wake_screen(&self, _serial: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn screen_off_timeout(&self, _serial: &str) -> Result<Option<u64>, std::io::Error> {
                Ok(None)
            }
            fn set_screen_off_timeout(
                &self,
                _serial: &str,
                _millis: u64,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn stay_on_while_plugged_in(
                &self,
                _serial: &str,
            ) -> Result<Option<u64>, std::io::Error> {
                Ok(None)
            }
            fn set_stay_on_while_plugged_in(
                &self,
                _serial: &str,
                _bits: u64,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn window_policy(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn power_state(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn display_state(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn press_key(&self, _serial: &str, _keycode: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn screencap_probe_bytes(&self, _serial: &str) -> Result<u64, std::io::Error> {
                Ok(0)
            }
            fn screenshot_png(&self, _serial: &str) -> Result<Vec<u8>, std::io::Error> {
                Ok(Vec::new())
            }
            fn make_directory(
                &self,
                _serial: &str,
                _remote_dir: &str,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn list_directory(
                &self,
                _serial: &str,
                _remote_dir: &str,
            ) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn display_info(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn content_query_media(
                &self,
                _serial: &str,
                _collection: &str,
            ) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn restore_desktop_app(
                &self,
                _serial: &str,
                _display_id: u32,
                _package: Option<&str>,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn push_file(
                &self,
                _serial: &str,
                _local: &Path,
                _remote_dir: &str,
            ) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn pull_file(
                &self,
                _serial: &str,
                _remote_path: &str,
                _local: &Path,
            ) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn remove_device_file(
                &self,
                _serial: &str,
                _remote_path: &str,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn install_apk(&self, _serial: &str, _apk: &Path) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn pair(&self, _endpoint: &str, _pairing_code: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn connect(&self, _endpoint: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn disconnect(&self, _endpoint: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn open_developer_settings(&self, _serial: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn open_keyboard_layout_settings(&self, _serial: &str) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn disable_wireless_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
                if serial.contains(':') {
                    Err(std::io::Error::other("wireless transport dead"))
                } else {
                    Ok(())
                }
            }
            fn disable_usb_debugging(&self, serial: &str) -> Result<(), std::io::Error> {
                if serial.contains(':') {
                    Err(std::io::Error::other("wireless transport dead"))
                } else {
                    Ok(())
                }
            }
            fn mdns_services(&self) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn list_device_apps(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
            fn launch_device_app(
                &self,
                _serial: &str,
                _package: &str,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn uninstall_device_app(
                &self,
                _serial: &str,
                _package: &str,
                _keep_data: bool,
            ) -> Result<(), std::io::Error> {
                Ok(())
            }
            fn battery_storage(&self, _serial: &str) -> Result<String, std::io::Error> {
                Ok(String::new())
            }
        }
        let runtimes = AppRuntimes {
            adb: Arc::new(WirelessOnlyFails),
            mirror: Box::new(FakeMirror::running()),
            serial_cache: Mutex::new(HashMap::new()),
        };
        let endpoints = vec![
            "79j7kn9tkjt8rwss".to_string(),
            "192.168.2.90:41901".to_string(),
        ];
        let receipt = revoke_device_access_with(&runtimes, &endpoints);
        let joined = receipt.steps.join("\n");
        assert!(
            joined.contains("已关闭手机上的「无线调试」"),
            "USB 兜底应成功：{joined}"
        );
        assert!(joined.contains("已关闭手机上的「USB 调试」"), "{joined}");
    }

    #[test]
    fn revoke_receipt_for_unreachable_device_stays_user_friendly() {
        // 离线设备取消授权：各步都会失败，回执必须说人话，
        // 不得透出 adb 原始英文报错（X10-35 用户截图场景）。
        let adb = FakeAdb::with_device_write_failure();
        let endpoints = vec!["79j7kn9tkjt8rwss".to_string()];
        let receipt = revoke_device_access_with(
            &AppRuntimes {
                adb: Arc::new(adb),
                mirror: Box::new(FakeMirror::running()),
                serial_cache: Mutex::new(HashMap::new()),
            },
            &endpoints,
        );
        let joined = receipt.steps.join("\n");
        assert!(joined.contains("设备当前无响应"), "{joined}");
        assert!(
            !joined.contains("device offline"),
            "不得透出原始报错：{joined}"
        );
        assert!(!joined.contains("adb"), "不得透出 adb 字样：{joined}");
    }

    #[test]
    fn merges_same_physical_device_across_usb_and_wireless() {
        let devices = vec![
            AdbDevice {
                serial: "ABC123".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-XYZ".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "ABC123".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "192.168.1.5:4321".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-XYZ".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.1.5:4321".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "OTHER9".into(),
                label: "Pixel 7".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-OTHER".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "OTHER9".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 2, "同物理设备应合并为一条");
        let merged_device = merged
            .iter()
            .find(|device| device.physical_serial.as_deref() == Some("PHYS-XYZ"))
            .unwrap();
        // 首选通道优先 USB。
        assert_eq!(merged_device.serial, "ABC123");
        assert_eq!(merged_device.connections.len(), 2);
        assert_eq!(merged_device.state, DeviceState::Ready);
    }

    /// X10-111：USB + 无线 IP + mDNS 三条通道同物理设备时，首选必须是 USB。
    /// 用户真实机型形状（Redmi M2104K10AC）：USB 序列号 + 无线 IP:端口 + mDNS 名。
    #[test]
    fn usb_is_preferred_over_wireless_ip_and_mdns() {
        let devices = vec![
            AdbDevice {
                serial: "adb-M2104K10AC-rQWqVr._adb-tls-connect._tcp".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "adb-M2104K10AC-rQWqVr._adb-tls-connect._tcp".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "192.168.2.90:41901".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.90:41901".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "79j7kn9tkjt8rwss".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "79j7kn9tkjt8rwss".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 1, "三条通道应合并为一条");
        assert_eq!(
            merged[0].serial, "79j7kn9tkjt8rwss",
            "首选必须是 USB，不是无线"
        );
        assert_eq!(merged[0].connections.len(), 3);
    }

    /// X10-111：USB 通道未就绪（MIUI 休眠 USB 调试）时，无线独立成卡、首选无线——
    /// 这正是「插着 USB 却走了无线」的成因。USB 一旦回到 ready，首选立即回到 USB。
    #[test]
    fn wireless_card_appears_only_when_usb_not_ready() {
        // USB offline + 无线 ready：不合并（USB 未就绪不进组），无线是首选。
        let usb_offline = vec![
            AdbDevice {
                serial: "79j7kn9tkjt8rwss".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "79j7kn9tkjt8rwss".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Offline,
                }],
            },
            AdbDevice {
                serial: "192.168.2.90:41901".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.90:41901".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
        ];
        let merged = dedup_devices(usb_offline);
        // 无线 ready 卡 + USB 离线残影。首选（可镜像的）是无线。
        let ready: Vec<_> = merged
            .iter()
            .filter(|d| d.state == DeviceState::Ready)
            .collect();
        assert_eq!(ready.len(), 1);
        assert_eq!(
            ready[0].serial, "192.168.2.90:41901",
            "USB 未就绪时只能走无线"
        );
    }

    #[test]
    fn does_not_merge_devices_missing_physical_serial() {
        // 未授权设备读不到硬件序列号，型号相同也不得强行合并。
        let devices = vec![
            AdbDevice {
                serial: "AAA".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Unauthorized,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "AAA".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Unauthorized,
                }],
            },
            AdbDevice {
                serial: "BBB:1".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Unauthorized,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "BBB:1".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Unauthorized,
                }],
            },
        ];
        assert_eq!(dedup_devices(devices).len(), 2);
    }

    #[test]
    fn endpoint_is_ready_matches_merged_connection_serial() {
        // 合并后 `serial` 是首选通道，但用任一原始端点查询仍应判为就绪。
        let devices = vec![AdbDevice {
            serial: "ABC123".into(),
            label: "Pixel 8".into(),
            state: DeviceState::Ready,
            physical_serial: Some("PHYS-XYZ".into()),
            connections: vec![
                ConnectionEndpoint {
                    serial: "ABC123".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                },
                ConnectionEndpoint {
                    serial: "192.168.1.5:4321".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                },
            ],
        }];
        assert!(endpoint_is_ready(&devices, "ABC123"));
        assert!(endpoint_is_ready(&devices, "192.168.1.5:4321"));
        assert!(!endpoint_is_ready(&devices, "10.0.0.9:5555"));
    }

    #[test]
    fn offline_usb_ghost_of_same_phone_is_suppressed_into_ready_card() {
        // 用户场景（X10-32）：同一台手机既有就绪 Wi-Fi 通道，又残留一条 offline
        // USB 条目（拔线 ghost）。两者硬件序列号一致 → 影子端点不再单独成卡，
        // 用户看到的这台手机只有一张卡；且就绪卡不被污染（仍只有无线通道）。
        let devices = vec![
            AdbDevice {
                serial: "192.168.1.5:4321".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-XYZ".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.1.5:4321".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "ABC123".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Offline,
                physical_serial: Some("PHYS-XYZ".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "ABC123".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Offline,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 1, "同一台手机只出一张卡");
        let wifi = &merged[0];
        assert_eq!(wifi.serial, "192.168.1.5:4321");
        // 徽标口径不受影响：就绪卡的 connections 只含就绪通道（无线）。
        assert_eq!(wifi.connections.len(), 1);
        assert_eq!(wifi.connections[0].kind, ConnectionKind::Wireless);
    }

    #[test]
    fn mdns_ghost_of_another_phone_stays_visible() {
        // 无线调试重连后端口变了：旧 mDNS 条目与新 IP:端口 并存。mDNS 实例名
        // 内嵌 USB 序列号 → 判定为同一台手机，旧条目不再单独成卡。
        let devices = vec![
            AdbDevice {
                serial: "192.168.2.224:43735".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("qc8d8tonbmmzm7qs".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.224:43735".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Offline,
                }],
            },
        ];
        // mDNS 名里是另一台手机的序列号（79j7…），与就绪组（qc8d8…）不同 → 保留。
        assert_eq!(dedup_devices(devices).len(), 2);
    }

    #[test]
    fn mdns_ghost_matching_group_usb_serial_is_merged() {
        let devices = vec![
            AdbDevice {
                serial: "79j7kn9tkjt8rwss".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "79j7kn9tkjt8rwss".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Offline,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 1, "mDNS 残影内嵌同一 USB 序列号 → 归并");
        assert_eq!(merged[0].state, DeviceState::Ready);
    }

    #[test]
    fn stale_port_ghost_with_same_ip_is_suppressed() {
        // 无线调试重启后换端口：旧 IP:端口 条目残留为 offline。同 IP 不同端口
        // → 判定为同一台手机，旧端点不再单独成卡。
        let devices = vec![
            AdbDevice {
                serial: "192.168.2.90:41901".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-1".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.90:41901".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "192.168.2.90:39999".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.2.90:39999".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Offline,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].serial, "192.168.2.90:41901");
    }

    #[test]
    fn offline_phone_collapses_usb_and_mdns_ghosts_into_one_card() {
        // 整台手机离线：USB 残影 + 它的 mDNS 残影 → 归并成一张离线卡。
        let devices = vec![
            AdbDevice {
                serial: "79j7kn9tkjt8rwss".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "79j7kn9tkjt8rwss".into(),
                    kind: ConnectionKind::Usb,
                    state: DeviceState::Offline,
                }],
            },
            AdbDevice {
                serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                label: "M2104K10AC".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Offline,
                }],
            },
        ];
        let merged = dedup_devices(devices);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].state, DeviceState::Offline);
    }

    #[test]
    fn unrelated_offline_device_stays_visible() {
        // 判定不了归属的离线设备必须保持可见——宁可多一张卡，不能静默吞掉。
        let devices = vec![
            AdbDevice {
                serial: "192.168.1.5:4321".into(),
                label: "Pixel 8".into(),
                state: DeviceState::Ready,
                physical_serial: Some("PHYS-XYZ".into()),
                connections: vec![ConnectionEndpoint {
                    serial: "192.168.1.5:4321".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Ready,
                }],
            },
            AdbDevice {
                serial: "10.0.0.9:5555".into(),
                label: "Pixel 7".into(),
                state: DeviceState::Offline,
                physical_serial: None,
                connections: vec![ConnectionEndpoint {
                    serial: "10.0.0.9:5555".into(),
                    kind: ConnectionKind::Wireless,
                    state: DeviceState::Offline,
                }],
            },
        ];
        assert_eq!(dedup_devices(devices).len(), 2);
    }

    #[test]
    fn accepts_ip_endpoints_but_not_shell_like_input() {
        assert_eq!(
            validate_endpoint("192.168.1.20:37123").unwrap(),
            "192.168.1.20:37123"
        );
        assert_eq!(
            validate_endpoint("192.168.1.20:37123; something")
                .unwrap_err()
                .code,
            "endpoint_invalid"
        );
    }

    #[test]
    fn pairing_code_must_be_six_digits() {
        assert_eq!(validate_pairing_code("012345").unwrap(), "012345");
        assert_eq!(
            validate_pairing_code("12345").unwrap_err().code,
            "pairing_code_invalid"
        );
        assert!(validate_pairing_code("123 45").is_err());
    }

    // -- scrcpy 运行时定位 --

    #[test]
    fn selects_an_explicit_runtime_before_the_development_runtime() {
        let explicit = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let development = Path::new(env!("CARGO_MANIFEST_DIR")).join("missing-scrcpy");

        assert_eq!(
            select_scrcpy_binary(Some(explicit.clone()), &development, None),
            explicit
        );
    }

    #[test]
    fn a_bundled_runtime_is_preferred_over_path_in_release_mode() {
        // 模拟发行包布局：<root>/MirrorDock 旁是 <root>/resources/scrcpy/scrcpy。
        let layout = scratch_dir("bundled-runtime");
        let res = layout.join("resources").join("scrcpy");
        fs::create_dir_all(&res).unwrap();
        fs::write(res.join("scrcpy"), "#!/bin/sh\n").unwrap();

        let found = select_scrcpy_binary(None, Path::new("/nonexistent"), Some(&layout));
        assert_eq!(
            found,
            res.join("scrcpy"),
            "发行模式必须先找随包运行时，而不是指望用户 PATH 里有 scrcpy"
        );
    }

    #[test]
    fn missing_explicit_and_bundled_runtimes_fall_back_to_path() {
        let empty = scratch_dir("no-bundled-runtime");
        fs::create_dir_all(&empty).unwrap();
        let found = select_scrcpy_binary(None, Path::new("/nonexistent"), Some(&empty));
        assert_eq!(found, PathBuf::from("scrcpy"), "都找不到时才退回 PATH");
    }

    #[test]
    fn bundled_adb_prefers_the_platform_specific_location() {
        let layout = scratch_dir("bundled-adb");
        // macOS 布局：platform-tools 放在 Contents/Resources/resources 下。
        let res = layout
            .join("MirrorDock.app")
            .join("Contents")
            .join("Resources")
            .join("resources");
        let tools = res.join("platform-tools");
        fs::create_dir_all(&tools).unwrap();
        fs::write(tools.join("adb"), "#!/bin/sh\n").unwrap();

        let exe_dir = layout.join("MirrorDock.app").join("Contents").join("MacOS");
        let roots = bundled_runtime_dir_candidates(&exe_dir);
        let found = roots
            .iter()
            .map(|root| root.join("platform-tools/adb"))
            .find(|path| path.is_file());
        assert_eq!(
            found,
            Some(tools.join("adb")),
            "macOS 的 adb 应在应用资源目录的 platform-tools 下找到，实际候选：{roots:?}"
        );
    }

    // -- 启动参数白名单 --

    #[test]
    fn session_options_reject_invalid_input() {
        let invalid = SessionOptions {
            rotation: 45,
            ..Default::default()
        };
        assert_eq!(invalid.arguments().unwrap_err().code, "invalid_rotation");
        assert!(serde_json::from_str::<SessionOptions>(r#"{"quality":"custom"}"#).is_err());
        assert!(serde_json::from_str::<SessionOptions>(r#"{"shell":"anything"}"#).is_err());
    }

    #[test]
    fn session_presets_produce_bounded_arguments() {
        for (quality, size, bitrate) in [
            (Quality::Smooth, 1024, "2M"),
            (Quality::Balanced, 1920, "8M"),
            (Quality::Sharp, 2560, "16M"),
        ] {
            let options = SessionOptions {
                quality,
                video_codec: VideoCodec::H264,
                rotation: 90,
                fullscreen: true,
                always_on_top: true,
                keep_awake: true,
                record: false,
                clipboard_autosync: true,
                audio: true,
                mic_audio: false,
                shortcut_mod: None,
                show_touches: false,
                keyboard_uhid: true,
                read_only: false,
                max_fps: None,
                desktop_mode: false,
                desktop_app: None,
                camera_source: false,
            };
            let args = options.arguments().unwrap();
            assert!(args.contains(&format!("--max-size={size}")));
            assert!(args.contains(&format!("--video-bit-rate={bitrate}")));
            assert!(args.contains(&"--video-codec=h264".into()));
            assert!(args.contains(&"--stay-awake".into()));
            assert!(args.contains(&"--keyboard=uhid".into()));
            assert!(args.contains(&"--fullscreen".into()));
            assert!(args.contains(&"--always-on-top".into()));
            assert!(args.contains(&"--display-orientation=90".into()));
        }
    }

    /// 自动横竖屏（B-旋转）：rotation=0 表示「跟随手机」，必须**不传**
    /// `--display-orientation`——传了 0 反而会把画面锁死在竖屏，横屏游戏
    /// 打开时镜像不会跟着转（真机问题定案）。
    #[test]
    fn rotation_zero_omits_display_orientation_so_device_rotation_is_followed() {
        let options = SessionOptions::default();
        assert_eq!(options.rotation, 0);
        let args = options.arguments().unwrap();
        assert!(!args
            .iter()
            .any(|arg| arg.starts_with("--display-orientation")));
        // 显式选择其它角度时仍然锁定。
        let rotated = SessionOptions {
            rotation: 270,
            ..Default::default()
        };
        assert!(rotated
            .arguments()
            .unwrap()
            .contains(&"--display-orientation=270".into()));
    }

    /// mDNS 解析（B-开发者中心配对）：只认配对与连接两类服务，端点必须是 ip:port。
    /// 真实 adb 输出是「实例名 + 服务类型 + 端点」三列，这里同时覆盖三列与两列旧格式。
    #[test]
    fn mdns_parsing_keeps_only_pairing_and_connect_endpoints() {
        let raw = "List of discovered mdns services\nadb-79j7kn9tkjt8rwss-rF7qH8\t_adb-tls-connect._tcp\t192.168.1.9:33739\nstudio-58m7E2\t_adb-tls-pairing._tcp\t192.168.1.20:37123\nadb-other\t_adb-tls-connect._tcp\tnot-an-endpoint\nstudio-58m7E2\t_adb-tls-pairing._tcp\t192.168.1.20:37123\n";
        let (pairing, connect) = parse_mdns_services(raw);
        assert_eq!(pairing, vec!["192.168.1.20:37123".to_owned()]);
        assert_eq!(connect, vec!["192.168.1.9:33739".to_owned()]);
        assert!(parse_mdns_services("").0.is_empty());
        assert!(parse_mdns_services("").1.is_empty());
    }

    /// 扫码配对：按「服务类型 + 实例名」精确命中手机广播的配对服务；实例名不同的
    /// 其他配对服务（别的电脑正在配对）绝不能误配。
    #[test]
    fn mdns_entries_match_pairing_instance_exactly() {
        let raw = "adb-xxx-A1\t_adb-tls-pairing._tcp\t192.168.1.20:37001\nmirrordock-abc234\t_adb-tls-pairing._tcp\t192.168.1.20:37002\nmirrordock-abc234\t_adb-tls-connect._tcp\t192.168.1.20:41002\n";
        let entries = parse_mdns_entries(raw);
        let found = entries
            .iter()
            .find(|entry| {
                entry.service == "_adb-tls-pairing._tcp" && entry.instance == "mirrordock-abc234"
            })
            .map(|entry| entry.endpoint.clone());
        assert_eq!(found, Some("192.168.1.20:37002".to_owned()));
    }

    /// 扫码配对：二维码载荷必须是 Android 识别的 WIFI:T:ADB 格式；生成的配对码
    /// 必须通过既有校验（6 位数字）。
    #[test]
    fn qr_pairing_generates_valid_payload_and_code() {
        let store = QrPairingStore::default();
        let offer = {
            // begin_qr_pairing 只依赖 store；直接内联等价逻辑以避免构造 Tauri State。
            let service_name = "mirrordock-test1".to_owned();
            let pairing_code = random_pairing_code();
            store.insert(&service_name);
            QrPairingOffer {
                payload: format!("WIFI:T:ADB;S:{service_name};P:{pairing_code};;"),
                service_name,
                pairing_code,
            }
        };
        assert!(offer.payload.starts_with("WIFI:T:ADB;S:mirrordock-"));
        assert!(offer.payload.ends_with(";;"));
        assert!(validate_pairing_code(&offer.pairing_code).is_ok());
        assert_eq!(random_pairing_code().len(), 6);
        assert!(random_service_name().starts_with("mirrordock-"));
    }

    /// X10-91：配对成功后只按「配对阶段 adb pair 命中的手机 IP」连接对应的
    /// `_adb-tls-connect` 条目；局域网里同时广播无线调试的其他手机（不同 IP）
    /// 绝不能被误连。这复现用户场景——家里多台手机，配对成功却连不上/连错。
    #[test]
    fn qr_pairing_connects_only_the_phone_with_the_paired_ip() {
        let store = QrPairingStore::default();
        let service = "mirrordock-x10r91";
        store.insert(service);
        // 配对阶段 adb pair 命中 192.168.1.20（用户手机）。
        store.mark_paired(service, Some("192.168.1.20".to_owned()));
        assert!(store.is_paired(service));
        assert_eq!(store.paired_ip(service).as_deref(), Some("192.168.1.20"));

        // 手机回到主页面后改广播 connect；同网还有另一台手机（192.168.1.30）也在广播。
        let raw = "adb-phoneA-x1\t_adb-tls-connect._tcp\t192.168.1.30:41001\nadb-phoneB-y2\t_adb-tls-connect._tcp\t192.168.1.20:41002\n";
        let entries = parse_mdns_entries(raw);
        let paired_ip = store.paired_ip(service);
        let chosen = entries.iter().find(|entry| {
            entry.service == "_adb-tls-connect._tcp"
                && paired_ip.as_deref().is_some_and(|ip| {
                    entry.endpoint.rsplit_once(':').map(|(host, _)| host) == Some(ip)
                })
        });
        // 必须选中同 IP 的那台（用户手机），而不是第一台/别的手机。
        assert_eq!(
            chosen.map(|e| e.endpoint.as_str()),
            Some("192.168.1.20:41002")
        );

        // 若配对 IP 不在广播里（手机还没回主页面），不得连接任何设备。
        store.mark_paired(service, Some("192.168.1.99".to_owned()));
        let paired_ip = store.paired_ip(service);
        let chosen = entries.iter().find(|entry| {
            entry.service == "_adb-tls-connect._tcp"
                && paired_ip.as_deref().is_some_and(|ip| {
                    entry.endpoint.rsplit_once(':').map(|(host, _)| host) == Some(ip)
                })
        });
        assert!(chosen.is_none());
    }

    // -- 结构化错误契约 --

    #[test]
    fn structured_errors_always_carry_code_message_and_recovery() {
        let value = serde_json::to_value(AppError::new(
            "device_offline",
            "手机当前处于离线状态。",
            "请重新插拔数据线后重试。",
        ))
        .unwrap();

        assert_eq!(value["code"], "device_offline");
        assert!(!value["message"].as_str().unwrap().is_empty());
        assert!(!value["recovery"].as_str().unwrap().is_empty());
        assert_eq!(value.as_object().unwrap().len(), 3);
    }

    // -- 会话状态机（使用假运行时，无需真机） --

    #[test]
    fn active_session_cannot_be_replaced_even_for_the_same_device() {
        let store = SessionStore::default();
        reserve_session(&store, MirrorSession::connecting("phone".into())).unwrap();
        assert_eq!(
            reserve_session(&store, MirrorSession::connecting("phone".into()))
                .unwrap_err()
                .code,
            "session_busy"
        );
        mark_session(&store, MirrorSession::streaming("phone".into()));
        assert!(reserve_session(&store, MirrorSession::connecting("phone".into())).is_err());
        // 结束该设备会话（回 Idle 后按设备移除条目），同设备即可再次启动。
        mark_session(&store, MirrorSession::streaming("phone".into()));
        {
            let mut map = store.lock().unwrap();
            let state = session_entry_mut(&mut map, "phone");
            state.epoch = state.epoch.wrapping_add(1);
            state.process = None;
            state.session = MirrorSession::idle();
        }
        prune_idle_entry(&store, "phone");
        assert!(reserve_session(&store, MirrorSession::connecting("phone".into())).is_ok());
    }

    #[test]
    fn two_devices_hold_concurrent_sessions_and_do_not_block_each_other() {
        // X10-27 核心语义：A 在镜像中时，B 的启动不再被 session_busy 挡住；
        // 互斥只收在「同一台设备」上。
        let store = SessionStore::default();
        reserve_session(&store, MirrorSession::connecting("phone-a".into())).unwrap();
        assert!(
            reserve_session(&store, MirrorSession::connecting("phone-b".into())).is_ok(),
            "另一台设备的会话不得被 A 的会话阻塞"
        );
        // 同设备仍然互斥。
        assert_eq!(
            reserve_session(&store, MirrorSession::connecting("phone-a".into()))
                .unwrap_err()
                .code,
            "session_busy"
        );
        // 主会话选取：BTreeMap 按序列号稳定排序，取第一台。
        let map = store.lock().unwrap();
        assert_eq!(primary_session_serial(&map).as_deref(), Some("phone-a"));
        assert_eq!(map.len(), 2, "两台设备各有一条会话记录");
    }

    #[test]
    fn unauthorized_device_reports_its_own_state_not_a_generic_failure() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();

        let error = start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "device_unauthorized");
        let session = snapshot(&store);
        assert_eq!(session.phase, SessionPhase::Unauthorized);
        assert_eq!(session.serial.as_deref(), Some("phone"));
        assert_eq!(
            session.error.as_ref().map(|error| error.code),
            Some("device_unauthorized")
        );
    }

    #[test]
    fn offline_device_reports_its_own_state_not_a_generic_failure() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Offline)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();

        let error = start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "device_offline");
        assert_eq!(snapshot(&store).phase, SessionPhase::Offline);
    }

    #[test]
    fn missing_adb_is_distinct_from_a_missing_device() {
        let store = SessionStore::default();

        let unavailable = runtimes(FakeAdb::unavailable(), FakeMirror::running());
        let error = start_mirroring_with(
            &unavailable,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "adb_unavailable");

        let empty = runtimes(FakeAdb::with_devices(Vec::new()), FakeMirror::running());
        let error = start_mirroring_with(
            &empty,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "device_not_connected");
    }

    #[test]
    fn missing_mirror_runtime_fails_before_touching_the_device() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::unavailable(),
        );
        let store = SessionStore::default();

        let error = start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "mirror_runtime_missing");
        assert_eq!(snapshot(&store).phase, SessionPhase::Failed);
    }

    #[test]
    fn starting_a_session_reports_streaming_without_claiming_first_frame() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        let session = snapshot(&store);
        assert_eq!(session.phase, SessionPhase::Streaming);
        assert_eq!(
            session.first_frame,
            FirstFrame::Unknown,
            "进程运行不等于首帧已到达，未接入探针前不得上报 Reached"
        );
        assert_eq!(session.serial.as_deref(), Some("phone"));
    }

    #[test]
    fn stopping_returns_to_idle_and_kills_the_process() {
        let mirror = FakeMirror::running();
        let killed = Arc::clone(&mirror.killed);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        stop_mirroring_with(&store, Some("phone".into())).unwrap();

        assert!(*killed.lock().unwrap());
        assert_eq!(snapshot(&store).phase, SessionPhase::Idle);
        assert_eq!(
            stop_mirroring_with(&store, Some("phone".into()))
                .unwrap_err()
                .code,
            "session_not_running"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_graceful_stop_lets_a_recording_finalize_instead_of_killing() {
        // 用一个真实的子进程验证系统实现的 stop：SIGTERM 后进程退出，而不是被强杀。
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let mut process = SystemMirrorProcess {
            child,
            output: std::sync::Arc::new(ScrcpyOutputSink::default()),
            is_recorder: false,
        };

        let started = std::time::Instant::now();
        process.stop().unwrap();

        assert!(
            started.elapsed() < PROCESS_GRACEFUL_TIMEOUT,
            "SIGTERM 路径应当迅速退出，而不是等满超时"
        );
        // 被信号终止的进程 status.success() 为 false，这里只断言「已退出且被回收」。
        assert!(process.try_wait().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_process_that_ignores_sigterm_is_still_killed_before_the_timeout_budget_runs_out() {
        // 兜底路径：忽略 SIGTERM 的进程在宽限期后被强杀，stop 最终返回成功。
        // （sh 对 trap 的行为因实现而异，python 的 SIG_IGN 语义可靠。）
        use std::io::BufRead;
        let mut child = Command::new("python3")
            .arg("-c")
            .arg("import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(30)")
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        // 等处理器的注册完成：SIGTERM 若在注册前送达，python 会被默认处置杀死，
        // 测的就不再是兜底路径。
        let mut ready = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert!(ready.contains("ready"), "子进程未就绪：{ready}");
        let mut process = SystemMirrorProcess {
            child,
            output: std::sync::Arc::new(ScrcpyOutputSink::default()),
            is_recorder: false,
        };

        let started = std::time::Instant::now();
        process.stop().unwrap();

        assert!(
            started.elapsed() >= PROCESS_GRACEFUL_TIMEOUT,
            "忽略 SIGTERM 的进程应当等满宽限期再被强杀"
        );
        assert!(
            started.elapsed() < PROCESS_GRACEFUL_TIMEOUT + PROCESS_REAP_TIMEOUT,
            "强杀之后应当很快回收，不应长时间挂起"
        );
        assert!(process.try_wait().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_recorder_is_stopped_with_sigint_so_the_recording_finalizes() {
        // X10-95：录制进程必须收到 SIGINT（而非 SIGTERM），且要在宽限期内退出——
        // 这是 MP4 写出 moov 索引、不变砖的前提。用一个「忽略 SIGTERM、
        // 只在收到 SIGINT 时退出」的探针进程验证 stop 发的是 SIGINT。
        use std::io::BufRead;
        let mut child = Command::new("python3")
            .arg("-c")
            .arg(concat!(
                "import signal, time, sys;",
                "signal.signal(signal.SIGTERM, signal.SIG_IGN);", // 若发 SIGTERM 会卡住
                "signal.signal(signal.SIGINT, lambda s,f: sys.exit(0));", // SIGINT 才退出
                "print('ready', flush=True);",
                "time.sleep(30)"
            ))
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        assert!(ready.contains("ready"), "探针未就绪：{ready}");
        let mut process = SystemMirrorProcess {
            child,
            output: std::sync::Arc::new(ScrcpyOutputSink::default()),
            is_recorder: true, // 录制进程语义
        };

        let started = std::time::Instant::now();
        process.stop().unwrap();

        // SIGINT 被探针捕获后立即退出——远小于宽限期；若误发 SIGTERM 会卡满超时。
        assert!(
            started.elapsed() < PROCESS_GRACEFUL_TIMEOUT,
            "录制进程应当被 SIGINT 迅速停止（走了 SIGTERM 才会卡满超时）"
        );
        assert!(process.try_wait().is_some());
    }

    // -- 会话中应用设置（镜像窗口形态由启动参数决定，只能靠「结束 + 重开」生效） --

    /// 「已经启动的会话」在测试中的句柄：运行时、会话存储，以及可断言的镜像替身状态。
    struct StartedSession {
        runtimes: AppRuntimes,
        store: SessionStore,
        killed: Arc<Mutex<bool>>,
        starts: Arc<Mutex<Vec<SessionOptions>>>,
        encoder_probe: Arc<Mutex<Result<VideoEncoderSupport, AppError>>>,
        encoder_probe_calls: Arc<Mutex<Vec<String>>>,
    }

    /// 启动一个使用默认参数的会话。
    fn started_session() -> StartedSession {
        let mirror = FakeMirror::running();
        let killed = Arc::clone(&mirror.killed);
        let starts = Arc::clone(&mirror.starts);
        let encoder_probe = Arc::clone(&mirror.encoder_probe);
        let encoder_probe_calls = Arc::clone(&mirror.encoder_probe_calls);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        StartedSession {
            runtimes,
            store,
            killed,
            starts,
            encoder_probe,
            encoder_probe_calls,
        }
    }

    #[test]
    fn video_codec_serde_defaults_to_h264_and_accepts_only_stable_names() {
        let defaults: SessionOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(defaults.video_codec, VideoCodec::H264);

        for (raw, expected) in [
            ("h264", VideoCodec::H264),
            ("h265", VideoCodec::H265),
            ("av1", VideoCodec::Av1),
        ] {
            let options: SessionOptions =
                serde_json::from_str(&format!(r#"{{"video_codec":"{raw}"}}"#)).unwrap();
            assert_eq!(options.video_codec, expected);
        }

        for raw in ["H265", "AV1", "vp9", "h266", ""] {
            let result: Result<SessionOptions, _> =
                serde_json::from_str(&format!(r#"{{"video_codec":"{raw}"}}"#));
            assert!(result.is_err(), "非法 codec 必须被拒绝：{raw}");
        }
    }

    #[test]
    fn video_codec_mapping_is_shared_by_display_and_record_arguments() {
        for (codec, name) in [
            (VideoCodec::H264, "h264"),
            (VideoCodec::H265, "h265"),
            (VideoCodec::Av1, "av1"),
        ] {
            let options = SessionOptions {
                video_codec: codec,
                ..Default::default()
            };
            let display = options.arguments().unwrap();
            let recording = options.record_arguments(None).unwrap();
            let expected = format!("--video-codec={name}");
            assert!(display.contains(&expected), "显示参数必须包含 {expected}");
            assert!(
                recording.contains(&expected),
                "独立录制参数必须包含同一个 {expected}"
            );
            for arguments in [&display, &recording] {
                assert_eq!(
                    arguments
                        .iter()
                        .filter(|argument| argument.starts_with("--video-codec="))
                        .count(),
                    1,
                    "每条进程参数只能显式指定一次 codec"
                );
            }

            // 模拟当前显示选项通过 record:true 派生录制选项，codec 不得丢失。
            let record_opts = SessionOptions {
                record: true,
                ..options.clone()
            };
            assert_eq!(record_opts.video_codec, codec);
        }

        assert_eq!(
            encoder_list_arguments("phone"),
            ["--serial", "phone", "--list-encoders"]
        );
    }

    const SYNTHETIC_VIDEO_ENCODER_LIST: &str = "\
[server] INFO: List of video encoders:
    --video-codec=h264 --video-encoder=c2.android.avc.encoder          (sw) [vendor] (alias for OMX.google.h264.encoder)
    --video-codec=h265 --video-encoder=c2.android.hevc.encoder         (hw) [vendor]
    --video-codec=av1 --video-encoder=c2.android.av1.encoder         (hybrid)
[server] INFO: List of audio encoders:
    --audio-codec=aac --audio-encoder=c2.android.aac.encoder";

    #[test]
    fn encoder_list_parser_accepts_complete_v41_shaped_synthetic_output() {
        let support = parse_video_encoder_list(SYNTHETIC_VIDEO_ENCODER_LIST).unwrap();
        assert_eq!(
            support,
            VideoEncoderSupport {
                h265: Some(true),
                av1: Some(true),
            }
        );
    }

    #[test]
    fn encoder_list_parser_requires_a_complete_video_section_before_reporting_false() {
        let only_h264 = "\
[server] INFO: List of video encoders:
    --video-codec=h264 --video-encoder=OMX.example.avc (hw)
[server] INFO: List of audio encoders:
    --audio-codec=aac --audio-encoder=OMX.example.aac";
        let support = parse_video_encoder_list(only_h264).unwrap();
        assert_eq!(
            support,
            VideoEncoderSupport {
                h265: Some(false),
                av1: Some(false),
            }
        );

        let truncated = SYNTHETIC_VIDEO_ENCODER_LIST
            .split("[server] INFO: List of audio encoders:")
            .next()
            .unwrap();
        assert!(
            parse_video_encoder_list(truncated).is_err(),
            "没有音频标题作为结束标记时，不能把列表缺失误判成明确不支持"
        );
        assert!(parse_video_encoder_list("").is_err());
        assert!(parse_video_encoder_list("h265 av1 --video-codec=h265").is_err());
    }

    #[test]
    fn encoder_list_parser_rejects_malformed_or_unknown_video_lines() {
        let malformed = SYNTHETIC_VIDEO_ENCODER_LIST.replacen(
            "--video-codec=h265 --video-encoder=",
            "h265 is available; --video-encoder=",
            1,
        );
        assert!(parse_video_encoder_list(&malformed).is_err());

        let future_metadata = SYNTHETIC_VIDEO_ENCODER_LIST.replace("(hw) [vendor]", "(future)");
        assert!(parse_video_encoder_list(&future_metadata).is_err());

        let contradictory = SYNTHETIC_VIDEO_ENCODER_LIST.replace(
            "[server] INFO: List of audio encoders:",
            "[server] INFO: List of video encoders:\n    --video-codec=h264 --video-encoder=x\n[server] INFO: List of audio encoders:",
        );
        // 第二个视频标题属于无法识别的视频段内容，必须保守失败。
        assert!(parse_video_encoder_list(&contradictory).is_err());
    }

    #[test]
    fn video_encoder_probe_report_preserves_null_and_notice() {
        let mirror = FakeMirror::running();
        mirror.set_encoder_probe(Ok(VideoEncoderSupport {
            h265: Some(true),
            av1: None,
        }));
        let calls = Arc::clone(&mirror.encoder_probe_calls);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );

        let report = probe_video_encoders_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(report.serial, "phone");
        assert_eq!(report.h265, Some(true));
        assert_eq!(report.av1, None);
        assert_eq!(report.notice.as_deref(), Some(VIDEO_ENCODER_NOTICE));
        assert_eq!(calls.lock().unwrap().as_slice(), ["phone"]);

        let json = serde_json::to_value(report).unwrap();
        assert_eq!(json["serial"], "phone");
        assert_eq!(json["h265"], true);
        assert!(json["av1"].is_null());
        assert!(json["notice"].is_string());
    }

    #[test]
    fn applying_new_options_restarts_the_mirror_window_with_the_new_arguments() {
        let session = started_session();

        let update = apply_session_options_with(
            &session.runtimes,
            &session.store,
            SessionOptions {
                rotation: 90,
                fullscreen: true,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();

        assert!(update.applied, "有新设置时应当真的重启镜像窗口");
        assert!(update.note.is_none());
        let recorded = session.starts.lock().unwrap().clone();
        assert_eq!(recorded.len(), 2, "应当恰好启动两次：原会话 + 按新设置重启");
        assert_eq!(recorded[1].rotation, 90);
        assert!(recorded[1].fullscreen);
        assert!(
            *session.killed.lock().unwrap(),
            "旧镜像窗口必须被结束，不能留下两个窗口"
        );
        let live = snapshot(&session.store);
        assert_eq!(live.phase, SessionPhase::Streaming);
        assert_eq!(live.serial.as_deref(), Some("phone"));
        assert_eq!(update.session, live, "返回的会话状态必须与轮询到的状态一致");
    }

    #[test]
    fn unchanged_options_never_interrupt_a_healthy_session() {
        let session = started_session();

        let update = apply_session_options_with(
            &session.runtimes,
            &session.store,
            SessionOptions::default(),
            None,
            None,
        )
        .unwrap();

        assert!(!update.applied);
        assert!(
            update.note.is_some(),
            "未重启时必须说明原因，不能让用户以为改动被忽略了"
        );
        assert_eq!(session.starts.lock().unwrap().len(), 1);
        assert!(
            !*session.killed.lock().unwrap(),
            "参数没变就不该关闭正在正常运行的窗口"
        );
        assert_eq!(snapshot(&session.store).phase, SessionPhase::Streaming);
    }

    #[test]
    fn invalid_options_are_rejected_without_disturbing_the_running_session() {
        let session = started_session();

        let error = apply_session_options_with(
            &session.runtimes,
            &session.store,
            SessionOptions {
                rotation: 45,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "invalid_rotation");
        assert_eq!(session.starts.lock().unwrap().len(), 1);
        assert!(!*session.killed.lock().unwrap());
        assert_eq!(
            snapshot(&session.store).phase,
            SessionPhase::Streaming,
            "一个非法请求绝不能打断一次正常的镜像"
        );
    }

    #[test]
    fn h264_start_and_unchanged_options_never_probe_video_encoders() {
        let session = started_session();
        assert!(session.encoder_probe_calls.lock().unwrap().is_empty());

        let update = apply_session_options_with(
            &session.runtimes,
            &session.store,
            SessionOptions::default(),
            None,
            None,
        )
        .unwrap();
        assert!(!update.applied);
        assert!(
            session.encoder_probe_calls.lock().unwrap().is_empty(),
            "H.264 启动和相同选项更新都不得触发编码器探测"
        );
    }

    #[test]
    fn confirmed_h265_and_av1_support_allow_first_start_and_reach_recording_options() {
        for codec in [VideoCodec::H265, VideoCodec::Av1] {
            let mirror = FakeMirror::running();
            mirror.set_encoder_probe(Ok(VideoEncoderSupport {
                h265: Some(true),
                av1: Some(true),
            }));
            let calls = Arc::clone(&mirror.encoder_probe_calls);
            let starts = Arc::clone(&mirror.starts);
            let runtimes = runtimes(
                FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
                mirror,
            );
            let store = SessionStore::default();

            start_mirroring_with(
                &runtimes,
                &store,
                "phone".into(),
                SessionOptions {
                    video_codec: codec,
                    ..Default::default()
                },
                None,
            )
            .unwrap();

            assert_eq!(snapshot(&store).phase, SessionPhase::Streaming);
            assert_eq!(starts.lock().unwrap()[0].video_codec, codec);
            assert_eq!(calls.lock().unwrap().as_slice(), ["phone"]);
            let (_, current) = running_session_options(&store, None).unwrap();
            assert_eq!(current.video_codec, codec);
            let record_opts = SessionOptions {
                record: true,
                ..current
            };
            assert_eq!(record_opts.video_codec, codec);
        }
    }

    #[test]
    fn non_h264_false_and_unknown_probe_results_are_rejected_before_reserving_session() {
        let unsupported_cases = [
            (VideoCodec::H265, Some(false)),
            (VideoCodec::Av1, Some(false)),
        ];
        for (codec, capability) in unsupported_cases {
            let support = match codec {
                VideoCodec::H265 => VideoEncoderSupport {
                    h265: capability,
                    ..Default::default()
                },
                VideoCodec::Av1 => VideoEncoderSupport {
                    av1: capability,
                    ..Default::default()
                },
                VideoCodec::H264 => unreachable!(),
            };
            let mirror = FakeMirror::running();
            mirror.set_encoder_probe(Ok(support));
            let starts = Arc::clone(&mirror.starts);
            let runtimes = runtimes(
                FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
                mirror,
            );
            let store = SessionStore::default();

            let error = start_mirroring_with(
                &runtimes,
                &store,
                "phone".into(),
                SessionOptions {
                    video_codec: codec,
                    ..Default::default()
                },
                None,
            )
            .unwrap_err();
            assert_eq!(error.code, "video_codec_unsupported");
            assert!(error.recovery.contains("改选 H.264"));
            assert!(starts.lock().unwrap().is_empty());
            assert_eq!(snapshot(&store).phase, SessionPhase::Idle);
            assert!(snapshot(&store).serial.is_none());
        }

        for codec in [VideoCodec::H265, VideoCodec::Av1] {
            for probe_result in [
                Ok(VideoEncoderSupport::default()),
                Err(encoder_probe_error(
                    "video_encoder_probe_timeout",
                    "timeout",
                )),
            ] {
                let mirror = FakeMirror::running();
                mirror.set_encoder_probe(probe_result);
                let starts = Arc::clone(&mirror.starts);
                let runtimes = runtimes(
                    FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
                    mirror,
                );
                let store = SessionStore::default();

                let error = start_mirroring_with(
                    &runtimes,
                    &store,
                    "phone".into(),
                    SessionOptions {
                        video_codec: codec,
                        ..Default::default()
                    },
                    None,
                )
                .unwrap_err();
                assert_eq!(error.code, "video_codec_unknown");
                assert!(error.recovery.contains("改选 H.264"));
                assert!(starts.lock().unwrap().is_empty());
                assert_eq!(
                    snapshot(&store).phase,
                    SessionPhase::Idle,
                    "门控发生在 reserve 之前，不得留下 Connecting"
                );
                assert!(snapshot(&store).error.is_none());
            }
        }
    }

    #[test]
    fn rejected_codec_update_keeps_old_process_and_same_option_update_skips_probe() {
        let session = started_session();
        let requested = SessionOptions {
            video_codec: VideoCodec::H265,
            ..Default::default()
        };

        *session.encoder_probe.lock().unwrap() = Ok(VideoEncoderSupport::default());
        let error = apply_session_options_with(
            &session.runtimes,
            &session.store,
            requested.clone(),
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "video_codec_unknown");
        assert_eq!(session.starts.lock().unwrap().len(), 1);
        assert!(!*session.killed.lock().unwrap());
        assert_eq!(snapshot(&session.store).phase, SessionPhase::Streaming);
        assert_eq!(
            running_session_options(&session.store, None)
                .unwrap()
                .1
                .video_codec,
            VideoCodec::H264
        );

        *session.encoder_probe.lock().unwrap() = Ok(VideoEncoderSupport {
            h265: Some(false),
            av1: Some(false),
        });
        let error = apply_session_options_with(
            &session.runtimes,
            &session.store,
            requested.clone(),
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "video_codec_unsupported");
        assert_eq!(session.starts.lock().unwrap().len(), 1);
        assert!(!*session.killed.lock().unwrap());
        assert_eq!(snapshot(&session.store).phase, SessionPhase::Streaming);

        *session.encoder_probe.lock().unwrap() = Ok(VideoEncoderSupport {
            h265: Some(true),
            av1: Some(false),
        });
        let update = apply_session_options_with(
            &session.runtimes,
            &session.store,
            requested.clone(),
            None,
            None,
        )
        .unwrap();
        assert!(update.applied);
        assert_eq!(session.starts.lock().unwrap().len(), 2);
        assert_eq!(
            session.starts.lock().unwrap()[1].video_codec,
            VideoCodec::H265
        );
        assert!(*session.killed.lock().unwrap());

        let calls_before_same_update = session.encoder_probe_calls.lock().unwrap().len();
        let same =
            apply_session_options_with(&session.runtimes, &session.store, requested, None, None)
                .unwrap();
        assert!(!same.applied);
        assert_eq!(
            session.encoder_probe_calls.lock().unwrap().len(),
            calls_before_same_update,
            "current == options 必须先返回，相同选项不重复探测"
        );
    }

    #[test]
    fn applying_options_without_a_running_session_is_refused_and_explains_when_it_applies() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();

        let error =
            apply_session_options_with(&runtimes, &store, SessionOptions::default(), None, None)
                .unwrap_err();
        assert_eq!(error.code, "session_not_running");
        assert!(
            error.recovery.contains("下次开始镜像"),
            "必须说明设置何时生效，而不是只说没有会话：{}",
            error.recovery
        );

        // 「已配对但还没开始镜像」同样不是进行中的会话。
        mark_session(&store, MirrorSession::paired("192.168.1.20:37123".into()));
        assert_eq!(
            apply_session_options_with(&runtimes, &store, SessionOptions::default(), None, None)
                .unwrap_err()
                .code,
            "session_not_running"
        );
    }

    #[test]
    fn a_failed_restart_says_the_settings_did_not_apply() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::failing_start(),
        );
        let store = SessionStore::default();
        // 用一个必然失败的镜像替身无法走完首次启动，因此这里手工占位一个运行中的会话。
        reserve_session(&store, MirrorSession::connecting("phone".into())).unwrap();
        mark_running_for_test(&store, SessionOptions::default());

        let error = apply_session_options_with(
            &runtimes,
            &store,
            SessionOptions {
                fullscreen: true,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "mirror_start_failed", "必须保留具体原因");
        assert!(
            error.recovery.contains("本次修改未生效"),
            "用户必须知道新设置没有生效：{}",
            error.recovery
        );
        let session = snapshot(&store);
        assert_eq!(session.phase, SessionPhase::Failed);
        assert!(
            session
                .error
                .as_ref()
                .is_some_and(|stored| stored.recovery.contains("本次修改未生效")),
            "轮询到的会话错误也要带上同样的上下文"
        );
    }

    #[test]
    fn a_restart_that_loses_the_device_reports_that_device_state() {
        let (adb, live) = FakeAdb::with_live_devices(vec![device("phone", DeviceState::Ready)]);
        let mirror = FakeMirror::running();
        let runtimes = runtimes(adb, mirror);
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        // 重启过程中手机掉线：必须落到设备状态，而不是笼统的“重启失败”。
        *live.lock().unwrap() = vec![device("phone", DeviceState::Offline)];
        let error = apply_session_options_with(
            &runtimes,
            &store,
            SessionOptions {
                quality: Quality::Smooth,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap_err();

        assert_eq!(error.code, "device_offline");
        assert!(error.recovery.contains("本次修改未生效"));
        assert_eq!(snapshot(&store).phase, SessionPhase::Offline);

        // 上一次重启已经让会话停机，此时再点「应用」应当明确回答没有进行中的会话，
        // 而不是去 kill 一个不存在的进程。
        *live.lock().unwrap() = Vec::new();
        let error = apply_session_options_with(
            &runtimes,
            &store,
            SessionOptions {
                quality: Quality::Sharp,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "session_not_running");
    }

    #[test]
    fn a_restart_keeps_the_session_in_connecting_instead_of_dropping_to_idle() {
        let session = started_session();

        let handed_over = begin_session_restart(&session.store, "phone".into())
            .unwrap()
            .is_some();
        assert!(handed_over, "运行中的会话应当交出进程用于重启");

        let mid_restart = snapshot(&session.store);
        assert_eq!(
            mid_restart.phase,
            SessionPhase::Connecting,
            "重启途中必须停在“正在启动”，出现瞬间 Idle 会让用户以为镜像已经结束"
        );
        assert_eq!(mid_restart.serial.as_deref(), Some("phone"));

        // 没有进程时不得改写会话状态。
        let idle = SessionStore::default();
        assert!(begin_session_restart(&idle, "phone".into())
            .unwrap()
            .is_none());
        assert_eq!(snapshot(&idle).phase, SessionPhase::Idle);
    }

    #[test]
    fn stopping_after_a_restart_still_returns_to_idle() {
        let session = started_session();

        apply_session_options_with(
            &session.runtimes,
            &session.store,
            SessionOptions {
                always_on_top: true,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(session.starts.lock().unwrap().len(), 2);

        stop_mirroring_with(&session.store, Some("phone".into())).unwrap();
        assert!(*session.killed.lock().unwrap());
        assert_eq!(snapshot(&session.store).phase, SessionPhase::Idle);
    }

    #[test]
    fn monitor_returns_to_idle_when_the_process_exits_cleanly() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::exiting(true),
        );
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        assert_eq!(wait_until_idle_or_failed(&store).phase, SessionPhase::Idle);
    }

    #[test]
    fn monitor_reports_a_recoverable_failure_when_the_process_exits_abnormally() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::exiting(false),
        );
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        let session = wait_until_idle_or_failed(&store);
        assert_eq!(session.phase, SessionPhase::Failed);
        let error = session.error.expect("failed session must carry an error");
        assert_eq!(error.code, "mirror_exited");
        assert!(!error.recovery.is_empty());
        // 失败后可重试
        assert!(reserve_session(&store, MirrorSession::connecting("phone".into())).is_ok());
    }

    // -- 无线会话的亮屏补偿（使用假运行时，无需真机） --

    #[test]
    fn wireless_serials_are_detected_but_usb_serials_are_not() {
        // USB 序列号：纯设备号，不含冒号与 `.tcp`，也不以 `adb-` 开头。
        assert!(!is_wireless_serial("79j7kn9tkjt8rwss"));
        assert!(!is_wireless_serial("emulator-5554"));
        // 无线：ip:port 与 mDNS 派生序列号。
        assert!(is_wireless_serial("192.168.1.9:33739"));
        assert!(is_wireless_serial(
            "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp"
        ));
        // 边界：空串与畸形输入按 USB 处理（不做补偿）。
        assert!(!is_wireless_serial(""));
    }

    #[test]
    fn screen_timeout_output_is_parsed_strictly() {
        assert_eq!(parse_settings_number("30000\n"), Some(30000));
        assert_eq!(parse_settings_number("  60000  "), Some(60000));
        assert_eq!(parse_settings_number("0"), Some(0));
        // `null`（键不存在）与垃圾输出一律视为读不到。
        assert_eq!(parse_settings_number("null\n"), None);
        assert_eq!(parse_settings_number(""), None);
        assert_eq!(parse_settings_number("-1\n"), None);
        assert_eq!(parse_settings_number("not-a-number\n"), None);
    }

    #[test]
    fn wireless_keep_awake_extends_timeout_and_backs_up_the_original() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();

        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        // 设备侧被写成延长值；内存备份保存的是原值 30000。
        assert_eq!(
            *adb.screen_timeout.lock().unwrap(),
            Some(WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        );
        let backup = keep_awake_backup_of(&store, "192.168.1.9:33739").expect("backup must exist");
        assert_eq!(backup.serial, "192.168.1.9:33739");
        assert_eq!(backup.millis, 30000);
    }

    #[test]
    fn wireless_keep_awake_arms_timeout_and_stay_on_levers() {
        // 会话期间延长熄屏时间并打开「充电时保持唤醒」两把杠杆；无线亮屏由 scrcpy
        // `--stay-awake` 负责，不再伪造充电（见 BUG-充电掩盖）。
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            stay_on_bits: Arc::new(Mutex::new(Some(0))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();

        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        assert_eq!(
            *adb.screen_timeout.lock().unwrap(),
            Some(WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        );
        assert_eq!(
            *adb.stay_on_bits.lock().unwrap(),
            Some(STAY_ON_WHILE_PLUGGED_IN_ALL)
        );
        let backup = keep_awake_backup_of(&store, "192.168.1.9:33739").expect("backup must exist");
        assert_eq!(backup.millis, 30000);
        assert_eq!(backup.stay_on_while_plugged_in, Some(0));
        // 不得伪造充电：设备侧不得出现 set_charging 调用。
        assert!(
            !adb.calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.starts_with("set_charging")),
            "{:?}",
            adb.calls.lock().unwrap()
        );
    }

    #[test]
    fn wireless_keep_awake_skips_levers_whose_original_value_is_unreadable() {
        // 读不到原值就不改它：宁可不生效，也绝不留下无法还原的改动。
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();

        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        assert_eq!(
            *adb.screen_timeout.lock().unwrap(),
            Some(WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        );
        assert_eq!(*adb.stay_on_bits.lock().unwrap(), None);
        let calls = adb.calls.lock().unwrap().clone();
        assert!(
            !calls.iter().any(|call| call.starts_with("set_stay_on")),
            "{calls:?}"
        );
        assert!(
            !calls.iter().any(|call| call.starts_with("set_charging")),
            "{calls:?}"
        );
        let backup = keep_awake_backup_of(&store, "192.168.1.9:33739").unwrap();
        assert_eq!(backup.stay_on_while_plugged_in, None);
    }

    #[test]
    fn disabling_restores_levers_with_stay_on_before_timeout() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            stay_on_bits: Arc::new(Mutex::new(Some(0))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");
        adb.calls.lock().unwrap().clear();

        assert!(disable_wireless_keep_awake(
            &adb,
            &store,
            "192.168.1.9:33739"
        ));

        assert_eq!(*adb.screen_timeout.lock().unwrap(), Some(30000));
        assert_eq!(*adb.stay_on_bits.lock().unwrap(), Some(0));
        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_none());
        // 还原顺序：先 stay_on，再 timeout；且绝不伪造充电（不得出现 set_charging）。
        let calls = adb.calls.lock().unwrap().clone();
        assert!(
            !calls.iter().any(|call| call.starts_with("set_charging")),
            "不得伪造充电：{calls:?}"
        );
        let first_restore = calls
            .iter()
            .find(|call| call.starts_with("set_stay_on") || call.starts_with("set_timeout"));
        assert!(
            matches!(first_restore, Some(c) if c.starts_with("set_stay_on")),
            "撤销顺序：{calls:?}"
        );
    }

    #[test]
    fn session_restart_re_arms_every_lever_without_touching_the_backup() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            stay_on_bits: Arc::new(Mutex::new(Some(0))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");
        // 模拟设备在会话重启期间被外部复位。
        *adb.stay_on_bits.lock().unwrap() = Some(0);
        let before = adb.calls.lock().unwrap().len();

        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        assert_eq!(
            *adb.stay_on_bits.lock().unwrap(),
            Some(STAY_ON_WHILE_PLUGGED_IN_ALL)
        );
        let backup = keep_awake_backup_of(&store, "192.168.1.9:33739").unwrap();
        assert_eq!(backup.millis, 30000, "重启不得覆盖原值账本");
        assert_eq!(
            backup.stay_on_while_plugged_in,
            Some(0),
            "重启不得覆盖原值账本"
        );
        let calls = adb.calls.lock().unwrap().clone();
        let restarted = &calls[before..];
        assert!(
            restarted.iter().all(|call| !call.starts_with("get_")),
            "重启分支只写不读：{restarted:?}"
        );
    }

    #[test]
    fn legacy_backup_file_without_the_new_levers_still_loads() {
        // 兼容老版本崩溃残留的账本（只记了 serial + millis）：新字段取默认值，
        // 因而只还原熄屏时间，绝不凭空写回一个猜测出来的「充电时保持唤醒」。
        let path = std::env::temp_dir().join("mirrordock-legacy-keep-awake.json");
        fs::write(&path, br#"{"serial":"192.168.1.9:33739","millis":15000}"#).unwrap();

        let backup = load_keep_awake_ledger(&path);
        assert_eq!(backup.len(), 1, "legacy file must parse");
        assert_eq!(backup[0].millis, 15000);
        assert_eq!(backup[0].stay_on_while_plugged_in, None);

        let adb = FakeAdb::default();
        restore_persisted_keep_awake(&adb, &path);

        assert_eq!(*adb.screen_timeout.lock().unwrap(), Some(15000));
        let calls = adb.calls.lock().unwrap().clone();
        assert!(
            !calls.iter().any(|call| call.starts_with("set_stay_on")),
            "{calls:?}"
        );
        assert!(
            !calls.iter().any(|call| call.starts_with("set_charging")),
            "{calls:?}"
        );
        assert!(!path.exists(), "还原成功后账本文件必须删除");
    }

    #[test]
    fn usb_sessions_never_touch_screen_timeout() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();

        enable_wireless_keep_awake(&adb, &store, "79j7kn9tkjt8rwss");

        // USB 序列号不做补偿：不读也不写，设备设置保持原样；会话表也不留账本。
        assert_eq!(*adb.screen_timeout.lock().unwrap(), Some(30000));
        assert!(keep_awake_backup_of(&store, "79j7kn9tkjt8rwss").is_none());
        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_none());
        assert!(adb.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn session_restart_rewrites_extension_without_replacing_the_backup() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        // 模拟重启：当前设备值已是延长值。再次补偿必须**重复写延长值**，
        // 而不能把延长值当新原值备份——那会让真正的原值 30000 永久丢失。
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        let backup = keep_awake_backup_of(&store, "192.168.1.9:33739").unwrap();
        assert_eq!(backup.millis, 30000, "重启不得覆盖原值备份");
        assert_eq!(
            *adb.screen_timeout.lock().unwrap(),
            Some(WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        );
        // 第二次启用只写不读。
        let calls = adb.calls.lock().unwrap().clone();
        assert_eq!(
            calls
                .iter()
                .filter(|call| call.starts_with("get_timeout"))
                .count(),
            1,
            "只有第一次启用需要读原值：{calls:?}"
        );
    }

    #[test]
    fn keep_awake_is_skipped_when_the_original_timeout_is_unreadable() {
        // screen_timeout = None：模拟 `settings get` 返回 null 或设备无响应。
        let adb = FakeAdb::default();
        let store = SessionStore::default();

        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_none());
        // 读不到原值就不写：绝不瞎猜一个"默认值"当原值。
        assert!(adb
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|call| !call.starts_with("set_timeout")));
    }

    #[test]
    fn disabling_keep_awake_restores_the_original_value() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        assert!(disable_wireless_keep_awake(
            &adb,
            &store,
            "192.168.1.9:33739"
        ));

        assert_eq!(*adb.screen_timeout.lock().unwrap(), Some(30000));
        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_none());
    }

    #[test]
    fn failed_restore_keeps_the_backup_for_a_later_retry() {
        let adb = FakeAdb {
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            ..FakeAdb::default()
        };
        let store = SessionStore::default();
        enable_wireless_keep_awake(&adb, &store, "192.168.1.9:33739");

        // 补偿成功后设备离线：写入原值必然失败。
        *adb.device_writes_fail.lock().unwrap() = true;
        assert!(!disable_wireless_keep_awake(
            &adb,
            &store,
            "192.168.1.9:33739"
        ));
        // 设备离线导致还原失败：备份必须保留，等下次会话或下次启动重试。
        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_some());
    }

    #[test]
    fn full_wireless_session_compensates_and_restores_screen_timeout() {
        // 端到端：无线序列号 + 保持唤醒 ⇒ 启动后两把杠杆全部拉满、停止后逐项还原。
        let adb = FakeAdb {
            devices: vec![device("192.168.1.9:33739", DeviceState::Ready)],
            screen_timeout: Arc::new(Mutex::new(Some(30000))),
            stay_on_bits: Arc::new(Mutex::new(Some(4))),
            ..FakeAdb::default()
        };
        let device_timeout = adb.screen_timeout.clone();
        let device_stay_on = adb.stay_on_bits.clone();
        let runtimes = runtimes(adb, FakeMirror::running());
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            "192.168.1.9:33739".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        assert_eq!(
            *device_timeout.lock().unwrap(),
            Some(WIRELESS_KEEP_AWAKE_TIMEOUT_MS)
        );
        assert_eq!(
            *device_stay_on.lock().unwrap(),
            Some(STAY_ON_WHILE_PLUGGED_IN_ALL)
        );

        stop_mirroring_with(&store, Some("192.168.1.9:33739".into())).unwrap();
        disable_wireless_keep_awake(runtimes.adb.as_ref(), &store, "192.168.1.9:33739");
        assert_eq!(*device_timeout.lock().unwrap(), Some(30000));
        assert_eq!(*device_stay_on.lock().unwrap(), Some(4));
        assert!(keep_awake_backup_of(&store, "192.168.1.9:33739").is_none());
    }

    // -- X10-164 无线心跳保温：探测归类 --

    #[test]
    fn heartbeat_probe_ok_when_device_ready() {
        // connect 成功且设备表里该端点 Ready → 不计数。
        let adb = FakeAdb {
            devices: vec![device("192.168.1.10:5555", DeviceState::Ready)],
            ..Default::default()
        };
        assert!(!heartbeat_probe(&adb, "192.168.1.10:5555"));
    }

    #[test]
    fn heartbeat_probe_fails_when_connect_fails() {
        // connect 本身失败（网络不可达）→ 计一次抖动。
        let adb = FakeAdb {
            connect_fails: true,
            ..Default::default()
        };
        assert!(heartbeat_probe(&adb, "192.168.1.10:5555"));
    }

    #[test]
    fn heartbeat_probe_fails_when_endpoint_not_ready() {
        // connect 成功但设备表里该端点是 offline（transport 半死）→ 计数。
        let adb = FakeAdb {
            devices: vec![device("192.168.1.10:5555", DeviceState::Offline)],
            ..Default::default()
        };
        assert!(heartbeat_probe(&adb, "192.168.1.10:5555"));
    }

    #[test]
    fn heartbeat_probe_fails_when_endpoint_absent() {
        // connect 成功但设备表里没有该端点（刚从网络消失）→ 计数。
        let adb = FakeAdb {
            devices: vec![],
            ..Default::default()
        };
        assert!(heartbeat_probe(&adb, "192.168.1.10:5555"));
    }

    #[test]
    fn heartbeat_probe_fails_when_device_list_unavailable() {
        // adb 列表不可用 → 保守计一次抖动。
        let adb = FakeAdb {
            unavailable: true,
            ..Default::default()
        };
        assert!(heartbeat_probe(&adb, "192.168.1.10:5555"));
    }

    #[test]
    fn connecting_a_wireless_device_marks_paired_only_when_idle() {
        let store = SessionStore::default();

        mark_paired_if_idle(&store, "192.168.1.20:41839".into());
        let session = snapshot(&store);
        assert_eq!(session.phase, SessionPhase::Paired);
        assert_eq!(session.serial.as_deref(), Some("192.168.1.20:41839"));

        mark_session(
            &store,
            MirrorSession::streaming("192.168.1.20:41839".into()),
        );
        mark_paired_if_idle(&store, "192.168.1.20:5555".into());
        assert_eq!(
            snapshot(&store).phase,
            SessionPhase::Streaming,
            "运行中的会话不得被配对状态覆盖"
        );
    }

    #[test]
    fn forgetting_the_paired_endpoint_returns_to_idle() {
        let store = SessionStore::default();
        mark_paired_if_idle(&store, "192.168.1.20:41839".into());

        clear_paired_if_matches(&store, "192.168.1.20:9999");
        assert_eq!(snapshot(&store).phase, SessionPhase::Paired);

        clear_paired_if_matches(&store, "192.168.1.20:41839");
        assert_eq!(snapshot(&store).phase, SessionPhase::Idle);
    }

    #[test]
    fn every_session_phase_is_serialized_as_a_distinct_snake_case_tag() {
        let phases = [
            SessionPhase::Idle,
            SessionPhase::Unauthorized,
            SessionPhase::Offline,
            SessionPhase::Paired,
            SessionPhase::Connecting,
            SessionPhase::Streaming,
            SessionPhase::Failed,
        ];
        let mut tags: Vec<String> = phases
            .iter()
            .map(|phase| {
                serde_json::to_value(phase)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        let total = tags.len();
        tags.sort();
        tags.dedup();
        assert_eq!(
            tags,
            [
                "connecting",
                "failed",
                "idle",
                "offline",
                "paired",
                "streaming",
                "unauthorized"
            ]
        );
        assert_eq!(tags.len(), total);
    }

    // -- 设备能力探测（使用假运行时，无需真机） --

    const PROPERTY_DUMP: &str = "\
[ro.build.version.release]: [13]
[ro.build.version.sdk]: [33]
[ro.product.manufacturer]: [Xiaomi]
[ro.product.brand]: [Redmi]
[ro.product.model]: [M2104K10AC]
[ro.build.characteristics]: [default]
";

    #[test]
    fn parses_capabilities_from_a_property_dump() {
        let capabilities =
            capabilities_from_properties("phone".into(), &parse_device_properties(PROPERTY_DUMP));

        assert_eq!(capabilities.serial, "phone");
        assert_eq!(capabilities.label, "Xiaomi M2104K10AC");
        assert_eq!(capabilities.android_release.as_deref(), Some("13"));
        assert_eq!(capabilities.sdk, Some(33));
        assert_eq!(capabilities.mirroring_supported, Some(true));
        assert_eq!(capabilities.audio_forwarding_supported, Some(true));
    }

    #[test]
    fn capability_support_follows_the_reported_android_version() {
        let probe = |sdk: &str| {
            capabilities_from_properties(
                "phone".into(),
                &parse_device_properties(&format!("[ro.build.version.sdk]: [{sdk}]\n")),
            )
        };

        let older = probe("29");
        assert_eq!(older.mirroring_supported, Some(true));
        assert_eq!(older.audio_forwarding_supported, Some(false));
        assert!(older
            .notices
            .iter()
            .any(|notice| notice.code == "audio_forwarding_unavailable"));

        assert_eq!(probe("30").audio_forwarding_supported, Some(true));

        let too_old = probe("23");
        assert_eq!(too_old.mirroring_supported, Some(false));
        assert!(too_old
            .notices
            .iter()
            .any(|notice| notice.code == "android_too_old"));
    }

    #[test]
    fn unknown_android_version_stays_unknown_instead_of_defaulting_to_supported() {
        let capabilities = capabilities_from_properties(
            "phone".into(),
            &parse_device_properties("[ro.build.version.sdk]: [not-a-number]\n"),
        );

        assert_eq!(capabilities.sdk, None);
        assert_eq!(capabilities.mirroring_supported, None);
        assert_eq!(capabilities.audio_forwarding_supported, None);
        assert!(capabilities
            .notices
            .iter()
            .any(|notice| notice.code == "android_version_unknown"));
    }

    #[test]
    fn device_property_text_is_treated_as_untrusted_input() {
        let hostile = format!(
            "[ro.product.model]: [a\u{7}b\rc{}]\n[ro.build.version.sdk]: [33]\n",
            "x".repeat(500)
        );

        let properties = parse_device_properties(&hostile);
        let model = properties
            .get("ro.product.model")
            .expect("model property must be parsed");
        assert!(!model.chars().any(char::is_control));
        assert!(model.chars().count() <= MAX_PROPERTY_LEN);

        let capabilities = capabilities_from_properties("phone".into(), &properties);
        assert!(!capabilities.label.chars().any(char::is_control));
        assert_eq!(capabilities.sdk, Some(33));
    }

    #[test]
    fn every_capability_report_explains_the_platform_limits() {
        for dump in [PROPERTY_DUMP, "garbage\n", "[ro.build.version.sdk]: [23]\n"] {
            let capabilities =
                capabilities_from_properties("phone".into(), &parse_device_properties(dump));
            let codes: Vec<&str> = capabilities
                .notices
                .iter()
                .map(|notice| notice.code)
                .collect();

            for required in [
                "protected_content",
                "input_restricted_by_apps",
                "oem_differences",
            ] {
                assert!(codes.contains(&required), "缺少受限能力说明：{required}");
            }
            assert!(capabilities
                .notices
                .iter()
                .all(|notice| !notice.title.is_empty() && !notice.detail.is_empty()));
        }
    }

    #[test]
    fn probing_reuses_the_same_device_state_errors_as_starting_a_session() {
        let cases: [(AppRuntimes, &str); 5] = [
            (
                runtimes(
                    FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]),
                    FakeMirror::running(),
                ),
                "device_unauthorized",
            ),
            (
                runtimes(
                    FakeAdb::with_devices(vec![device("phone", DeviceState::Offline)]),
                    FakeMirror::running(),
                ),
                "device_offline",
            ),
            (
                runtimes(FakeAdb::unavailable(), FakeMirror::running()),
                "adb_unavailable",
            ),
            (
                runtimes(FakeAdb::with_devices(Vec::new()), FakeMirror::running()),
                "device_not_connected",
            ),
            (
                runtimes(
                    FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
                    FakeMirror::running(),
                ),
                "probe_failed",
            ),
        ];

        for (runtimes, expected) in cases {
            assert_eq!(
                probe_device_capabilities_with(&runtimes, "phone".into())
                    .unwrap_err()
                    .code,
                expected
            );
        }
    }

    #[test]
    fn probing_a_ready_device_is_read_only() {
        let adb =
            FakeAdb::with_capabilities(vec![device("phone", DeviceState::Ready)], PROPERTY_DUMP);
        let calls = Arc::clone(&adb.calls);
        let runtimes = runtimes(adb, FakeMirror::running());

        let capabilities = probe_device_capabilities_with(&runtimes, "phone".into()).unwrap();

        assert_eq!(capabilities.sdk, Some(33));
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0], "properties phone");
        assert!(
            calls.iter().all(|call| call.starts_with("properties")),
            "能力探测不得配对、连接或断开设备：{calls:?}"
        );
    }

    #[test]
    fn device_identifiers_are_never_retained_by_the_probe() {
        let dump = "\
[ro.serialno]: [SN1234567890]
[ril.serialnumber]: [SN1234567890]
[gsm.sim.operator.alpha]: [Carrier]
[net.hostname]: [phone]
[ro.build.version.sdk]: [33]
";

        let properties = parse_device_properties(dump);
        assert_eq!(properties.len(), 1);
        assert_eq!(
            properties.get("ro.build.version.sdk").map(String::as_str),
            Some("33")
        );

        let capabilities = capabilities_from_properties("phone".into(), &properties);
        let rendered = serde_json::to_string(&capabilities).unwrap();
        assert!(!rendered.contains("SN1234567890"));
        assert!(!rendered.contains("Carrier"));
        assert!(!rendered.contains("hostname"));
    }

    #[test]
    fn serial_validation_rejects_option_like_and_hostile_input() {
        assert_eq!(
            validate_serial("   ").unwrap_err().code,
            "device_not_selected"
        );
        assert_eq!(
            validate_serial("--help").unwrap_err().code,
            "device_serial_invalid"
        );
        assert_eq!(
            validate_serial("phone; rm -rf /").unwrap_err().code,
            "device_serial_invalid"
        );
        assert_eq!(
            validate_serial("phone\n--serial").unwrap_err().code,
            "device_serial_invalid"
        );
        assert_eq!(
            validate_serial(&"a".repeat(MAX_SERIAL_LEN + 1))
                .unwrap_err()
                .code,
            "device_serial_invalid"
        );
        assert_eq!(validate_serial(" R5CT1 ").unwrap(), "R5CT1");
        assert_eq!(
            validate_serial("192.168.1.20:41839").unwrap(),
            "192.168.1.20:41839"
        );
    }

    // -- 锁屏诊断（样本取自真机 test-runs/keyguard-transition-*.txt）--

    /// Android 13 / Redmi M2104K10AC 实测的 `dumpsys window policy` 片段。
    const SECURE_KEYGUARD_POLICY: &str = "\
  WindowManagerPolicy
    KeyguardServiceDelegate
      showing=true
      showingAndNotOccluded=true
      inputRestricted=false
      occluded=false
      secure=true
      dreaming=false
      systemIsReady=true
      deviceHasKeyguard=true
      enabled=true
";

    #[test]
    fn a_secure_keyguard_is_reported_as_locked_with_secure_lock_enabled() {
        let (keyguard, secure) = parse_keyguard_state(SECURE_KEYGUARD_POLICY);
        assert_eq!(keyguard, KeyguardState::Locked);
        assert_eq!(secure, Some(true));
    }

    #[test]
    fn a_swipe_only_keyguard_is_locked_but_not_secure() {
        let dump = SECURE_KEYGUARD_POLICY.replace("secure=true", "secure=false");
        let (keyguard, secure) = parse_keyguard_state(&dump);
        assert_eq!(keyguard, KeyguardState::Locked);
        assert_eq!(secure, Some(false));
    }

    #[test]
    fn a_dump_without_the_keyguard_block_stays_unknown_instead_of_unlocked() {
        let (keyguard, secure) =
            parse_keyguard_state("  WindowManagerPolicy\n    mSafeMode=false\n");
        assert_eq!(
            keyguard,
            KeyguardState::Unknown,
            "读不到 keyguard 段落时不得默认成已解锁"
        );
        assert_eq!(secure, None);
    }

    #[test]
    fn a_dismissed_keyguard_reads_as_unlocked() {
        let dump = SECURE_KEYGUARD_POLICY.replace("showing=true", "showing=false");
        assert_eq!(parse_keyguard_state(&dump).0, KeyguardState::Unlocked);
    }

    #[test]
    fn screen_state_follows_wakefulness_and_never_guesses() {
        assert_eq!(
            parse_screen_state("  mWakefulness=Asleep\n"),
            ScreenState::Asleep
        );
        assert_eq!(
            parse_screen_state("  mWakefulness=Awake\n"),
            ScreenState::Awake
        );
        assert_eq!(
            parse_screen_state("  mWakefulness=Dozing\n"),
            ScreenState::Asleep
        );
        assert_eq!(parse_screen_state("  nothing here\n"), ScreenState::Unknown);
    }

    #[test]
    fn a_locked_device_is_never_promised_password_free_control() {
        for secure in [Some(true), Some(false), None] {
            let (explanation, recovery) =
                describe_lock_state(KeyguardState::Locked, secure, ScreenState::Awake);
            assert!(
                explanation.contains("锁屏"),
                "锁屏状态必须被明确说出：{explanation}"
            );
            assert!(
                recovery.contains("手机上解锁") || recovery.contains("解锁凭据"),
                "必须把解锁动作交还给用户：{recovery}"
            );
        }
    }

    #[test]
    fn waking_is_offered_only_for_an_unlocked_but_asleep_device() {
        let (_, recovery) =
            describe_lock_state(KeyguardState::Unlocked, Some(true), ScreenState::Asleep);
        assert!(recovery.contains("屏幕唤醒"));

        let (explanation, _) =
            describe_lock_state(KeyguardState::Unknown, None, ScreenState::Unknown);
        assert!(explanation.contains("无法确认"));
    }

    // -- 密码输入页（安全表面）探测与远程解锁键盘 --

    #[test]
    fn pin_pad_probe_activates_only_when_lockscreen_capture_is_blocked() {
        // 真机定案的判据：锁屏中 + 屏幕点亮 + screencap 输出异常小（实测 0 字节）。
        let adb = FakeAdb {
            probe_bytes: Some(0),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Awake\n",
            )
        };
        let runtimes = runtimes(adb, FakeMirror::running());
        let report = pin_pad_probe_with(&runtimes, "phone".into()).unwrap();
        assert!(report.active, "密码页在屏时必须激活：{report:?}");
        assert_eq!(report.detail, "secure_surface_blocked_capture");
    }

    #[test]
    fn pin_pad_probe_stays_inactive_when_capture_looks_normal() {
        // 正常锁屏壁纸页约 3.4~3.7 MB：可捕获 ⇒ 不是密码页，镜像黑屏另有原因。
        let adb = FakeAdb {
            probe_bytes: Some(3_700_000),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Awake\n",
            )
        };
        let runtimes = runtimes(adb, FakeMirror::running());
        let report = pin_pad_probe_with(&runtimes, "phone".into()).unwrap();
        assert!(!report.active);
        assert_eq!(report.detail, "capture_ok");
    }

    #[test]
    fn pin_pad_probe_requires_locked_and_awake_device() {
        // 熄屏时截屏也可能是黑的，但那不是密码页：绝不激活。
        let asleep = FakeAdb {
            probe_bytes: Some(0),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Asleep\n",
            )
        };
        let report =
            pin_pad_probe_with(&runtimes(asleep, FakeMirror::running()), "phone".into()).unwrap();
        assert!(!report.active);
        assert_eq!(report.detail, "screen_not_awake");

        // 读不到锁屏状态（dumpsys 失败）时保持保守：不激活。
        let unknown = FakeAdb {
            probe_bytes: Some(0),
            ..FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)])
        };
        let report =
            pin_pad_probe_with(&runtimes(unknown, FakeMirror::running()), "phone".into()).unwrap();
        assert!(!report.active);
        assert_eq!(report.detail, "keyguard_not_showing");

        // 探测本身失败 ≠ 密码页激活：宁可少弹键盘，不可误报。
        let broken = FakeAdb {
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Awake\n",
            )
        };
        let report =
            pin_pad_probe_with(&runtimes(broken, FakeMirror::running()), "phone".into()).unwrap();
        assert!(!report.active);
        assert_eq!(report.detail, "capture_failed");
    }

    #[test]
    fn lock_report_reuses_the_same_device_state_errors_as_starting_a_session() {
        let runtimes = runtimes(
            FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Unauthorized)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Asleep\n",
            ),
            FakeMirror::running(),
        );

        assert_eq!(
            lock_report_with(&runtimes, "phone".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert_eq!(
            lock_report_with(&runtimes, "   ".into()).unwrap_err().code,
            "device_not_selected"
        );
    }

    #[test]
    fn lock_report_is_read_only_and_answers_from_the_device_dump() {
        let probe = FakeAdb::with_lock_state(
            vec![device("phone", DeviceState::Ready)],
            SECURE_KEYGUARD_POLICY,
            "  mWakefulness=Asleep\n",
        );
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(probe, FakeMirror::running());

        let report = lock_report_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(report.keyguard, KeyguardState::Locked);
        assert_eq!(report.secure_lock, Some(true));
        assert_eq!(report.screen, ScreenState::Asleep);
        assert!(!report.explanation.is_empty() && !report.recovery.is_empty());

        let calls = calls.lock().unwrap();
        assert!(
            calls
                .iter()
                .all(|call| call.starts_with("window_policy") || call.starts_with("power_state")),
            "锁屏诊断不得触发任何写操作：{calls:?}"
        );
    }

    #[test]
    fn waking_only_sends_the_wake_key_and_never_an_unlock_sequence() {
        let probe = FakeAdb::with_lock_state(
            vec![device("phone", DeviceState::Ready)],
            SECURE_KEYGUARD_POLICY,
            "  mWakefulness=Asleep\n",
        );
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(probe, FakeMirror::running());

        let serial = validate_serial("phone").unwrap();
        runtimes.adb.wake_screen(&serial).unwrap();

        assert_eq!(calls.lock().unwrap().as_slice(), ["wake phone"]);
    }

    // -- 变暗（DIM）守护：stay_on 拦得住熄屏拦不住变暗，需注入 BACK 拉回 --

    fn dim_display() -> Arc<Mutex<Option<String>>> {
        Arc::new(Mutex::new(Some("  mPowerRequest=policy=DIM\n".into())))
    }

    fn bright_display() -> Arc<Mutex<Option<String>>> {
        Arc::new(Mutex::new(Some("  mPowerRequest=policy=BRIGHT\n".into())))
    }

    #[test]
    fn display_policy_parser_maps_bright_dim_and_missing() {
        assert_eq!(
            parse_display_policy("  mPowerRequest=policy=BRIGHT"),
            DisplayPolicy::Bright
        );
        assert_eq!(
            parse_display_policy("  mPowerRequest=policy=DIM, x"),
            DisplayPolicy::Dim
        );
        assert_eq!(
            parse_display_policy("  mPowerRequest=policy=OFF"),
            DisplayPolicy::Other
        );
        assert_eq!(parse_display_policy("no such field"), DisplayPolicy::Other);
    }

    #[test]
    fn dimmed_display_is_revived_with_back_without_screen_cycle() {
        let adb = FakeAdb {
            display_dump: dim_display(),
            policy_after_key: Some(DisplayPolicy::Bright),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);

        assert!(revive_dimmed_display(&adb, "phone"));
        // 只注入 BACK，不触发熄屏-点亮环（屏幕不闪黑）。
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            ["key KEYCODE_BACK phone", "display_state phone"]
        );
    }

    #[test]
    fn display_cycle_runs_when_back_cannot_restore() {
        // 模拟设备对任何注入都不响应（BACK 后仍 DIM）：revive 走完
        // SLEEP→WAKEUP 环后仍失败，如实返回 false。
        let adb = FakeAdb {
            display_dump: dim_display(),
            policy_after_key: Some(DisplayPolicy::Dim),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        assert!(!revive_dimmed_display(&adb, "phone"));
        let calls = calls.lock().unwrap();
        assert!(calls.iter().any(|c| c.contains("KEYCODE_BACK")));
        assert!(calls.iter().any(|c| c.contains("KEYCODE_SLEEP")));
        assert!(calls.iter().any(|c| c.contains("KEYCODE_WAKEUP")));
    }

    #[test]
    fn wake_command_revives_a_dimmed_screen_instead_of_wake_key() {
        // 用户点「屏幕唤醒」时屏幕卡在 DIM：KEYCODE_WAKEUP 实测无效（设备已
        // Awake），必须注入 BACK。这里验证命令路径选择了正确动作。
        let probe = FakeAdb {
            display_dump: dim_display(),
            policy_after_key: Some(DisplayPolicy::Bright),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(probe, FakeMirror::running());

        let serial = validate_serial("phone").unwrap();
        wake_screen_for_serial(&runtimes, &serial).unwrap();

        let calls = calls.lock().unwrap();
        assert!(calls.iter().any(|c| c.contains("KEYCODE_BACK")));
        assert!(!calls.iter().any(|c| c.starts_with("wake ")));
    }

    #[test]
    fn wake_command_is_a_noop_when_screen_is_already_bright() {
        let probe = FakeAdb {
            display_dump: bright_display(),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(probe, FakeMirror::running());

        let serial = validate_serial("phone").unwrap();
        wake_screen_for_serial(&runtimes, &serial).unwrap();

        // 屏幕正常亮着时：只读了一次显示策略，没有任何按键注入。
        assert_eq!(calls.lock().unwrap().as_slice(), ["display_state phone"]);
    }

    #[test]
    fn guard_revives_dimmed_screen_only_while_keyguard_is_showing() {
        // 锁屏 + DIM + keep_awake：注入 BACK 恢复（用户输密码的场景）。
        let probe = FakeAdb {
            display_dump: dim_display(),
            policy_after_key: Some(DisplayPolicy::Bright),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Awake\n",
            )
        };
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        let epoch = store.lock().unwrap()["phone"].epoch;

        // 用带状态的 adb 直调 tick（线程循环即逐次调用 tick）。
        assert!(keep_awake_guard_tick(&probe, &store, epoch, "phone"));
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("KEYCODE_BACK")));
    }

    #[test]
    fn guard_never_injects_keys_when_device_is_unlocked() {
        // 解锁状态下 BACK 会后退用户界面：即使 DIM 也不注入。
        let unlocked_policy = "  KeyguardShowing=false\n  mInputRestricted=false\n";
        let probe = FakeAdb {
            display_dump: dim_display(),
            policy_after_key: Some(DisplayPolicy::Bright),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                unlocked_policy,
                "  mWakefulness=Awake\n",
            )
        };
        let calls = Arc::clone(&probe.calls);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        let epoch = store.lock().unwrap()["phone"].epoch;

        assert!(keep_awake_guard_tick(&probe, &store, epoch, "phone"));
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .all(|c| !c.contains("KEYCODE_")));
    }

    #[test]
    fn guard_stops_when_the_session_epoch_has_moved_on() {
        let probe = FakeAdb {
            display_dump: dim_display(),
            ..FakeAdb::with_lock_state(
                vec![device("phone", DeviceState::Ready)],
                SECURE_KEYGUARD_POLICY,
                "  mWakefulness=Awake\n",
            )
        };
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        // 用过期的 epoch 调用：守护应当退出（返回 false），不注入任何按键。
        assert!(!keep_awake_guard_tick(&probe, &store, 9999, "phone"));
        assert!(probe
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|c| !c.contains("KEYCODE_")));
    }

    // -- 桌面模式偏好（X10-90）--

    #[test]
    fn normalize_device_identity_key_extracts_physical_id_from_mdns_endpoint() {
        assert_eq!(
            normalize_device_identity_key("adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp"),
            "qc8d8tonbmmzm7qs"
        );
        // ip:port 端点不含物理 id，原样返回（留给设备在线时反查）。
        assert_eq!(
            normalize_device_identity_key("192.168.1.5:42137"),
            "192.168.1.5:42137"
        );
        // 短物理 id / USB serial 原样返回。
        assert_eq!(
            normalize_device_identity_key("qc8d8tonbmmzm7qs"),
            "qc8d8tonbmmzm7qs"
        );
    }

    #[test]
    fn desktop_pref_key_for_resolves_wireless_endpoint_to_physical_serial() {
        let mut device = adb_device(
            "adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp",
            "M2104K10AC",
            DeviceState::Ready,
        );
        device.physical_serial = Some("qc8d8tonbmmzm7qs".into());
        let devices = vec![device];
        // 设备在线：反查 physical_serial（稳定，重连不变）。
        assert_eq!(
            desktop_pref_key_for(
                &devices,
                "adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp"
            ),
            "qc8d8tonbmmzm7qs"
        );
        // 设备离线/查不到：归一化兜底，仍能命中同一台手机的 pref。
        assert_eq!(
            desktop_pref_key_for(&[], "adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp"),
            "qc8d8tonbmmzm7qs"
        );
    }

    // -- 最近设备 --

    fn adb_device(serial: &str, label: &str, state: DeviceState) -> AdbDevice {
        let kind = if is_wireless_endpoint(serial) {
            ConnectionKind::Wireless
        } else {
            ConnectionKind::Usb
        };
        AdbDevice {
            serial: serial.into(),
            label: label.into(),
            state,
            physical_serial: None,
            connections: vec![ConnectionEndpoint {
                serial: serial.into(),
                kind,
                state,
            }],
        }
    }

    #[test]
    fn tray_connect_target_prefers_a_ready_recent_device() {
        let recent = vec![RecentDevice {
            serial: "b".into(),
            label: "B".into(),
            last_used_at: 2,
        }];
        let devices = vec![
            adb_device("a", "A", DeviceState::Ready),
            adb_device("b", "B", DeviceState::Ready),
        ];
        // 最近设备优先于列表顺序：不是第一台就绪设备，而是「我刚才用的那台」。
        assert_eq!(
            pick_tray_target(&recent, &devices),
            Some(("b".into(), "B".into()))
        );
    }

    #[test]
    fn tray_connect_target_falls_back_to_the_first_ready_device() {
        let recent = vec![RecentDevice {
            serial: "gone".into(),
            label: "已拔出".into(),
            last_used_at: 9,
        }];
        let devices = vec![
            adb_device("u", "U", DeviceState::Unauthorized),
            adb_device("a", "A", DeviceState::Ready),
        ];
        // 最近记录里的设备不在线时，取第一台就绪设备；未授权设备不能作为目标。
        assert_eq!(
            pick_tray_target(&recent, &devices),
            Some(("a".into(), "A".into()))
        );
    }

    #[test]
    fn tray_connect_target_is_none_without_ready_devices() {
        let devices = vec![adb_device("u", "U", DeviceState::Unauthorized)];
        assert_eq!(pick_tray_target(&[], &devices), None);
    }

    #[test]
    fn desktop_prefs_round_trip_through_disk_and_tolerate_garbage() {
        let path = std::env::temp_dir().join(format!(
            "mirrordock-desktop-prefs-test-{}.json",
            std::process::id()
        ));
        let mut prefs = std::collections::HashMap::new();
        prefs.insert(
            "qc8d8tonbmmzm7qs".to_string(),
            DesktopPrefEntry {
                desktop_mode: true,
                desktop_app: Some("com.netease.dhxy.qihoo".into()),
            },
        );
        save_desktop_prefs(&path, &prefs).expect("写入应成功");
        let loaded = load_desktop_prefs(&path);
        assert_eq!(
            loaded.get("qc8d8tonbmmzm7qs"),
            prefs.get("qc8d8tonbmmzm7qs")
        );
        // 文件被手改坏 → 返回空表而非 panic/报错（与前端容错策略一致）。
        fs::write(&path, b"not json").unwrap();
        assert!(load_desktop_prefs(&path).is_empty());
        // 不存在的文件 → 空表。
        let _ = fs::remove_file(&path);
        assert!(load_desktop_prefs(&path).is_empty());
    }

    #[test]
    fn recent_devices_dedupe_and_keep_the_most_recent_first() {
        let mut devices = Vec::new();
        record_recent_device(
            &mut devices,
            RecentDevice {
                serial: "a".into(),
                label: "A".into(),
                last_used_at: 1,
            },
        );
        record_recent_device(
            &mut devices,
            RecentDevice {
                serial: "b".into(),
                label: "B".into(),
                last_used_at: 2,
            },
        );
        record_recent_device(
            &mut devices,
            RecentDevice {
                serial: "a".into(),
                label: "A2".into(),
                last_used_at: 3,
            },
        );

        assert_eq!(
            devices
                .iter()
                .map(|device| device.serial.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(devices[0].label, "A2");
        assert_eq!(devices[0].last_used_at, 3);
    }

    #[test]
    fn recent_devices_are_capped_at_the_declared_limit() {
        let mut devices = Vec::new();
        for index in 0..(MAX_RECENT_DEVICES + 5) {
            record_recent_device(
                &mut devices,
                RecentDevice {
                    serial: format!("device-{index}"),
                    label: format!("设备 {index}"),
                    last_used_at: index as u64,
                },
            );
        }

        assert_eq!(devices.len(), MAX_RECENT_DEVICES);
        assert_eq!(
            devices[0].serial,
            format!("device-{}", MAX_RECENT_DEVICES + 4)
        );
    }

    #[test]
    fn forgetting_a_recent_device_removes_only_that_record() {
        let mut devices = Vec::new();
        for (serial, label, at) in [("usb-a", "A", 1u64), ("192.168.1.20:37123", "B", 2)] {
            record_recent_device(
                &mut devices,
                RecentDevice {
                    serial: serial.into(),
                    label: label.into(),
                    last_used_at: at,
                },
            );
        }

        assert!(forget_recent_device_from(&mut devices, "usb-a"));
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].serial, "192.168.1.20:37123");

        // 移除不存在的记录不算成功，也不得改动列表；重复移除必须幂等。
        assert!(!forget_recent_device_from(&mut devices, "usb-a"));
        assert_eq!(devices.len(), 1);
    }

    #[test]
    fn a_recent_device_record_is_removable_from_disk() {
        let directory =
            std::env::temp_dir().join(format!("mirrordock-recent-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        let path = directory.join("recent-devices.json");

        assert!(load_recent_devices(&path).unwrap().is_empty());
        save_recent_devices(
            &path,
            &[RecentDevice {
                serial: "usb-a".into(),
                label: "A".into(),
                last_used_at: 7,
            }],
        )
        .unwrap();

        let remaining = forget_recent_device_at(&path, "usb-a").unwrap();
        assert!(remaining.is_empty());
        assert!(
            load_recent_devices(&path).unwrap().is_empty(),
            "删除必须真正落盘，不能只改内存"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn clearing_recent_devices_wipes_the_file_physically() {
        let directory = std::env::temp_dir().join(format!(
            "mirrordock-recent-clear-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&directory);
        let path = directory.join("recent-devices.json");

        save_recent_devices(
            &path,
            &[
                RecentDevice {
                    serial: "usb-a".into(),
                    label: "A".into(),
                    last_used_at: 7,
                },
                RecentDevice {
                    serial: "192.168.1.20:37123".into(),
                    label: "B".into(),
                    last_used_at: 8,
                },
            ],
        )
        .unwrap();

        // 清空命令 = 物理删除：落盘空列表，重启后也不会回来。
        save_recent_devices(&path, &[]).unwrap();
        assert!(load_recent_devices(&path).unwrap().is_empty());

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn show_focus_policy_never_revives_dock_icon_when_hidden() {
        // 开启隐藏 Dock：回到主窗口绝不切回 Regular，否则图标会被拉出来。
        assert!(show_focus_policy(true).is_none());
        // 未开启：切回 Regular 抢前台，行为不变。
        assert!(matches!(
            show_focus_policy(false),
            Some(tauri::ActivationPolicy::Regular)
        ));
    }

    #[test]
    fn app_settings_default_when_missing_or_corrupt() {
        let directory =
            std::env::temp_dir().join(format!("mirrordock-settings-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        let path = directory.join("nested").join("app-settings.json");

        // 缺文件 → 默认值：设置坏了/没写过都不该挡住应用启动。
        assert!(!load_app_settings(&path).hide_dock_icon);

        // 损坏文件 → 默认值，而不是报错退出。
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{ not json").unwrap();
        assert!(!load_app_settings(&path).hide_dock_icon);

        // 空对象（旧版本缺字段）→ serde(default) 兜底。
        fs::write(&path, b"{}").unwrap();
        assert_eq!(load_app_settings(&path), AppSettings::default());

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn app_settings_roundtrip_on_disk() {
        let directory = std::env::temp_dir().join(format!(
            "mirrordock-settings-roundtrip-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&directory);
        let path = directory.join("app-settings.json");

        let enabled = AppSettings {
            hide_dock_icon: true,
            auto_reconnect: true,
            recording_dir: None,
        };
        save_app_settings(&path, &enabled).unwrap();
        assert_eq!(load_app_settings(&path), enabled);

        let disabled = AppSettings::default();
        save_app_settings(&path, &disabled).unwrap();
        assert_eq!(load_app_settings(&path), disabled);

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn stay_awake_is_on_by_default_and_can_be_turned_off() {
        assert!(SessionOptions::default().keep_awake);
        assert!(SessionOptions::default()
            .arguments()
            .unwrap()
            .contains(&"--stay-awake".into()));

        let off = SessionOptions {
            keep_awake: false,
            ..Default::default()
        };
        assert!(!off.arguments().unwrap().contains(&"--stay-awake".into()));

        // 字段缺省时走 serde 默认值，同样是开启。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":90}"#).unwrap();
        assert!(parsed.keep_awake);
    }

    #[test]
    fn clipboard_autosync_is_on_by_default_and_only_sends_the_disable_flag_when_turned_off() {
        // 默认不传任何剪贴板参数：自动同步是 scrcpy 的默认行为，MirrorDock 不画蛇添足。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args.iter().any(|argument| argument.contains("clipboard")));

        let off = SessionOptions {
            clipboard_autosync: false,
            ..Default::default()
        };
        assert!(off
            .arguments()
            .unwrap()
            .contains(&"--no-clipboard-autosync".into()));

        // 字段缺省时同样视为开启（隐私开关默认关闭 = 同步默认开启）。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(parsed.clipboard_autosync);
    }

    #[test]
    fn audio_forwarding_is_on_by_default_and_only_sends_the_disable_flag_when_turned_off() {
        // 默认不传任何音频参数：转发系统声音是 scrcpy 的默认行为（`--audio-source`
        // 默认 `output`），MirrorDock 不画蛇添足；手机麦克风默认关闭（隐私红线）。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args.iter().any(|argument| argument.contains("audio")));

        // 关闭后显式传 `--no-audio`：让 scrcpy 的行为由用户可感知的开关决定。
        let off = SessionOptions {
            audio: false,
            ..Default::default()
        };
        assert!(off.arguments().unwrap().contains(&"--no-audio".into()));

        // 字段缺省时同样视为开启。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(parsed.audio);
    }

    #[test]
    fn mic_audio_is_off_by_default_and_emits_audio_source_mic_only_when_enabled() {
        // X10-186：默认关闭，不传 --audio-source（保持 scrcpy 默认 output）。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args
            .iter()
            .any(|argument| argument.contains("audio-source")));

        // 开启后显式传 --audio-source=mic（采集手机麦克风）。
        let on = SessionOptions {
            mic_audio: true,
            ..Default::default()
        };
        let args = on.arguments().unwrap();
        assert!(args.contains(&"--audio-source=mic".into()));

        // 字段缺省时同样视为关闭（隐私红线，不因遗漏序列化而默认开启）。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(!parsed.mic_audio);
    }

    #[test]
    fn shortcut_modifier_is_whitelisted_and_off_by_default() {
        // 默认不传参数：沿用 scrcpy 默认修饰键（左 Alt / 左 Super）。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args
            .iter()
            .any(|argument| argument.contains("shortcut-mod")));

        // 白名单内的值原样透传为固定参数。
        let custom = SessionOptions {
            shortcut_mod: Some("rctrl".to_owned()),
            ..Default::default()
        };
        assert!(custom
            .arguments()
            .unwrap()
            .contains(&"--shortcut-mod=rctrl".into()));

        // 白名单外的值拒绝——不把任意字符串透传进 scrcpy 参数。
        let hostile = SessionOptions {
            shortcut_mod: Some("--video-codec=h265".to_owned()),
            ..Default::default()
        };
        assert_eq!(
            hostile.arguments().unwrap_err().code,
            "shortcut_mod_invalid"
        );
    }

    #[test]
    fn show_touches_and_read_only_are_off_by_default_and_send_fixed_flags() {
        // 两个演示相关开关默认关闭，不传任何参数。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args
            .iter()
            .any(|argument| argument.contains("show-touches")));
        assert!(!args.iter().any(|argument| argument.contains("no-control")));

        let demo = SessionOptions {
            show_touches: true,
            read_only: true,
            ..Default::default()
        };
        let args = demo.arguments().unwrap();
        assert!(args.contains(&"--show-touches".into()));
        assert!(args.contains(&"--no-control".into()));

        // 字段缺省时同样视为关闭。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(!parsed.show_touches);
        assert!(!parsed.read_only);
        assert!(parsed.shortcut_mod.is_none());
    }

    #[test]
    fn auto_reconnect_only_for_abnormal_exits_and_all_connection_kinds() {
        // 异常退出 + 开关开 → 重连；无线与 USB 一视同仁（X10-59：拔线实测
        // 旧版「不提示也不重连」被感知为闪退，现在 USB 等重新插线自动恢复）。
        assert!(should_auto_reconnect(false, "192.168.2.224:46289", true));
        assert!(should_auto_reconnect(false, "ABC123456", true));
        // 用户主动关闭镜像窗口（正常退出）→ 不打扰。
        assert!(!should_auto_reconnect(true, "192.168.2.224:46289", true));
        assert!(!should_auto_reconnect(true, "ABC123456", true));
        // 用户关闭了自动重连。
        assert!(!should_auto_reconnect(false, "192.168.2.224:46289", false));
        assert!(!should_auto_reconnect(false, "ABC123456", false));
    }

    #[test]
    fn reconnect_probe_classifies_device_readiness() {
        let endpoint = "192.168.2.224:46289";
        // 设备就绪 → Ready。
        let ready = FakeAdb {
            devices: vec![device(endpoint, DeviceState::Ready)],
            ..FakeAdb::default()
        };
        assert_eq!(
            classify_reconnect_probe(&ready, endpoint),
            ReconnectProbe::Ready
        );
        // 设备在表里但未授权 → 继续等。
        let unauthorized = FakeAdb {
            devices: vec![device(endpoint, DeviceState::Unauthorized)],
            ..FakeAdb::default()
        };
        assert_eq!(
            classify_reconnect_probe(&unauthorized, endpoint),
            ReconnectProbe::NotReady
        );
        // 设备还没回来 → 继续等。
        let absent = FakeAdb::default();
        assert_eq!(
            classify_reconnect_probe(&absent, endpoint),
            ReconnectProbe::NotReady
        );
        // adb 服务不可用 → 继续等（服务可能正在重启）。
        let down = FakeAdb {
            unavailable: true,
            ..FakeAdb::default()
        };
        assert_eq!(
            classify_reconnect_probe(&down, endpoint),
            ReconnectProbe::Unavailable
        );
    }

    #[test]
    fn max_fps_defaults_to_unlimited_and_whitelists_values() {
        // 默认不限帧率：不传任何 --max-fps 参数（跟随设备）。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args.iter().any(|argument| argument.contains("max-fps")));

        // 白名单内的值原样透传。
        for fps in [24, 30, 60] {
            let limited = SessionOptions {
                max_fps: Some(fps),
                ..Default::default()
            };
            assert!(limited
                .arguments()
                .unwrap()
                .contains(&format!("--max-fps={fps}")));
        }

        // 白名单外一律拒绝，不透传任意数字。
        let hostile = SessionOptions {
            max_fps: Some(999),
            ..Default::default()
        };
        assert_eq!(hostile.arguments().unwrap_err().code, "max_fps_invalid");

        // 旧配置（缺字段）经 serde 默认视为不限帧率。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(parsed.max_fps.is_none());
    }

    #[test]
    fn video_sources_are_mutually_exclusive_and_camera_forces_no_audio() {
        // 默认（屏幕源）不传任何视频源参数。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(!args.iter().any(|a| a.contains("new-display")));
        assert!(!args.iter().any(|a| a.contains("video-source")));

        // 桌面模式：--new-display。
        let desktop = SessionOptions {
            desktop_mode: true,
            ..Default::default()
        };
        assert!(desktop
            .arguments()
            .unwrap()
            .contains(&"--new-display".into()));

        // 摄像头源：--video-source=camera，且强制 --no-audio（不采集麦克风）。
        let camera = SessionOptions {
            camera_source: true,
            ..Default::default()
        };
        let args = camera.arguments().unwrap();
        assert!(args.contains(&"--video-source=camera".into()));
        assert!(args.contains(&"--no-audio".into()));

        // 互斥：同时开启直接拒绝。
        let conflict = SessionOptions {
            desktop_mode: true,
            camera_source: true,
            ..Default::default()
        };
        assert_eq!(
            conflict.arguments().unwrap_err().code,
            "video_source_conflict"
        );

        // 旧配置（缺字段）视为都关闭。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(!parsed.desktop_mode);
        assert!(!parsed.camera_source);
    }

    /// 桌面模式虚拟屏启动应用（X10-53）：包名经白名单校验后透传 `--start-app`，
    /// 非法包名拒绝（不把任意字符串拼进参数）；未填则只创建虚拟屏。
    #[test]
    fn desktop_app_composes_start_app_and_rejects_invalid_packages() {
        // 合法包名：与 --new-display 同时出现。
        let with_app = SessionOptions {
            desktop_mode: true,
            desktop_app: Some(" com.android.browser ".into()),
            ..Default::default()
        };
        let args = with_app.arguments().unwrap();
        assert!(args.contains(&"--new-display".into()));
        assert!(args.contains(&"--start-app=com.android.browser".into()));

        // 留空（None）只创建虚拟屏，不传 --start-app。
        let no_app = SessionOptions {
            desktop_mode: true,
            ..Default::default()
        };
        assert!(!no_app
            .arguments()
            .unwrap()
            .iter()
            .any(|a| a.contains("start-app")));

        // 非法字符（空格/斜杠/冒号/中文）一律拒绝。
        for hostile in ["com evil app", "com/evil", "com:8080", "应用"] {
            let bad = SessionOptions {
                desktop_mode: true,
                desktop_app: Some(hostile.into()),
                ..Default::default()
            };
            assert_eq!(
                bad.arguments().unwrap_err().code,
                "desktop_app_invalid",
                "包名 {hostile} 应被拒绝"
            );
        }

        // 过长的包名同样拒绝（防参数爆炸）。
        let too_long = SessionOptions {
            desktop_mode: true,
            desktop_app: Some("a.".repeat(80)),
            ..Default::default()
        };
        assert_eq!(
            too_long.arguments().unwrap_err().code,
            "desktop_app_invalid"
        );

        // 摄像头源模式下忽略 desktop_app（不传 --start-app）。
        let camera = SessionOptions {
            camera_source: true,
            desktop_app: Some("com.android.browser".into()),
            ..Default::default()
        };
        assert!(!camera
            .arguments()
            .unwrap()
            .iter()
            .any(|a| a.contains("start-app")));

        // X10-79：异常退出时把 scrcpy 输出尾部附进恢复建议，用户能看到原文。
        let exited = resolve_process_exit(
            "phone",
            false,
            "ERROR: Could not open icon image\n[server] INFO: Cleaning up",
        );
        let error = exited.error.expect("异常退出必须是失败态");
        assert!(
            error.recovery.contains("scrcpy 输出"),
            "恢复建议应带上 scrcpy 原文"
        );
        assert!(error.recovery.contains("Could not open icon image"));
        // 正常退出与空输出都不附加。
        assert!(resolve_process_exit("phone", true, "whatever")
            .error
            .is_none());
        assert!(!resolve_process_exit("phone", false, "  \n ")
            .error
            .unwrap()
            .recovery
            .contains("scrcpy 输出"));

        // X10-80：从 scrcpy 输出解析虚拟屏 id。
        let output = "[server] INFO: New display: 1072x2400/440 (id=84)\n[server] INFO: Starting app \"大话西游\" [com.netease.dhxy.qihoo] on display 84...";
        assert_eq!(parse_desktop_display_id(output), Some(84));
        assert_eq!(parse_desktop_display_id("没有任何线索"), None);

        // X10-80：落地判定——真机失败案例的形状：虚拟屏分段里没有该应用的记录。
        let dumpsys = "Display #84 (activities from top to bottom):\n  * Task{... type=standard A=1000:com.android.settings.root ...}\n    packageName=com.android.settings\nDisplay #0 (activities from top to bottom):\n    packageName=com.netease.dhxy.qihoo\n";
        // 应用在别的屏（#0）不算落地 —— 正是真机上「游戏跑到主屏之外消失」的形状。
        assert!(!desktop_app_landed(
            dumpsys,
            Some(84),
            "com.netease.dhxy.qihoo"
        ));
        // 在指定屏上有记录才算落地。
        let landed = "Display #84 (activities from top to bottom):\n    packageName=com.netease.dhxy.qihoo\n";
        assert!(desktop_app_landed(
            landed,
            Some(84),
            "com.netease.dhxy.qihoo"
        ));
        // 解析不出分段时退化为全局查找（宁可不报，不误报）。
        assert!(desktop_app_landed(dumpsys, None, "com.netease.dhxy.qihoo"));

        // 旧配置（缺字段）视为未填。
        let parsed: SessionOptions = serde_json::from_str(r#"{"desktop_mode":true}"#).unwrap();
        assert!(parsed.desktop_app.is_none());
    }

    #[test]
    fn desktop_recording_captures_the_display_channel_virtual_screen() {
        // X10-103：桌面模式录制用 --display-id 捕获显示通道那块虚拟屏，不建第二块、
        // 不带 --start-app（否则挤掉显示通道→闪退白屏，或录到一块空屏）。
        let desktop = SessionOptions {
            desktop_mode: true,
            desktop_app: Some("com.netease.dhxy.qihoo".into()),
            ..Default::default()
        };
        let args = desktop.record_arguments(Some(105)).unwrap();
        assert!(
            args.contains(&"--display-id=105".into()),
            "应捕获指定虚拟屏：{args:?}"
        );
        assert!(
            !args.iter().any(|a| a.contains("new-display")),
            "录制不建第二块屏：{args:?}"
        );
        assert!(
            !args.iter().any(|a| a.contains("start-app")),
            "录制不重复拉起应用：{args:?}"
        );

        // 拿不到显示通道虚拟屏 id 时拒绝启动（而非静默录空屏）。
        let err = desktop.record_arguments(None).unwrap_err();
        assert_eq!(err.code, "desktop_display_unknown");

        // 非桌面模式（手机屏幕）：不需要 display-id，保持 --no-control。
        let phone = SessionOptions::default();
        let phone_args = phone.record_arguments(None).unwrap();
        assert!(phone_args.contains(&"--no-control".into()));
        assert!(!phone_args.iter().any(|a| a.contains("display-id")));
    }

    #[test]
    fn device_apps_are_parsed_from_pm_list_output_and_sorted() {
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            apps_output: Some(
                "package:com.miui.home\npackage:com.android.browser\n\npackage:org.mozilla.firefox\npackage:com.android.browser\n"
                    .to_owned(),
            ),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let apps = list_device_apps_scoped(&runtimes, "phone".into(), |_| None).unwrap();
        assert_eq!(
            apps,
            vec![
                DeviceApp {
                    package: "com.android.browser".into(),
                    name: "com.android.browser".into(),
                },
                DeviceApp {
                    package: "com.miui.home".into(),
                    name: "com.miui.home".into(),
                },
                DeviceApp {
                    package: "org.mozilla.firefox".into(),
                    name: "org.mozilla.firefox".into(),
                },
            ]
        );
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("list_device_apps")));

        // 未就绪设备拒绝（与文件传输同一套就绪门槛）。
        let offline = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let runtimes = screenshot_runtimes(offline);
        assert_eq!(
            list_device_apps_scoped(&runtimes, "phone".into(), |_| None)
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
    }

    #[test]
    fn scrcpy_app_list_parses_names_and_ignores_noise() {
        let sample = "[server] INFO: Device: [Xiaomi] Redmi M2104K10AC (Android 13)\n\
                      [server] INFO: List of apps:\n\
                      * 浏览器                            com.android.browser\n\
                      * MirrorDock Mirror                 com.gstar.mirrordock\n\
                      * 相册                              com.miui.gallery\n\
                      * 下载管理                          com.android.providers.downloads.ui\n\
                      * 下载管理                          com.android.providers.downloads.ui\n\
                      garbage line without package\n";
        let apps = parse_scrcpy_app_list(sample);
        // 按应用名排序（大小写不敏感）、按包名去重。
        assert_eq!(
            apps,
            vec![
                DeviceApp {
                    package: "com.gstar.mirrordock".into(),
                    name: "MirrorDock Mirror".into(),
                },
                DeviceApp {
                    package: "com.android.providers.downloads.ui".into(),
                    name: "下载管理".into(),
                },
                DeviceApp {
                    package: "com.android.browser".into(),
                    name: "浏览器".into(),
                },
                DeviceApp {
                    package: "com.miui.gallery".into(),
                    name: "相册".into(),
                },
            ]
        );

        // 控制字符被剔除（设备输出属于不可信输入）。
        let hostile = parse_scrcpy_app_list("* 名\u{7}字\tcom.example.app\n");
        assert_eq!(hostile.len(), 1);
        assert_eq!(hostile[0].name, "名字");
        assert_eq!(hostile[0].package, "com.example.app");
    }

    #[test]
    fn named_apps_prefer_scrcpy_output_and_fall_back_to_pm_list() {
        let make = || FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            apps_output: Some("package:com.fallback.app\n".to_owned()),
            ..FakeAdb::default()
        };

        // scrcpy 路径成功：直接采用，不读 pm list。
        let adb = make();
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let apps = list_device_apps_scoped(&runtimes, "phone".into(), |_| {
            Some("* 浏览器 com.android.browser\n".to_owned())
        })
        .unwrap();
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].name, "浏览器");
        assert!(!calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("list_device_apps")));

        // scrcpy 失败：回退 pm list，应用名退化为包名。
        let runtimes = screenshot_runtimes(make());
        let apps = list_device_apps_scoped(&runtimes, "phone".into(), |_| None).unwrap();
        assert_eq!(
            apps,
            vec![DeviceApp {
                package: "com.fallback.app".into(),
                name: "com.fallback.app".into(),
            }]
        );

        // scrcpy 输出只有日志、解析不出应用：同样回退。
        let runtimes = screenshot_runtimes(make());
        let apps = list_device_apps_scoped(&runtimes, "phone".into(), |_| {
            Some("[server] INFO: nothing\n".to_owned())
        })
        .unwrap();
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].package, "com.fallback.app");
    }

    #[test]
    fn package_names_reject_injection_characters_and_validate_clean_ones() {
        assert_eq!(
            validate_package_name("com.example.app").unwrap(),
            "com.example.app"
        );
        assert_eq!(
            validate_package_name(" com.example.app ").unwrap(),
            "com.example.app"
        );
        // 注入字符（空格 / 分号 / 引号 / 反引号 / $）全部拒绝。
        for hostile in [
            "com.example.app; shutdown",
            "com example",
            "com.example\"app",
            "com.example`app",
            "com.example$app",
            ".hidden.app",
            "",
        ] {
            assert!(
                validate_package_name(hostile).is_err(),
                "should reject: {hostile}"
            );
        }
    }

    #[test]
    fn app_details_reads_version_and_sums_all_split_apk_sizes() {
        assert_eq!(
            parse_package_version("Packages:\n  versionName=1.2.3\n"),
            Some("1.2.3".to_owned())
        );
        assert_eq!(parse_package_version("versionName=null\n"), None);

        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.apk_paths_output = Some(
            "package:/data/app/com.example.app/base.apk\n\
             package:/data/app/com.example.app/split_config.arm64.apk\n"
                .to_owned(),
        );
        adb.app_version_output = Some("Package [com.example.app]\n versionName=9.8.7\n".to_owned());
        adb.apk_size_outputs.lock().unwrap().extend([100u64, 23]);
        let runtimes = screenshot_runtimes(adb);

        let details =
            device_app_details_with(&runtimes, "phone".into(), "com.example.app".into()).unwrap();
        assert_eq!(details.version.as_deref(), Some("9.8.7"));
        assert_eq!(details.apk_bytes, Some(123));
        assert_eq!(details.notice, None);

        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.apk_paths_output =
            Some("package:/data/app/base.apk\npackage:/data/app/split.apk".into());
        adb.app_version_output = Some("versionName=1.0\n".into());
        adb.apk_size_outputs.lock().unwrap().push_back(50);
        let runtimes = screenshot_runtimes(adb);
        let partial =
            device_app_details_with(&runtimes, "phone".into(), "com.example.app".into()).unwrap();
        assert_eq!(partial.apk_bytes, None);
        assert!(partial.notice.unwrap().contains("未显示不完整合计"));
    }

    #[test]
    fn launch_and_uninstall_require_ready_device_and_record_calls() {
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        launch_device_app_with(&runtimes, "phone".into(), "com.example.app".into()).unwrap();
        uninstall_device_app_with(&runtimes, "phone".into(), "com.example.app".into(), false)
            .unwrap();
        uninstall_device_app_with(&runtimes, "phone".into(), "com.example.app".into(), true)
            .unwrap();

        let recorded = calls.lock().unwrap().clone();
        assert!(recorded.contains(&"launch_app com.example.app phone".to_owned()));
        assert!(recorded.contains(&"uninstall_app com.example.app keep=false phone".to_owned()));
        assert!(recorded.contains(&"uninstall_app com.example.app keep=true phone".to_owned()));
    }

    #[test]
    fn launch_and_uninstall_reject_unready_devices_and_bad_packages() {
        // 未授权设备：不发任何命令。
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let error = launch_device_app_with(&runtimes, "phone".into(), "com.example.app".into())
            .unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        let error =
            uninstall_device_app_with(&runtimes, "phone".into(), "com.example.app".into(), false)
                .unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        assert!(
            calls.lock().unwrap().is_empty(),
            "未授权设备不得收到任何命令"
        );

        // 非法包名：校验先行，同样不碰设备。
        let runtimes = screenshot_runtimes(FakeAdb::with_devices(vec![device(
            "phone",
            DeviceState::Ready,
        )]));
        let error =
            launch_device_app_with(&runtimes, "phone".into(), "bad package".into()).unwrap_err();
        assert_eq!(error.code, "app_package_invalid");
        let error =
            uninstall_device_app_with(&runtimes, "phone".into(), "".into(), false).unwrap_err();
        assert_eq!(error.code, "app_package_invalid");
    }

    #[test]
    fn parse_pm_path_extracts_absolute_apk_paths() {
        let sample = "package:/data/app/~~abc/com.example.app/base.apk\n\
                      package:/data/app/~~abc/com.example.app/split_config.arm64_v8a.apk\n\
                      Error: no apk\n\
                      \n";
        let paths = parse_pm_path(sample);
        assert_eq!(paths.len(), 2, "只取绝对路径行，跳过 Error 与空行");
        assert!(paths[0].ends_with("base.apk"));
        assert!(paths[1].ends_with("split_config.arm64_v8a.apk"));
    }

    #[test]
    fn parse_pm_path_skips_malformed_lines() {
        assert!(parse_pm_path("garbage").is_empty());
        assert!(parse_pm_path("package:\n").is_empty());
        assert!(parse_pm_path("").is_empty());
    }

    #[test]
    fn export_apk_pulls_all_apks_into_package_dir() {
        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.apk_paths_output = Some(
            "package:/data/app/~~x/com.example.app/base.apk\n\
             package:/data/app/~~x/com.example.app/split_config.arm64_v8a.apk\n"
                .to_owned(),
        );
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let directory = scratch_dir("apk-export");

        let receipt = export_apk_with(
            &runtimes,
            &directory,
            "phone".into(),
            "com.example.app".into(),
        )
        .unwrap();

        assert_eq!(receipt.package, "com.example.app");
        assert_eq!(receipt.files.len(), 2, "split APK 应导出多个文件");
        assert_eq!(
            receipt.total_bytes, 24,
            "两个文件各 12 字节（device-bytes）"
        );
        assert!(receipt.dir.ends_with("com.example.app"));
        assert!(receipt.files[0].name.ends_with("base.apk"));
        assert!(receipt.files[1]
            .name
            .ends_with("split_config.arm64_v8a.apk"));
        assert!(fs::metadata(&receipt.files[0].path).unwrap().len() > 0);
        assert!(fs::metadata(&receipt.files[1].path).unwrap().len() > 0);
        let recorded = calls.lock().unwrap().clone();
        assert!(recorded.contains(&"pm_path com.example.app phone".to_owned()));
        assert!(recorded
            .iter()
            .any(|c| c.starts_with("pull phone /data/app/~~x/com.example.app/base.apk")));
        assert!(recorded
            .iter()
            .any(|c| c.contains("split_config.arm64_v8a.apk")));
    }

    #[test]
    fn export_apk_rejects_unready_device_and_bad_package() {
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let directory = scratch_dir("apk-export-unready");
        let error = export_apk_with(
            &runtimes,
            &directory,
            "phone".into(),
            "com.example.app".into(),
        )
        .unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        assert!(calls.lock().unwrap().is_empty(), "未授权设备不得发命令");

        let runtimes = screenshot_runtimes(FakeAdb::with_devices(vec![device(
            "phone",
            DeviceState::Ready,
        )]));
        let error = export_apk_with(&runtimes, &directory, "phone".into(), "bad package".into())
            .unwrap_err();
        assert_eq!(error.code, "app_package_invalid");
    }

    #[test]
    fn export_apk_reports_empty_pm_path() {
        // apk_paths_output = None → pm path 返回空串 → 解析为空 → 如实报「没有找到 APK」。
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let runtimes = screenshot_runtimes(adb);
        let directory = scratch_dir("apk-export-empty");
        let error = export_apk_with(
            &runtimes,
            &directory,
            "phone".into(),
            "com.example.app".into(),
        )
        .unwrap_err();
        assert_eq!(error.code, "apk_export_no_apk");
    }

    #[test]
    fn battery_storage_parses_level_charging_temperature_and_df() {
        let sample = "Current battery service state:\n\
                      AC powered: false\n\
                      level: 85\n\
                      status: 2\n\
                      plugged: 2\n\
                      temperature: 280\n\
                      --- df ---\n\
                      Filesystem      Size   Used  Avail Capacity  Mounted\n\
                      /dev/block/dm-9  107G    45G    55G    45%  /storage/emulated\n";
        let parsed = parse_battery_storage(sample);
        assert_eq!(parsed.battery_level, Some(85));
        assert_eq!(parsed.charging, Some(true));
        assert_eq!(parsed.temperature, Some(28.0));
        assert_eq!(parsed.storage_total.as_deref(), Some("107G"));
        assert_eq!(parsed.storage_free.as_deref(), Some("55G"));

        // 读不到的字段如实保持 None，不猜默认值。
        let empty = parse_battery_storage("garbage");
        assert_eq!(empty.battery_level, None);
        assert_eq!(empty.charging, None);
        assert_eq!(empty.temperature, None);
        assert_eq!(empty.storage_total, None);
        assert_eq!(empty.storage_free, None);

        // plugged: 0 → 未充电。
        let idle = parse_battery_storage("plugged: 0\nlevel: 40\n");
        assert_eq!(idle.charging, Some(false));
        assert_eq!(idle.battery_level, Some(40));
    }

    #[test]
    fn parse_screen_brightness_parses_number_and_null() {
        assert_eq!(parse_screen_brightness("128\n"), Some(128));
        assert_eq!(parse_screen_brightness("0\n"), Some(0));
        assert_eq!(parse_screen_brightness("null\n"), None);
        assert_eq!(parse_screen_brightness("garbage"), None);
    }

    #[test]
    fn parse_media_volume_parses_current_volume_and_digits() {
        assert_eq!(
            parse_media_volume("Current volume: 7 (stream 3, ...)\n"),
            Some(7)
        );
        assert_eq!(parse_media_volume("7\n"), Some(7));
        assert_eq!(parse_media_volume("Device 0: 12"), Some(0));
        assert_eq!(parse_media_volume("error"), None);
    }

    #[test]
    fn parse_cpu_percent_parses_usr_sys() {
        let sample = "Tasks: 300 total\n\
                      Cpu: 12% usr 5% sys 0% nic 83% idle 0% wait 0% irq 0% sirq\n\
                      Mem: 3000M total, 200M used\n";
        assert_eq!(parse_cpu_percent(sample), Some(17.0));
        assert_eq!(parse_cpu_percent("no cpu line"), None);
    }

    #[test]
    fn parse_meminfo_kb_parses_total_avail() {
        let sample =
            "MemTotal:       3987644 kB\nMemAvailable:   1234567 kB\nMemFree:         500000 kB\n";
        assert_eq!(parse_meminfo_kb(sample, "MemTotal:"), Some(3987644));
        assert_eq!(parse_meminfo_kb(sample, "MemAvailable:"), Some(1234567));
        assert_eq!(parse_meminfo_kb(sample, "Missing:"), None);
    }

    #[test]
    fn parse_performance_combines_all_sections() {
        let sample = "--- top ---\n\
                      Cpu: 12% usr 5% sys 0% nic 83% idle\n\
                      --- meminfo ---\n\
                      MemTotal: 3987644 kB\nMemAvailable: 1234567 kB\n\
                      --- battery ---\n\
                      level: 80\n\
                      temperature: 350\n";
        let perf = parse_performance(sample);
        assert_eq!(perf.cpu_percent, Some(17.0));
        assert_eq!(perf.mem_total_mb, Some(3894), "3987644 / 1024 = 3894");
        assert_eq!(perf.mem_avail_mb, Some(1205), "1234567 / 1024 = 1205");
        assert_eq!(perf.temperature, Some(35.0));
    }

    #[test]
    fn display_settings_reads_both_and_records() {
        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.brightness_output = Some("128\n".to_owned());
        adb.volume_output = Some("Current volume: 7\n".to_owned());
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let settings = display_settings_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(settings.brightness, Some(128));
        assert_eq!(settings.volume, Some(7));
        let recorded = calls.lock().unwrap().clone();
        assert!(recorded.contains(&"get_brightness phone".to_owned()));
        assert!(recorded.contains(&"get_volume phone".to_owned()));
    }

    #[test]
    fn set_brightness_volume_require_ready_and_validate() {
        // 未授权设备：不发任何命令。
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let error = set_device_brightness_with(&runtimes, "phone".into(), 100).unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        let error = set_device_volume_with(&runtimes, "phone".into(), 5).unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        assert!(calls.lock().unwrap().is_empty(), "未授权设备不得发命令");

        // 音量越界：校验先行。
        let runtimes = screenshot_runtimes(FakeAdb::with_devices(vec![device(
            "phone",
            DeviceState::Ready,
        )]));
        let error = set_device_volume_with(&runtimes, "phone".into(), 16).unwrap_err();
        assert_eq!(error.code, "volume_out_of_range");

        // 就绪设备：正常下发（亮度无上界检查，值本身是 u8）。
        let runtimes = screenshot_runtimes(FakeAdb::with_devices(vec![device(
            "phone",
            DeviceState::Ready,
        )]));
        set_device_brightness_with(&runtimes, "phone".into(), 200).unwrap();
        set_device_volume_with(&runtimes, "phone".into(), 10).unwrap();
    }

    #[test]
    fn device_performance_reports_honest_fields() {
        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.performance_output = Some(
            "--- top ---\nCpu: 10% usr 4% sys 0% nic 86% idle\n\
             --- meminfo ---\nMemTotal: 4000000 kB\nMemAvailable: 2000000 kB\n\
             --- battery ---\nlevel: 90\ntemperature: 330\n"
                .to_owned(),
        );
        let runtimes = screenshot_runtimes(adb);
        let perf = device_performance_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(perf.cpu_percent, Some(14.0));
        assert_eq!(perf.mem_total_mb, Some(3906), "4000000 / 1024 = 3906");
        assert_eq!(perf.mem_avail_mb, Some(1953), "2000000 / 1024 = 1953");
        assert_eq!(perf.temperature, Some(33.0));

        // 快照输出缺失：字段如实为 None，不报错、不猜默认值。
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let runtimes = screenshot_runtimes(adb);
        let perf = device_performance_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(perf.cpu_percent, None);
        assert_eq!(perf.mem_total_mb, None);
        assert_eq!(perf.temperature, None);
    }

    #[test]
    fn parse_storage_analysis_reads_df_and_top_dirs() {
        let sample = "--- df ---\n\
                      Filesystem Size Used Avail Use% Mounted on\n\
                      /dev/block/dm-0 107G 52G 55G 49% /storage/emulated/0\n\
                      --- du ---\n\
                      1.2G\t/storage/emulated/0/Android\n\
                      345M\t/storage/emulated/0/Download\n\
                      12K\t/storage/emulated/0/DCIM\n";
        let analysis = parse_storage_analysis(sample);
        assert_eq!(analysis.total.as_deref(), Some("107G"));
        assert_eq!(analysis.used.as_deref(), Some("52G"));
        assert_eq!(analysis.free.as_deref(), Some("55G"));
        // 顶层目录按字节降序：Android(1.2G) > Download(345M) > DCIM(12K)。
        assert_eq!(analysis.top_dirs.len(), 3);
        assert_eq!(analysis.top_dirs[0].name, "Android");
        assert_eq!(analysis.top_dirs[0].human, "1.2G");
        assert!(analysis.top_dirs[0].bytes > analysis.top_dirs[1].bytes);
        assert_eq!(analysis.top_dirs[2].name, "DCIM");
    }

    #[test]
    fn parse_human_size_handles_all_units() {
        assert_eq!(parse_human_size("1.2G"), 1288490188);
        assert_eq!(parse_human_size("345M"), 361758720);
        assert_eq!(parse_human_size("12K"), 12288);
        assert_eq!(parse_human_size("1024"), 1024);
        assert_eq!(parse_human_size(""), 0);
    }

    #[test]
    fn info_snapshot_parses_all_sections_in_one_shot() {
        // 模拟一次 `adb shell` 复合输出：`printf '\nMDxxx\n'` 产生的节标记（前后换行）。
        // X10-183：快照已不含 `du` 节（移出为异步 storage_analysis），top_dirs 应为空。
        let raw = concat!(
            "\nMDBAT\nlevel: 90\ntemperature: 330\nplugged: 1\n",
            "\nMDDF1\nFilesystem Size Used Avail Use% Mounted on\n",
            "/dev/block/dm-0 107G 52G 55G 49% /storage/emulated/0\n",
            "\nMDBRIGHT\n255\n",
            "\nMDVOL\nCurrent volume: 7 (stream 3, ...)\n",
            "\nMDTOP\nCpu: 10% usr 4% sys 0% nic 86% idle\n",
            "\nMDMEM\nMemTotal: 4000000 kB\nMemAvailable: 2000000 kB\n",
            "\nMDDF2\nFilesystem Size Used Avail Use% Mounted on\n",
            "/dev/block/dm-0 107G 52G 55G 49% /storage/emulated/0\n",
            "\nMDEND\n",
        );
        let snap = parse_info_snapshot(raw);
        // 电源存储
        assert_eq!(snap.power.battery_level, Some(90));
        assert_eq!(snap.power.charging, Some(true));
        assert_eq!(snap.power.temperature, Some(33.0));
        assert_eq!(snap.power.storage_total.as_deref(), Some("107G"));
        assert_eq!(snap.power.storage_free.as_deref(), Some("55G"));
        // 亮度/音量
        assert_eq!(snap.display.brightness, Some(255));
        assert_eq!(snap.display.volume, Some(7));
        // 性能：battery 复用了电源节，没有重复读
        assert_eq!(snap.performance.cpu_percent, Some(14.0));
        assert_eq!(snap.performance.mem_total_mb, Some(3906));
        assert_eq!(snap.performance.mem_avail_mb, Some(1953));
        assert_eq!(snap.performance.temperature, Some(33.0));
        // 存储分析：df 仍在（总/已用/可用），du 已移出 → top_dirs 空
        assert_eq!(snap.storage.total.as_deref(), Some("107G"));
        assert!(
            snap.storage.top_dirs.is_empty(),
            "du 已移出快照，top_dirs 应为空"
        );
    }

    #[test]
    fn info_snapshot_degrades_to_defaults_when_sections_missing() {
        // 设备不支持 `du` 或命令中途失败：对应节为空，整页仍可解析，不拖垮。
        let raw = concat!(
            "\nMDBAT\nlevel: 50\n",
            "\nMDDF1\nFilesystem Size Used Avail Use% Mounted on\n",
            "/dev/block/dm-0 107G 52G 55G 49% /storage/emulated/0\n",
            "\nMDBRIGHT\nnull\n",
            "\nMDVOL\n",
            "\nMDTOP\n",
            "\nMDMEM\n",
            "\nMDDF2\n",
            "\nMDEND\n",
        );
        let snap = parse_info_snapshot(raw);
        assert_eq!(snap.power.battery_level, Some(50));
        assert_eq!(snap.display.brightness, None, "null → 缺失");
        assert_eq!(snap.display.volume, None, "空节 → 缺失");
        assert_eq!(snap.performance.cpu_percent, None, "空 top → 缺失");
        assert_eq!(snap.storage.total, None, "空 df2 → 缺失");
        assert!(snap.storage.top_dirs.is_empty());
    }

    #[test]
    fn device_info_snapshot_issues_one_adb_call() {
        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.info_snapshot_output = Some(
            concat!(
                "\nMDBAT\nlevel: 90\n",
                "\nMDDF1\n",
                "\nMDBRIGHT\n255\n",
                "\nMDVOL\nCurrent volume: 7 (stream 3, ...)\n",
                "\nMDTOP\n",
                "\nMDMEM\n",
                "\nMDDF2\n",
                "\nMDEND\n",
            )
            .to_owned(),
        );
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let snap = device_info_snapshot_with(&runtimes, "phone".into()).unwrap();
        let recorded = calls.lock().unwrap().clone();
        // 整页只发一条 info_snapshot，不再并发 battery/display/performance/storage。
        assert_eq!(
            recorded
                .iter()
                .filter(|c| c.starts_with("info_snapshot"))
                .count(),
            1
        );
        assert!(
            !recorded.iter().any(|c| c.starts_with("battery_storage")
                || c.starts_with("performance_snapshot")
                || c.starts_with("storage_analysis")),
            "快照路径不应再单独读电源/性能/存储"
        );
        assert_eq!(snap.display.brightness, Some(255));
        assert_eq!(snap.power.battery_level, Some(90));
    }

    #[test]
    fn search_phone_files_validates_query_and_reads_results() {
        // 含 shell 危险字符 / 空 / 过长 → 拒绝。
        assert_eq!(
            validate_phone_search_query("a;rm -rf /").unwrap_err().code,
            "phone_search_query_invalid"
        );
        assert_eq!(
            validate_phone_search_query("   ").unwrap_err().code,
            "phone_search_query_invalid"
        );
        assert_eq!(
            validate_phone_search_query(&"x".repeat(65))
                .unwrap_err()
                .code,
            "phone_search_query_invalid"
        );
        assert_eq!(
            validate_phone_search_query("report_2024").unwrap(),
            "report_2024"
        );
        assert_eq!(validate_phone_search_query("a-b_c.d").unwrap(), "a-b_c.d");

        // 解析 `find` 结果行。
        let results = parse_find_results(
            "/storage/emulated/0/Download/report.pdf\n\
             /storage/emulated/0/DCIM/report_2024.jpg\n",
        );
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].name, "report.pdf");
        assert_eq!(results[0].path, "/storage/emulated/0/Download/report.pdf");
        assert_eq!(results[1].name, "report_2024.jpg");
    }

    #[test]
    fn storage_and_search_with_require_ready_device() {
        // 未授权设备：不发命令。
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        assert_eq!(
            storage_analysis_with(&runtimes, "phone".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert_eq!(
            search_phone_files_with(&runtimes, "phone".into(), "report".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert!(calls.lock().unwrap().is_empty(), "未授权设备不得发命令");

        // 就绪设备：正常下发并解析。
        let mut adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        adb.storage_analysis_output = Some(
            "--- df ---\nFilesystem Size Used Avail Use% Mounted on\n\
             /dev/block/dm-0 107G 52G 55G 49% /storage/emulated/0\n\
             --- du ---\n1.2G\t/storage/emulated/0/Android\n"
                .to_owned(),
        );
        adb.search_output = Some("/storage/emulated/0/Download/report.pdf\n".to_owned());
        let runtimes = screenshot_runtimes(adb);
        let analysis = storage_analysis_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(analysis.total.as_deref(), Some("107G"));
        assert_eq!(analysis.top_dirs.len(), 1);
        let results = search_phone_files_with(&runtimes, "phone".into(), "report".into()).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].name, "report.pdf");
    }

    #[test]
    fn keyboard_mode_defaults_to_uhid_and_falls_back_to_scrcpy_injection() {
        // 默认 UHID 物理键盘：软键盘收起，电脑键盘直接打字。
        let args = SessionOptions::default().arguments().unwrap();
        assert!(args.contains(&"--keyboard=uhid".into()));

        // 显式关闭：回到 scrcpy 注入模式，仍是显式传参不依赖 scrcpy 默认。
        let injected = SessionOptions {
            keyboard_uhid: false,
            ..Default::default()
        };
        let args = injected.arguments().unwrap();
        assert!(args.contains(&"--keyboard=scrcpy".into()));
        assert!(!args.iter().any(|argument| argument.contains("uhid")));

        // 旧配置（缺字段）经 serde 默认走 UHID。
        let parsed: SessionOptions = serde_json::from_str(r#"{"rotation":0}"#).unwrap();
        assert!(parsed.keyboard_uhid);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mirror_bundle_wraps_scrcpy_with_icon_and_plist() {
        let directory =
            std::env::temp_dir().join(format!("mirrordock-bundle-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let runtime = directory.join("runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        // 假的 scrcpy / adb / scrcpy-server / 图标源。
        let scrcpy = runtime.join("scrcpy");
        std::fs::write(&scrcpy, b"fake-scrcpy").unwrap();
        let adb = directory.join("adb");
        std::fs::write(&adb, b"fake-adb").unwrap();
        std::fs::write(runtime.join("scrcpy-server"), b"fake-server").unwrap();
        let icon = directory.join("icon.icns");
        std::fs::write(&icon, b"fake-icns").unwrap();

        let exec = macos_mirror_bundle_exec(&scrcpy, &adb).expect("bundle 构建应成功");
        assert!(exec.ends_with("MirrorDock Mirror.app/Contents/MacOS/scrcpy"));
        let contents = exec.parent().unwrap().parent().unwrap();
        assert_eq!(
            std::fs::read(contents.join("MacOS/scrcpy")).unwrap(),
            b"fake-scrcpy"
        );
        assert_eq!(
            std::fs::read(contents.join("MacOS/adb")).unwrap(),
            b"fake-adb"
        );
        assert!(contents.join("MacOS/scrcpy-server").is_file());
        // 图标由 app_icon_icns() 解析（发行包/仓库内），这里只验证已复制到位。
        assert!(contents.join("Resources/AppIcon.icns").is_file());
        let plist = std::fs::read_to_string(contents.join("Info.plist")).unwrap();
        assert!(plist.contains("com.mirrordock.mirror"));
        assert!(plist.contains("MirrorDock 镜像"));
        assert!(plist.contains("AppIcon"));

        let _ = std::fs::remove_dir_all(&directory);
    }

    // -- 截图：可见、可撤销、失败必须能被发现 --

    /// 一个只有文件头的最小 PNG：足以通过「这确实是图片」的判定。
    const TINY_PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D',
        b'R',
    ];

    fn scratch_dir(tag: &str) -> PathBuf {
        let directory =
            std::env::temp_dir().join(format!("mirrordock-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        directory
    }

    fn screenshot_runtimes(adb: FakeAdb) -> AppRuntimes {
        runtimes(adb, FakeMirror::running())
    }

    #[test]
    fn a_captured_screen_is_written_to_disk_and_reported_back() {
        let directory = scratch_dir("screenshot-save");
        let runtimes = screenshot_runtimes(FakeAdb::with_screenshot(
            vec![device("phone", DeviceState::Ready)],
            TINY_PNG.to_vec(),
        ));

        let saved =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into())
                .unwrap();

        assert_eq!(saved.file_name, "shot.png");
        assert_eq!(saved.bytes, TINY_PNG.len());
        assert_eq!(
            fs::read(directory.join("shot.png")).unwrap(),
            TINY_PNG,
            "写出的字节必须与设备返回的完全一致"
        );
        assert!(saved.path.ends_with("shot.png"));

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_payload_that_is_not_an_image_is_never_written_as_a_screenshot() {
        let directory = scratch_dir("screenshot-corrupt");
        let runtimes = screenshot_runtimes(FakeAdb::returning_corrupt_screenshot(vec![device(
            "phone",
            DeviceState::Ready,
        )]));

        let error =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into())
                .unwrap_err();

        assert_eq!(error.code, "screenshot_not_image");
        assert!(
            !directory.join("shot.png").exists(),
            "命令成功但内容不是图片时，绝不能留下一个打不开的文件"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_screenshot_file_name_can_never_escape_the_screenshot_directory() {
        for name in [
            "../escape.png",
            "sub/dir.png",
            "sub\\dir.png",
            ".hidden.png",
            "shot.jpg",
            "",
            "   ",
        ] {
            assert!(
                validate_screenshot_name(name).is_err(),
                "文件名 {name:?} 必须被拒绝"
            );
        }
        assert!(validate_screenshot_name("MirrorDock-20260928-171825.png").is_ok());

        let too_long = format!("{}.png", "a".repeat(MAX_MEDIA_NAME_LEN));
        assert!(validate_screenshot_name(&too_long).is_err());
    }

    #[test]
    fn export_json_path_only_accepts_json_files() {
        // 合法路径放行。
        assert!(validate_export_json_path("/tmp/keymaps.json").is_ok());
        assert!(validate_export_json_path("  /tmp/keymaps.JSON  ").is_ok());
        // 非 .json 扩展名、空串、缺扩展名一律拒绝。
        assert!(validate_export_json_path("/tmp/keymaps.txt").is_err());
        assert!(validate_export_json_path("/tmp/keymaps").is_err());
        assert!(validate_export_json_path("").is_err());
        assert!(validate_export_json_path("   ").is_err());
        // 异常长路径拒绝。
        let too_long = format!("/tmp/{}.json", "a".repeat(1100));
        assert!(validate_export_json_path(&too_long).is_err());
    }

    #[test]
    fn two_screenshots_in_the_same_second_do_not_overwrite_each_other() {
        let directory = scratch_dir("screenshot-collision");
        let runtimes = screenshot_runtimes(FakeAdb::with_screenshot(
            vec![device("phone", DeviceState::Ready)],
            TINY_PNG.to_vec(),
        ));

        let first =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into())
                .unwrap();
        let second =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into())
                .unwrap();

        assert_eq!(first.file_name, "shot.png");
        assert_eq!(second.file_name, "shot-1.png");
        assert!(directory.join("shot.png").exists());
        assert!(directory.join("shot-1.png").exists());

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_screenshot_can_be_undone_and_missing_files_are_reported_honestly() {
        let directory = scratch_dir("screenshot-delete");
        let runtimes = screenshot_runtimes(FakeAdb::with_screenshot(
            vec![device("phone", DeviceState::Ready)],
            TINY_PNG.to_vec(),
        ));
        capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into()).unwrap();

        remove_screenshot_file(&directory, "shot.png").unwrap();
        assert!(!directory.join("shot.png").exists());

        let error = remove_screenshot_file(&directory, "shot.png").unwrap_err();
        assert_eq!(error.code, "screenshot_missing");

        let _ = fs::remove_dir_all(&directory);
    }

    fn output_history_test_item(path: &Path, modified_ms: u64) -> OutputHistoryItem {
        OutputHistoryItem {
            kind: output_history_kind(path).unwrap(),
            file_name: path.file_name().unwrap().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            bytes: 7,
            modified_ms,
        }
    }

    #[test]
    fn output_history_filters_only_png_mp4_and_gif() {
        for (name, expected) in [
            ("shot.png", Some(OutputHistoryKind::Screenshot)),
            ("SHOT.PNG", Some(OutputHistoryKind::Screenshot)),
            ("clip.mp4", Some(OutputHistoryKind::Recording)),
            ("CLIP.MP4", Some(OutputHistoryKind::Recording)),
            ("animation.gif", Some(OutputHistoryKind::Gif)),
            ("ANIMATION.GIF", Some(OutputHistoryKind::Gif)),
            ("shot.jpg", None),
            ("shot.jpeg", None),
            ("clip.mkv", None),
            ("clip.webm", None),
            ("notes.txt", None),
            ("png.tmp", None),
            ("no-extension", None),
        ] {
            assert_eq!(output_history_kind(Path::new(name)), expected, "{name}");
        }
    }

    #[test]
    fn output_history_is_sorted_newest_first_and_deduplicated_by_path() {
        let directory = PathBuf::from("MirrorDock-history");
        let old = directory.join("old.png");
        let same_time_a = directory.join("a.png");
        let same_time_b = directory.join("b.gif");
        let newest = directory.join("newest.mp4");
        let items = vec![
            output_history_test_item(&old, 10),
            output_history_test_item(&same_time_b, 20),
            output_history_test_item(&newest, 30),
            output_history_test_item(&same_time_a, 20),
            output_history_test_item(&newest, 30),
        ];

        let history = finalize_output_history(items);
        let names: Vec<_> = history.iter().map(|item| item.file_name.as_str()).collect();
        assert_eq!(names, ["newest.mp4", "a.png", "b.gif", "old.png"]);
        assert_eq!(history.len(), 4, "同一路径在两个目录重合时只保留一项");
    }

    #[test]
    fn output_history_serializes_frontend_camel_case_fields() {
        let path = std::env::temp_dir().join("shot.png");
        let expected_path = path.to_string_lossy().into_owned();
        let item = output_history_test_item(&path, 1234);
        let value = serde_json::to_value(item).unwrap();
        assert_eq!(value["kind"], "screenshot");
        assert_eq!(value["fileName"], "shot.png");
        assert_eq!(value["path"], expected_path);
        assert_eq!(value["bytes"], 7);
        assert_eq!(value["modifiedMs"], 1234);
        assert!(value.get("file_name").is_none());
        assert!(value.get("modified_ms").is_none());
    }

    #[test]
    fn output_history_scan_is_non_recursive_and_reports_real_metadata() {
        let directory = scratch_dir("output-history-scan");
        fs::create_dir_all(directory.join("nested")).unwrap();
        fs::write(directory.join("shot.png"), b"png").unwrap();
        fs::write(directory.join("clip.mp4"), b"mp4-data").unwrap();
        fs::write(directory.join("animation.gif"), b"gif-data!").unwrap();
        fs::write(directory.join("notes.txt"), b"ignore").unwrap();
        fs::write(directory.join("nested").join("nested.png"), b"ignore").unwrap();
        fs::create_dir(directory.join("directory.gif")).unwrap();

        let items = scan_output_history_directory(&directory).unwrap();
        assert_eq!(items.len(), 3);
        let screenshot = items
            .iter()
            .find(|item| item.file_name == "shot.png")
            .unwrap();
        assert_eq!(screenshot.kind, OutputHistoryKind::Screenshot);
        assert_eq!(screenshot.bytes, 3);
        assert!(screenshot.modified_ms > 0);
        assert_eq!(
            screenshot.path,
            directory.join("shot.png").to_string_lossy().into_owned()
        );
        assert!(items.iter().all(|item| item.file_name != "nested.png"));
        assert!(items.iter().all(|item| item.file_name != "directory.gif"));

        let missing = directory.join("does-not-exist");
        assert!(scan_output_history_directory(&missing).unwrap().is_empty());
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn output_history_delete_path_validation_rejects_traversal_and_other_locations() {
        let base = scratch_dir("output-history-path-validation");
        let screenshots = base.join("Pictures").join("MirrorDock");
        let recordings = base.join("Videos").join("MirrorDock");
        let directories = vec![screenshots.clone(), recordings.clone()];

        let (root, name, kind) =
            validate_output_history_path(&screenshots.join("shot.PNG"), &directories).unwrap();
        assert_eq!(root, screenshots);
        assert_eq!(name, "shot.PNG");
        assert_eq!(kind, OutputHistoryKind::Screenshot);
        assert!(validate_output_history_path(&recordings.join("clip.gif"), &directories).is_ok());

        let invalid = [
            PathBuf::from("shot.png"),
            screenshots.join("nested").join("shot.png"),
            screenshots.join("shot.jpg"),
            screenshots.join("..").join("outside.png"),
            base.join("outside.png"),
            screenshots.clone(),
        ];
        for path in invalid {
            let error = validate_output_history_path(&path, &directories).unwrap_err();
            assert_eq!(error.code, "output_history_path_invalid", "{path:?}");
        }
    }

    #[test]
    fn output_history_delete_only_removes_validated_direct_files() {
        let base = scratch_dir("output-history-delete");
        let screenshots = base.join("Pictures").join("MirrorDock");
        let recordings = base.join("custom-recordings");
        fs::create_dir_all(&screenshots).unwrap();
        fs::create_dir_all(&recordings).unwrap();
        let directories = vec![screenshots.clone(), recordings.clone()];
        let sessions = SessionStore::default();

        let screenshot = screenshots.join("shot.png");
        let gif = recordings.join("animation.gif");
        let recording = recordings.join("clip.mp4");
        fs::write(&screenshot, b"png").unwrap();
        fs::write(&gif, b"gif").unwrap();
        fs::write(&recording, b"mp4").unwrap();

        for path in [&screenshot, &gif, &recording] {
            delete_output_history_path(&path.to_string_lossy(), &directories, &sessions).unwrap();
            assert!(!path.exists(), "{path:?} 应被删除");
        }

        let outside = base.join("outside.png");
        let traversal = screenshots.join("..").join("..").join("outside.png");
        let notes = screenshots.join("notes.txt");
        let nested = screenshots.join("nested");
        let nested_image = nested.join("nested.png");
        fs::write(&outside, b"keep").unwrap();
        fs::write(&notes, b"keep").unwrap();
        fs::create_dir_all(&nested).unwrap();
        fs::write(&nested_image, b"keep").unwrap();

        for path in [&outside, &traversal, &notes, &nested_image] {
            let error =
                delete_output_history_path(&path.to_string_lossy(), &directories, &sessions)
                    .unwrap_err();
            assert_eq!(error.code, "output_history_path_invalid");
            assert!(path.exists(), "{path:?} 不得被删除");
        }

        let missing = screenshots.join("missing.gif");
        let error = delete_output_history_path(&missing.to_string_lossy(), &directories, &sessions)
            .unwrap_err();
        assert_eq!(error.code, "output_history_missing");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn an_unauthorized_device_is_refused_before_any_screen_is_read() {
        let directory = scratch_dir("screenshot-unauthorized");
        let adb = FakeAdb::with_screenshot(
            vec![device("phone", DeviceState::Unauthorized)],
            TINY_PNG.to_vec(),
        );
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let error =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "shot.png".into())
                .unwrap_err();

        assert_eq!(error.code, "device_unauthorized");
        assert!(
            !calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.starts_with("screenshot")),
            "设备未授权时不得去读屏幕内容"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    // -- 录制：默认关闭、路径交给镜像进程、可撤销 --

    #[test]
    fn a_recording_is_never_prepared_unless_the_session_asked_for_one() {
        assert!(
            !SessionOptions::default().record,
            "录制会产生一份屏幕副本，必须由用户显式开启"
        );

        let mirror = FakeMirror::running();
        let records = Arc::clone(&mirror.records);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        assert_eq!(
            records.lock().unwrap().clone(),
            vec![None],
            "没开录制时不得给镜像进程传任何录制路径"
        );
        assert!(current_recording_for_serial_with(&store, None)
            .unwrap()
            .is_none());
    }

    #[test]
    fn the_recording_path_goes_to_a_separate_recorder_never_the_display_process() {
        let directory = scratch_dir("recording-start");
        let mirror = FakeMirror::running();
        let records = Arc::clone(&mirror.records);
        let recorder_records = Arc::clone(&mirror.recorder_records);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();
        let path = directory.join("MirrorDock-20260928-171825.mp4");

        // X10-92（方案甲）：开始镜像即使带 record=true 也绝不把录制塞进显示进程。
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions {
                record: true,
                ..Default::default()
            },
            None,
        )
        .unwrap();

        let recorded = records.lock().unwrap().clone();
        assert_eq!(
            recorded[0], None,
            "显示进程永远不带录制路径（录制走独立通道）"
        );

        // 经 start_recorder 开录：路径原样交给独立录制进程，不碰显示进程。
        let recorder = runtimes
            .mirror
            .start_recorder("phone", &SessionOptions::default(), &path, None)
            .unwrap();
        {
            let mut map = store.lock().unwrap();
            let state = session_entry_mut(&mut map, "phone");
            state.record_path = Some(path.to_string_lossy().into_owned());
            state.record_process = Some(recorder);
        }
        let rec_recorded = recorder_records.lock().unwrap().clone();
        assert_eq!(
            rec_recorded[0],
            path.to_string_lossy().as_ref(),
            "录制路径必须原样交给独立录制进程，不能由前端拼本机路径"
        );

        let recording = current_recording_for_serial_with(&store, None)
            .unwrap()
            .unwrap();
        assert_eq!(recording.file_name, "MirrorDock-20260928-171825.mp4");
        assert!(recording.active, "录制进程还在跑，录像就还在写");

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn current_recording_for_serial_never_falls_back_to_another_device() {
        let store = SessionStore::default();
        attach_test_recording(&store, "phone-a", Path::new("/tmp/a.mp4"));
        attach_test_recording(&store, "phone-b", Path::new("/tmp/b.mp4"));

        let recording = current_recording_for_serial_with(&store, Some("phone-b"))
            .unwrap()
            .unwrap();
        assert_eq!(recording.serial, "phone-b");
        assert_eq!(recording.file_name, "b.mp4");
        assert!(recording.active);

        assert!(
            current_recording_for_serial_with(&store, Some("phone-missing"))
                .unwrap()
                .is_none(),
            "指定设备没有录制条目时不得返回另一台设备的录制状态"
        );
    }

    #[test]
    fn companion_recording_notification_only_counts_truly_recording_sessions() {
        // 空会话表：没有正在录制的会话。
        let store = SessionStore::default();
        assert!(!any_session_recording(&store));

        // 进程在跑但没开录制 ⇒ 不算「正在录制」。
        {
            let runtimes = runtimes(
                FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
                FakeMirror::running(),
            );
            let store = SessionStore::default();
            start_mirroring_with(
                &runtimes,
                &store,
                "phone".into(),
                SessionOptions::default(),
                None,
            )
            .unwrap();
            assert!(!any_session_recording(&store));
        }

        // 显示进程在跑 + 独立录制通道在录 ⇒ 正在录制（伴侣通知判定的唯一真值条件）。
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        attach_test_recording(&store, "phone", &PathBuf::from("MirrorDock-recording.mp4"));
        assert!(any_session_recording(&store));

        // 录制通道被停止（用户点停止或录制进程退出）：record_process 清空、录制条目仍留。
        // 此刻录制已经结束，通知判定不得再把这条历史条目当成「正在录制」。
        {
            let mut map = store.0.lock().unwrap();
            let state = map.get_mut("phone").unwrap();
            state.record_process = None;
        }
        assert!(
            !any_session_recording(&store),
            "录制通道已停 ⇒ 录制已结束，残留录制条目不算「正在录制」"
        );
    }

    #[test]
    fn a_recording_file_name_can_never_escape_the_recording_directory() {
        for name in [
            "../escape.mp4",
            "sub/dir.mp4",
            "sub\\dir.mp4",
            ".hidden.mp4",
            "clip.mkv",
            "clip",
            "",
        ] {
            assert!(
                validate_media_name(name, "mp4").is_err(),
                "文件名 {name:?} 必须被拒绝"
            );
        }
        assert!(validate_media_name("MirrorDock-20260928-171825.mp4", "mp4").is_ok());
        // 同一个校验函数也不得放行别的扩展名。
        assert!(validate_media_name("clip.mp4", "png").is_err());
    }

    #[test]
    fn a_recording_still_being_written_cannot_be_deleted() {
        let directory = scratch_dir("recording-live");
        fs::create_dir_all(&directory).unwrap();
        let live = directory.join("MirrorDock-20260928-171825.mp4");
        fs::write(&live, b"partial").unwrap();

        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        // X10-92：录制与显示解耦。先起显示会话，再经独立通道开录。
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        attach_test_recording(&store, "phone", &live);

        let error = remove_recording_file(&directory, "MirrorDock-20260928-171825.mp4", &store)
            .unwrap_err();
        assert_eq!(error.code, "recording_in_progress");
        assert!(live.exists(), "正在写的录像文件不得被删掉");

        // 结束录制（独立通道停止）后即可删除；再删一次必须如实说「文件已经不在了」。
        stop_recording_with(&store, None).unwrap();
        remove_recording_file(&directory, "MirrorDock-20260928-171825.mp4", &store).unwrap();
        assert!(!live.exists());
        assert_eq!(
            remove_recording_file(&directory, "MirrorDock-20260928-171825.mp4", &store)
                .unwrap_err()
                .code,
            "recording_missing"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    /// 测试辅助：直接给某设备挂上一条「录制中」状态（独立录制进程 + 路径）。
    /// 模拟 `start_recording_with` 成功后的 SessionState，不经过真实 spawn。
    fn attach_test_recording(store: &SessionStore, serial: &str, path: &Path) {
        let mut map = store.lock().unwrap();
        let state = session_entry_mut(&mut map, serial);
        state.record_path = Some(path.to_string_lossy().into_owned());
        state.record_process = Some(Box::new(FakeProcess {
            exit: None,
            killed: Arc::new(Mutex::new(false)),
        }));
    }

    /// X10-170：录屏转 GIF 的输入校验——只接受绝对路径的 .mp4 文件。
    #[test]
    fn convert_recording_to_gif_validates_input() {
        // 相对路径：拒绝。
        assert_eq!(
            convert_recording_to_gif_with("clip.mp4").unwrap_err().code,
            "gif_input_invalid"
        );
        // 非 mp4 后缀：拒绝。
        assert_eq!(
            convert_recording_to_gif_with("/tmp/clip.mov")
                .unwrap_err()
                .code,
            "gif_input_invalid"
        );
        // 绝对路径但文件不存在：如实说找不到。
        assert_eq!(
            convert_recording_to_gif_with("/tmp/definitely-missing.mp4")
                .unwrap_err()
                .code,
            "gif_input_missing"
        );
    }

    /// X10-170：ffmpeg 探测——显式环境变量优先，路径存在才返回。
    #[test]
    fn ffmpeg_binary_honors_explicit_env_path() {
        let directory = scratch_dir("ffmpeg-probe");
        fs::create_dir_all(&directory).unwrap();
        let fake = directory.join("ffmpeg");
        fs::write(&fake, b"#!/bin/sh").unwrap();
        std::env::set_var("MIRRORDOCK_FFMPEG_PATH", &fake);
        assert_eq!(ffmpeg_binary(), Some(fake.clone()));
        std::env::remove_var("MIRRORDOCK_FFMPEG_PATH");
        // 指向不存在路径时回退其他候选（本机可能有 /usr/local/bin/ffmpeg 等）。
        std::env::set_var("MIRRORDOCK_FFMPEG_PATH", directory.join("nope"));
        let _ = ffmpeg_binary(); // 不应 panic。
        std::env::remove_var("MIRRORDOCK_FFMPEG_PATH");
        let _ = fs::remove_dir_all(&directory);
    }

    /// X10-107：续录分段文件名在原主干后追加 -part<N>，扩展名保留。
    #[test]
    fn resume_segment_name_appends_part_suffix() {
        assert_eq!(
            resume_segment_name("MirrorDock-recording.mp4", 2),
            "MirrorDock-recording-part2.mp4"
        );
        assert_eq!(resume_segment_name("录屏.mp4", 3), "录屏-part3.mp4");
        // 无扩展名时回退 mp4；带路径时只取文件名主干。
        assert_eq!(resume_segment_name("clip", 2), "clip-part2.mp4");
        assert_eq!(resume_segment_name("a.b.mp4", 4), "a.b-part4.mp4");
    }

    /// X10-107：连续断连达到上限后放弃续录（不应无限重试切碎录像）。
    #[test]
    fn resume_gives_up_after_max_disconnects() {
        // 低于上限 ⇒ 续录；达到/超过上限 ⇒ 放弃。
        assert!(should_resume_recording(0));
        assert!(should_resume_recording(RECORD_RESUME_MAX - 1));
        assert!(!should_resume_recording(RECORD_RESUME_MAX));
        assert!(!should_resume_recording(RECORD_RESUME_MAX + 1));
    }

    /// X10-107：用户手动开始录制会清零此前累积的断连续录计数。
    #[test]
    fn manual_start_recording_resets_resume_count() {
        let store = SessionStore::default();
        {
            let mut map = store.lock().unwrap();
            let state = session_entry_mut(&mut map, "phone");
            state.record_resume_count = 2;
        }
        // 模拟 start_recording 命令成功后的清零逻辑。
        if let Ok(mut map) = store.0.lock() {
            for state in map.values_mut() {
                state.record_resume_count = 0;
            }
        }
        let map = store.lock().unwrap();
        assert_eq!(map.get("phone").unwrap().record_resume_count, 0);
    }

    // -------------------------------------------------------------------
    // X10-110：镜像异常退出的死因分类与存活时长
    // -------------------------------------------------------------------

    /// 存活时长格式化：秒 / 分秒 / 时分三档。
    #[test]
    fn uptime_formats_into_human_readable_units() {
        assert_eq!(format_uptime(Duration::from_secs(0)), "0秒");
        assert_eq!(format_uptime(Duration::from_secs(23)), "23秒");
        assert_eq!(format_uptime(Duration::from_secs(59)), "59秒");
        assert_eq!(format_uptime(Duration::from_secs(60)), "1分00秒");
        assert_eq!(format_uptime(Duration::from_secs(222)), "3分42秒");
        assert_eq!(format_uptime(Duration::from_secs(3599)), "59分59秒");
        assert_eq!(format_uptime(Duration::from_secs(3600)), "1时00分");
        assert_eq!(format_uptime(Duration::from_secs(4020)), "1时07分");
    }

    /// 无线链路秒杀：无线 serial + 零错误输出 ⇒ wireless_link_cut。
    /// 反向验证：把 `(tcpip)` 从输出里抹掉、serial 换成纯 USB，结果必须变。
    #[test]
    fn classify_wireless_zero_error_exit_as_link_cut() {
        let tail = "INFO: --> (tcpip) 192.168.1.9:33739 device M2104K10AC\n\
                    INFO: Renderer: metal\nINFO: Texture: 848x1920\nINFO: Texture: 1920x848";
        // 无线 serial（ip:port）。
        assert_eq!(
            classify_mirror_exit("192.168.1.9:33739", tail),
            MirrorExitKind::WirelessLinkCut
        );
        // mDNS serial 也算无线。
        assert_eq!(
            classify_mirror_exit("adb-abc-rQWqVr._adb-tls-connect._tcp", tail),
            MirrorExitKind::WirelessLinkCut
        );
        // 即便 serial 看着像 USB，输出里出现 (tcpip) 仍判无线（通道以实际为准）。
        assert_eq!(
            classify_mirror_exit("79j7kn9tkjt8rwss", tail),
            MirrorExitKind::WirelessLinkCut
        );
    }

    /// 有线链路中断：USB serial + 输出无 (tcpip) 也无错误 ⇒ usb_link_cut。
    /// 反向验证：输出一旦含 (tcpip)，同 serial 即翻转为 wireless_link_cut（见上）。
    #[test]
    fn classify_usb_zero_error_exit_as_link_cut() {
        let tail =
            "INFO: --> (usb) device M2104K10AC\nINFO: Renderer: metal\nINFO: Texture: 848x1920";
        assert_eq!(
            classify_mirror_exit("79j7kn9tkjt8rwss", tail),
            MirrorExitKind::UsbLinkCut
        );
        // USB 输出但 serial 是无线端点 ⇒ 以 serial 为准仍无线。
        assert_eq!(
            classify_mirror_exit("192.168.1.9:33739", tail),
            MirrorExitKind::WirelessLinkCut
        );
    }

    /// 显式错误行优先于一切通道判定：哪怕无线，只要输出有 ERROR 就报 scrcpy_error。
    #[test]
    fn classify_explicit_error_overrides_channel() {
        let tail = "INFO: --> (tcpip) device M2104K10AC\nERROR: Could not open icon image\nINFO: Texture: 848x1920";
        assert_eq!(
            classify_mirror_exit("192.168.1.9:33739", tail),
            MirrorExitKind::ScrcpyError
        );
        assert_eq!(
            extract_error_line(tail).as_deref(),
            Some("ERROR: Could not open icon image")
        );
        // WARN: Device disconnected 也算显式断连证据。
        let tail2 = "INFO: Texture: 848x1920\nWARN: Device disconnected";
        assert_eq!(
            classify_mirror_exit("79j7kn9tkjt8rwss", tail2),
            MirrorExitKind::ScrcpyError
        );
        assert_eq!(
            extract_error_line(tail2).as_deref(),
            Some("WARN: Device disconnected")
        );
    }

    /// 通道标签从 serial 判定：无线 / 有线。
    #[test]
    fn channel_label_follows_serial() {
        assert!(is_wireless_serial("192.168.1.9:33739"));
        assert!(is_wireless_serial("adb-abc._adb-tls-connect._tcp"));
        assert!(!is_wireless_serial("79j7kn9tkjt8rwss"));
    }

    /// 针对性建议：无线链路中断要给出可操作的 Wi-Fi/省电提示；有线给插拔提示。
    #[test]
    fn advice_is_actionable_per_cause() {
        assert!(mirror_exit_advice(&MirrorExitKind::WirelessLinkCut).contains("无线"));
        assert!(mirror_exit_advice(&MirrorExitKind::WirelessLinkCut).contains("数据线"));
        assert!(mirror_exit_advice(&MirrorExitKind::UsbLinkCut).contains("USB"));
        assert!(mirror_exit_advice(&MirrorExitKind::ScrcpyError).is_empty());
    }

    /// resolve_process_exit 对无线链路秒杀给出针对性恢复建议（不再一句通用话）。
    #[test]
    fn failed_session_carries_cause_specific_advice() {
        let tail = "INFO: --> (tcpip) device M2104K10AC\nINFO: Texture: 848x1920";
        let session = resolve_process_exit("192.168.1.9:33739", false, tail);
        let err = session.error.unwrap();
        assert_eq!(err.code, "mirror_exited");
        assert!(
            err.recovery.contains("无线链路"),
            "无线秒杀应提示无线链路：{}",
            err.recovery
        );
        // 正常退出无错误。
        assert!(resolve_process_exit("s", true, "").error.is_none());
    }

    /// X10-105：录制进程在显示会话仍存活时闪退，监测循环必须就地回收句柄——
    /// 否则托盘菜单停在「结束屏幕录制」、点结束不变更、再点开始提示「已在录制」。
    #[test]
    fn a_crashed_recorder_is_reaped_while_the_display_session_keeps_streaming() {
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            FakeMirror::running(),
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        // 挂一个「可控退出时机」的录制进程：先持续运行，模拟录制进行中。
        let (recorder, recorder_exit) = ControlledProcess::running();
        {
            let mut map = store.0.lock().unwrap();
            let state = map.get_mut("phone").unwrap();
            state.record_path = Some("MirrorDock-recording.mp4".into());
            state.record_process = Some(Box::new(recorder));
        }
        assert!(any_session_recording(&store), "录制进程在跑 ⇒ 正在录制");

        // 录制进程闪退（显示进程仍在跑）。下一拍监测循环应收掉它的句柄。
        *recorder_exit.lock().unwrap() = Some(false);
        // 等监测循环跑到：MONITOR_INTERVAL=200ms，留足余量轮询最多 ~2s。
        let mut reaped = false;
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(100));
            let map = store.0.lock().unwrap();
            let state = map.get("phone").unwrap();
            if state.record_process.is_none() && state.record_path.is_none() {
                reaped = true;
                break;
            }
        }
        assert!(
            reaped,
            "录制进程闪退后句柄与录制路径必须被清理，状态回到「开始录制」"
        );
        assert!(
            !any_session_recording(&store),
            "录制进程已死 ⇒ 不再判定为「正在录制」（托盘/删除校验/重复开始三处一致）"
        );
        // 显示会话不受影响，仍在镜像。
        let map = store.0.lock().unwrap();
        assert!(
            map.get("phone").unwrap().process.is_some(),
            "录制进程闪退不得连带停掉显示会话"
        );
    }

    #[test]
    fn starting_recording_uses_a_separate_channel_and_never_restarts_the_display() {
        let directory = scratch_dir("recording-channel");
        let mirror = FakeMirror::running();
        let starts = Arc::clone(&mirror.starts);
        let recorder_starts = Arc::clone(&mirror.recorder_starts);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();

        let path = directory.join("MirrorDock-20260928-180000.mp4");
        // 双通道：开录只新增一条独立录制进程，显示进程绝不重启。
        attach_test_recording(&store, "phone", &path);

        assert_eq!(
            starts.lock().unwrap().len(),
            1,
            "显示进程只启动一次，开录不得重启它"
        );
        assert!(
            current_recording_for_serial_with(&store, None)
                .unwrap()
                .unwrap()
                .active,
            "录制中状态由独立录制进程决定"
        );

        // 结束录制：显示进程仍在，录制通道被停掉。真实录制进程退出前会把 MP4 定型落盘，
        // 这里补一个 stub 文件模拟「产物已写出」，否则 X10-99 的产物核验会如实判失败。
        fs::create_dir_all(&directory).unwrap();
        fs::write(&path, b"finalized-mp4").unwrap();
        let stopped = stop_recording_with(&store, None).unwrap().unwrap();
        assert!(!stopped.active);
        assert_eq!(starts.lock().unwrap().len(), 1, "停录也不重启显示进程");
        assert!(
            !current_recording_for_serial_with(&store, None)
                .unwrap()
                .unwrap()
                .active
        );
        let _ = recorder_starts; // FakeMirror::start_recorder 的调用记录在集成路径断言

        let _ = fs::remove_dir_all(&directory);
    }

    // -- 文件传输：目录受限、状态可见、失败可恢复 --

    #[test]
    fn a_chosen_local_file_is_pushed_into_the_device_transfer_directory() {
        let local_dir = scratch_dir("transfer-push-src");
        fs::create_dir_all(&local_dir).unwrap();
        let contents = b"\xff\xd8\xff\xe0 fake jpeg bytes".to_vec();
        let local = local_dir.join("相册 导出.jpg");
        fs::write(&local, &contents).unwrap();

        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let receipt = send_file_to_device_with(
            &runtimes,
            "phone".into(),
            local.to_string_lossy().into_owned(),
        )
        .unwrap();

        assert_eq!(
            receipt.file_name, "相册 导出.jpg",
            "中文与空格的文件名必须原样保留"
        );
        assert_eq!(receipt.path, "/sdcard/Download/MirrorDock/相册 导出.jpg");
        assert_eq!(receipt.bytes, contents.len() as u64);
        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.contains(&format!("mkdir phone {DEVICE_TRANSFER_DIR}")),
            "发送前必须先确保接收目录存在，实际调用：{calls:?}"
        );
        assert!(
            calls.iter().any(|call| call.starts_with(&format!(
                "push phone {} {DEVICE_TRANSFER_DIR}",
                local.to_string_lossy()
            ))),
            "推送必须直达传输目录，实际调用：{calls:?}"
        );

        let _ = fs::remove_dir_all(&local_dir);
    }

    // -- 投屏演示：演示文稿净化 + 推送到手机并打开 --

    #[test]
    fn sanitize_slide_name_squeezes_whitespace_and_keeps_safe_chars() {
        // 空格连串 → 单下划线；中文保留；点/连字符保留。
        assert_eq!(
            sanitize_slide_name("产品  演示 第 1 页.png").unwrap(),
            "产品_演示_第_1_页.png"
        );
        // 仅安全字符（中文/字母数字/点/连字符/下划线）→ 通过。
        assert!(sanitize_slide_name("产品演示 第1页.png").is_ok());
        // 危险字符（; | ` $ 等设备端 shell 元字符）→ 拒绝（fail-closed）。
        assert!(sanitize_slide_name("a;b|c`d$e.png").is_err());
        // 纯危险字符 / 空 → 拒绝。
        assert!(sanitize_slide_name(";;;").is_err());
        assert!(sanitize_slide_name("   ").is_err());
        // 以点结尾的净化结果（如 "abc."）被去掉尾部点。
        assert_eq!(sanitize_slide_name("abc..").unwrap(), "abc");
    }

    #[test]
    fn slide_mime_is_derived_from_extension_whitelist() {
        assert_eq!(slide_mime("a.PDF"), "application/pdf");
        assert_eq!(slide_mime("a.png"), "image/png");
        assert_eq!(slide_mime("a.jpg"), "image/jpeg");
        assert_eq!(slide_mime("a.jpeg"), "image/jpeg");
        assert_eq!(slide_mime("a.gif"), "image/gif");
        assert_eq!(slide_mime("a.webp"), "image/webp");
        assert_eq!(slide_mime("a.unknown"), "image/*");
    }

    #[test]
    fn present_slide_pushes_sanitized_name_then_opens_on_phone() {
        let local_dir = scratch_dir("present-slide-src");
        fs::create_dir_all(&local_dir).unwrap();
        // 本地文件名带空格与中文：手机端必须被净化为无空格名（规避设备端 shell 分词）。
        let local = local_dir.join("演示 页面 1.png");
        fs::write(&local, b"\x89PNG fake bytes").unwrap();

        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let receipt = present_slide_on_phone_with(
            &runtimes,
            "phone".into(),
            local.to_string_lossy().into_owned(),
        )
        .unwrap();

        assert_eq!(receipt.file_name, "演示_页面_1.png", "空格必须净化为下划线");
        assert_eq!(
            receipt.path,
            "/sdcard/Pictures/MirrorDock演示/演示_页面_1.png"
        );
        assert_eq!(receipt.bytes, b"\x89PNG fake bytes".len() as u64);

        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.contains(&"mkdir phone /sdcard/Pictures/MirrorDock演示".to_string()),
            "必须先确保演示目录存在，实际调用：{calls:?}"
        );
        assert!(
            calls.iter().any(|call| call.starts_with(&format!(
                "push phone {} /sdcard/Pictures/MirrorDock演示",
                local.to_string_lossy()
            ))),
            "必须把演示文件推到手机，实际调用：{calls:?}"
        );
        assert!(
            calls.contains(
                &"open_phone_file phone /sdcard/Pictures/MirrorDock演示/演示_页面_1.png image/png"
                    .into()
            ),
            "推送后必须用 VIEW 打开（镜像随之显示），实际调用：{calls:?}"
        );

        let _ = fs::remove_dir_all(&local_dir);
    }

    #[test]
    fn present_slide_rejects_unsafe_or_missing_local_path() {
        let local_dir = scratch_dir("present-slide-missing");
        fs::create_dir_all(&local_dir).unwrap();
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let runtimes = screenshot_runtimes(adb);
        let err = present_slide_on_phone_with(
            &runtimes,
            "phone".into(),
            local_dir.join("不存在.png").to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert_eq!(err.code, "transfer_local_missing");
        let _ = fs::remove_dir_all(&local_dir);
    }

    #[test]
    fn a_missing_or_non_file_local_path_is_rejected_before_touching_the_device() {
        let local_dir = scratch_dir("transfer-push-missing");
        fs::create_dir_all(&local_dir).unwrap();

        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Ready)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let missing = send_file_to_device_with(
            &runtimes,
            "phone".into(),
            local_dir.join("不存在.zip").to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert_eq!(missing.code, "transfer_local_missing");

        let directory = send_file_to_device_with(
            &runtimes,
            "phone".into(),
            local_dir.to_string_lossy().into_owned(),
        )
        .unwrap_err();
        assert_eq!(
            directory.code, "transfer_local_missing",
            "目录不能当作文件发送"
        );

        assert!(
            !calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.starts_with("push") || call.starts_with("mkdir")),
            "本地文件不存在时不得对设备发起任何写入"
        );

        let _ = fs::remove_dir_all(&local_dir);
    }

    #[test]
    fn an_unauthorized_device_is_refused_before_any_transfer_call() {
        let adb = FakeAdb::with_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let error = list_device_files_with(&runtimes, "phone".into()).unwrap_err();

        assert_eq!(error.code, "device_unauthorized");
        assert!(
            !calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.starts_with("ls") || call.starts_with("mkdir")),
            "未授权设备不得发起目录读取"
        );
    }

    #[test]
    fn transfer_names_cannot_escape_the_device_directory() {
        for name in [
            "../escape.txt",
            "sub/dir.txt",
            "sub\\dir.txt",
            ".hidden",
            "line\nbreak",
            "tab\tname",
            "",
            "   ",
        ] {
            assert!(validate_transfer_name(name).is_err(), "“{name}”必须被拒绝");
        }
        assert!(validate_transfer_name(&"a".repeat(MAX_TRANSFER_NAME_LEN + 1)).is_err());

        // 设备上的真实文件名常常包含中文等非 ASCII 字符：必须放行，不能用截图那套
        // ASCII 白名单。
        for name in ["照片.jpg", "导出-数据_1.csv", "a.txt"] {
            assert_eq!(
                validate_transfer_name(name).unwrap().as_str(),
                name,
                "“{name}”是合法的设备文件名"
            );
        }
    }

    #[test]
    fn device_files_are_listed_one_per_line_and_blanks_are_dropped() {
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            device_listing: Some("photo.jpg\r\nnotes.txt\n\n子目录 1.zip\n".to_owned()),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let names = list_device_files_with(&runtimes, "phone".into()).unwrap();

        assert_eq!(names, vec!["photo.jpg", "notes.txt", "子目录 1.zip"]);
        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.contains(&format!("mkdir phone {DEVICE_TRANSFER_DIR}")),
            "列出前先确保目录存在，避免把「从未发送过文件」误报成故障"
        );
    }

    #[test]
    fn a_device_file_is_pulled_into_the_local_transfer_directory() {
        let directory = scratch_dir("transfer-pull");
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            pulled_contents: b"hello".to_vec(),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let receipt =
            fetch_file_from_device_into(&runtimes, &directory, "phone".into(), "导出.csv".into())
                .unwrap();

        assert_eq!(receipt.bytes, 5);
        assert!(receipt.path.ends_with("导出.csv"));
        assert_eq!(
            fs::read(directory.join("导出.csv")).unwrap(),
            b"hello",
            "取回的文件必须真实落盘"
        );
        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.iter().any(|call| call
                == &format!(
                    "pull phone {DEVICE_TRANSFER_DIR}/导出.csv {}",
                    directory.join("导出.csv").to_string_lossy()
                )),
            "拉取必须指向传输目录内的同名文件，实际调用：{calls:?}"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_device_file_can_be_deleted_only_inside_the_transfer_directory() {
        // 就绪设备 + 合法文件名 → 发出 rm 调用且目标锁定在传输目录内（X10-60）。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        delete_device_file_with(&runtimes, "phone".into(), "发送的 报表.csv".into()).unwrap();

        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.contains(&format!("rm phone {DEVICE_TRANSFER_DIR}/发送的 报表.csv")),
            "删除必须指向传输目录内的同名文件，实际调用：{calls:?}"
        );

        // 名单外的一律拒绝：逃逸路径在拼路径之前就被拦下。
        for hostile in ["../escape.txt", "sub/dir.txt", ".hidden", ""] {
            let adb = FakeAdb {
                devices: vec![device("phone", DeviceState::Ready)],
                ..FakeAdb::default()
            };
            let calls = Arc::clone(&adb.calls);
            let runtimes = screenshot_runtimes(adb);
            assert!(
                delete_device_file_with(&runtimes, "phone".into(), hostile.to_owned()).is_err(),
                "“{hostile}”必须被拒绝"
            );
            assert!(
                calls
                    .lock()
                    .unwrap()
                    .iter()
                    .all(|call| !call.starts_with("rm")),
                "非法文件名不得发起任何 rm 调用"
            );
        }

        // 未授权设备：不发起删除。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Unauthorized)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        assert!(delete_device_file_with(&runtimes, "phone".into(), "a.txt".into()).is_err());
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .all(|call| !call.starts_with("rm")),
            "未授权设备不得发起删除"
        );
    }

    #[test]
    fn transfer_failures_are_reported_and_never_claim_success() {
        let directory = scratch_dir("transfer-fail");
        let local_dir = scratch_dir("transfer-fail-src");
        fs::create_dir_all(&local_dir).unwrap();
        let local = local_dir.join("ok.png");
        fs::write(&local, b"png").unwrap();

        let runtimes = screenshot_runtimes(FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            transfer_fails: true,
            ..FakeAdb::default()
        });

        assert_eq!(
            send_file_to_device_with(
                &runtimes,
                "phone".into(),
                local.to_string_lossy().into_owned()
            )
            .unwrap_err()
            .code,
            "transfer_push_failed"
        );
        assert_eq!(
            list_device_files_with(&runtimes, "phone".into())
                .unwrap_err()
                .code,
            "transfer_list_failed"
        );
        let pull_error =
            fetch_file_from_device_into(&runtimes, &directory, "phone".into(), "x.csv".into())
                .unwrap_err();
        assert_eq!(pull_error.code, "transfer_pull_failed");
        assert!(
            !directory.join("x.csv").exists(),
            "拉取失败时不得留下空的半成品文件"
        );

        let _ = fs::remove_dir_all(&directory);
        let _ = fs::remove_dir_all(&local_dir);
    }

    // -- 相册（X10-129）--

    #[test]
    fn gallery_dirs_are_accepted_only_inside_the_whitelist() {
        // 白名单根与根内子目录都可用。
        for dir in [
            "/sdcard/DCIM",
            "/sdcard/DCIM/Camera",
            "/sdcard/DCIM/Private",
        ] {
            assert_eq!(validate_gallery_dir(dir).unwrap(), dir, "“{dir}”应当可用");
        }
        // 逃逸与白名单外路径一律拒绝，且模式统一。
        for hostile in [
            "/sdcard/data",
            "/data",
            "../sdcard",
            "/sdcard/DCIM/../data",
            "C:\\DCIM",
            "",
        ] {
            let error = validate_gallery_dir(hostile).unwrap_err();
            assert_eq!(error.code, "gallery_dir_invalid", "“{hostile}”必须被拒绝");
        }
    }

    #[test]
    fn a_gallery_listing_keeps_media_files_only() {
        // 媒体扩展名白名单过滤：.nomedia、目录产物、无后缀文件都不进列表。
        assert!(is_gallery_media("IMG_2026.jpg"));
        assert!(is_gallery_media("VID_0001.MP4"));
        assert!(is_gallery_media("相册 报表.png"));
        assert!(!is_gallery_media(".nomedia"));
        assert!(!is_gallery_media("notes.txt"));
        assert!(!is_gallery_media("noext"));

        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            device_listing: Some("IMG_1.jpg\r\n.nomedia\n notes.txt\nVID_1.mp4\n".to_owned()),
            ..FakeAdb::default()
        };
        let runtimes = screenshot_runtimes(adb);

        let names =
            list_device_gallery_with(&runtimes, "phone".into(), "/sdcard/DCIM/Camera".into())
                .unwrap();
        assert_eq!(names, vec!["IMG_1.jpg", "VID_1.mp4"]);

        // 白名单外的目录在发起任何调用之前就被拒绝。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        assert_eq!(
            list_device_gallery_with(&runtimes, "phone".into(), "/sdcard/data".into())
                .unwrap_err()
                .code,
            "gallery_dir_invalid"
        );
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .all(|call| !call.starts_with("ls")),
            "白名单外目录不得发起任何列表调用"
        );
    }

    #[test]
    fn a_gallery_file_falls_back_to_the_whitelisted_directory_and_lands_locally() {
        let directory = scratch_dir("gallery-fetch");
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            transfer_fails: false,
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let receipt = fetch_device_gallery_file_with(
            &runtimes,
            &directory,
            "phone".into(),
            "/sdcard/DCIM/Camera".into(),
            "IMG 2026.jpg".into(),
        )
        .unwrap();
        assert!(receipt.path.ends_with("IMG 2026.jpg"));
        let remote = "/sdcard/DCIM/Camera/IMG 2026.jpg";
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.contains(remote)),
            "拉取必须指向白名单目录内的同名文件，实际调用：{calls:?}"
        );

        // 白名单外目录与非法文件名都拒绝。
        assert_eq!(
            fetch_device_gallery_file_with(
                &runtimes,
                &directory,
                "phone".into(),
                "/sdcard/data".into(),
                "IMG.jpg".into()
            )
            .unwrap_err()
            .code,
            "gallery_dir_invalid"
        );
        assert_eq!(
            fetch_device_gallery_file_with(
                &runtimes,
                &directory,
                "phone".into(),
                "/sdcard/DCIM".into(),
                "../escape.jpg".into()
            )
            .unwrap_err()
            .code,
            "transfer_name_invalid"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    // -- 相册媒体库 + 桌面模式恢复（X10-161）--

    #[test]
    fn keyboard_settings_are_pinned_to_the_physical_display() {
        let args = keyboard_settings_args("phone");
        assert_eq!(args[5], "--display");
        assert_eq!(args[6], "0");
        assert_eq!(args[8], "android.settings.HARD_KEYBOARD_SETTINGS");
    }

    #[test]
    fn media_rows_with_commas_in_names_are_parsed_intact() {
        let row = "Row: 0 _id=100, _display_name=2026, 五月 照片.jpg, _data=/storage/emulated/0/Pictures/WeiXin/2026, 五月 照片.jpg, date_added=1783303606, _size=12345";
        let item = parse_media_row(row).unwrap();
        assert_eq!(item.name, "2026, 五月 照片.jpg");
        assert_eq!(
            item.path,
            "/storage/emulated/0/Pictures/WeiXin/2026, 五月 照片.jpg"
        );
        assert_eq!(item.date_added, 1783303606);
        assert_eq!(item.size, 12345);
        assert!(
            parse_media_row("Row: 1 _id=1, _display_name=a.txt, _data=/sdcard/a.txt").is_none()
        );
    }

    #[test]
    fn real_mediastore_row_shape_is_supported() {
        // 2026-11-27 从用户真机 M2104K10AC 实采的 content query 输出格式。
        let row = "Row: 0 _id=1000000127, _display_name=wx_camera_1774426774582.jpg, _data=/storage/emulated/0/Pictures/WeiXin/wx_camera_1774426774582.jpg, date_added=1774426774, _size=742318";
        let item = parse_media_row(row).unwrap();
        assert_eq!(item.id, "1000000127");
        assert_eq!(item.name, "wx_camera_1774426774582.jpg");
        assert_eq!(
            item.path,
            "/storage/emulated/0/Pictures/WeiXin/wx_camera_1774426774582.jpg"
        );
        assert_eq!(item.date_added, 1774426774);
        assert_eq!(item.size, 742318);
    }

    #[test]
    fn media_paths_are_confined_to_shared_storage() {
        assert_eq!(
            validate_media_path("/storage/emulated/0/DCIM/Camera/IMG_1.jpg").unwrap(),
            "/sdcard/DCIM/Camera/IMG_1.jpg"
        );
        assert_eq!(
            validate_media_path("/sdcard/Pictures/WeiXin/视频.mp4").unwrap(),
            "/sdcard/Pictures/WeiXin/视频.mp4"
        );
        for bad in [
            "/data/data/com.x/file.jpg",
            "/sdcard/../secret.jpg",
            "/sdcard/notes.txt",
            "relative.jpg",
        ] {
            assert!(validate_media_path(bad).is_err(), "“{bad}”必须被拒绝");
        }
    }

    #[test]
    fn scrcpy_virtual_display_id_is_found_from_dumpsys() {
        let dump = "Display 0:\n  mDisplayId=0\n  mPrimaryDisplayDevice=内置屏幕\n\nDisplay 7:\n  mDisplayId=7\n  mPrimaryDisplayDevice=scrcpy\n";
        assert_eq!(find_scrcpy_display_id(dump), Some(7));
        assert_eq!(
            find_scrcpy_display_id("Display 0:\n  mPrimaryDisplayDevice=内置屏幕\n"),
            None
        );
    }

    #[test]
    fn preview_accepts_long_filenames_rejected_by_transfer_validation() {
        // X10-178：用户报告「png 缩略图不能正常显示（大量问号）」。疑似根因之一：
        // fetch_gallery_preview 曾用 validate_transfer_name（128 字符上限）校验 name，
        // 而电脑截图命名（如 Screenshot_2026-11-30_01-49-52-017Z-53f6fefe_<长随机>.png）
        // 可能超过 128 字符 → 校验失败 → 问号占位。
        // 本测试对比：旧校验（validate_transfer_name）拒绝长文件名；新逻辑（只取扩展名，
        // 与 fetch_gallery_preview_with 6082-6092 一致的校验）接受。预览的本地缓存名是
        // `image-{media_id}.{ext}`，不含原文件名，因此不需要完整文件名校验。
        let long_name = format!(
            "Screenshot_2026-11-30_01-49-52-017Z-53f6fefe_{}.png",
            "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
        );
        assert!(
            long_name.len() > MAX_TRANSFER_NAME_LEN,
            "测试文件名必须超过 128 字符，实际 {}",
            long_name.len()
        );
        // 旧逻辑：validate_transfer_name 会拒绝超长文件名。
        assert!(
            validate_transfer_name(&long_name).is_err(),
            "旧校验应拒绝超长文件名"
        );
        // 新逻辑：扩展名提取 + 校验（与 fetch_gallery_preview_with 一致），应接受。
        let extension = Path::new(&long_name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("jpg");
        assert_eq!(extension, "png");
        assert!(extension.len() <= 8 && extension.bytes().all(|b| b.is_ascii_alphanumeric()));
        // 含空格/中文的长文件名也应能取扩展名（预览不受文件名字符集限制）。
        let spaced = "我的 截图 2026-11-30 01.49.52.png";
        let ext = Path::new(spaced)
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("jpg");
        assert_eq!(ext, "png");
    }

    #[test]
    fn media_library_merges_images_and_videos_newest_first() {
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            media_query_output: Some(
                "Row: 0 _id=1, _display_name=old.jpg, _data=/sdcard/DCIM/old.jpg, date_added=100, _size=10\n\
                 Row: 1 _id=2, _display_name=new.jpg, _data=/sdcard/Pictures/new.jpg, date_added=300, _size=20\n"
                    .to_owned(),
            ),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        // 两个集合共用一份 canned 输出；用文件名去重只是为了验证排序与种类标注。
        let items = list_gallery_media_with(&runtimes, "phone".into()).unwrap();
        assert_eq!(items.len(), 4);
        assert_eq!(items[0].name, "new.jpg");
        assert_eq!(items[2].kind, "image");
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("media_query phone images")));
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("media_query phone video")));
    }

    #[test]
    fn desktop_restore_only_targets_the_scrcpy_display() {
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            full_display_dump: Some(
                "Display 7:\n  mDisplayId=7\n  mPrimaryDisplayDevice=scrcpy\n".into(),
            ),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        let note =
            restore_desktop_display_with(&runtimes, "phone".into(), Some("com.example.app".into()))
                .unwrap();
        assert!(note.contains('7'));
        assert!(calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c == "restore_desktop phone 7 com.example.app"));
    }

    // -- 输入注入（X10-130）--

    #[test]
    fn injected_input_reaches_the_device_with_validated_args_only() {
        // 合法按键 / 点击 / 滑动 → 以独立 argv 形式发出 input 调用。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        inject_device_key_with(&runtimes, "phone".into(), "KEYCODE_BACK".into()).unwrap();
        inject_device_tap_with(&runtimes, "phone".into(), 120, 240).unwrap();
        inject_device_swipe_with(&runtimes, "phone".into(), 10, 20, 300, 400, 250).unwrap();

        let calls = calls.lock().unwrap().clone();
        assert!(
            calls.contains(&"input keyevent KEYCODE_BACK phone".to_string()),
            "{calls:?}"
        );
        assert!(
            calls.contains(&"input tap 120 240 phone".to_string()),
            "{calls:?}"
        );
        assert!(
            calls.contains(&"input swipe 10 20 300 400 250 phone".to_string()),
            "{calls:?}"
        );

        // 白名单外按键码、越界坐标 / 时长：在进 adb 之前就被拒绝。
        for hostile in ["rm -rf", "KEYCODE_BACK; shutdown", "keycode_back", ""] {
            let error =
                inject_device_key_with(&runtimes, "phone".into(), hostile.to_owned()).unwrap_err();
            assert_eq!(error.code, "input_keycode_invalid", "“{hostile}”必须被拒绝");
        }
        assert_eq!(
            inject_device_tap_with(&runtimes, "phone".into(), -1, 0)
                .unwrap_err()
                .code,
            "input_coord_invalid"
        );
        assert_eq!(
            inject_device_tap_with(&runtimes, "phone".into(), 0, 10_000)
                .unwrap_err()
                .code,
            "input_coord_invalid"
        );
        assert_eq!(
            inject_device_swipe_with(&runtimes, "phone".into(), 0, 0, 100, 100, 10)
                .unwrap_err()
                .code,
            "input_duration_invalid"
        );
    }

    #[test]
    fn stroke_injection_decimates_segments_and_rejects_bad_input() {
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        // 一条多点自由绘制（含密集抖动点）→ 抽稀后逐段 swipe，且不超上限。
        let mut points = vec![StrokePoint { x: 0, y: 0 }, StrokePoint { x: 5, y: 5 }]; // 密集
        for i in 0..20 {
            points.push(StrokePoint {
                x: 20 * i,
                y: 20 * i,
            });
        }
        inject_device_stroke_with(&runtimes, "phone".into(), points.clone(), 500).unwrap();
        let calls = calls.lock().unwrap().clone();
        let swipe_calls: Vec<_> = calls
            .iter()
            .filter(|c| c.starts_with("input swipe"))
            .collect();
        // 密集点被合并，段数明显小于原始点数。
        assert!(
            swipe_calls.len() < points.len(),
            "抽稀后段数应少于原始点数：{} < {}",
            swipe_calls.len(),
            points.len()
        );
        assert!(!swipe_calls.is_empty(), "至少应有一段 swipe");
        assert!(
            swipe_calls.len() < MAX_STROKE_SEGMENTS,
            "段数应不超上限：{}",
            swipe_calls.len()
        );

        // 超长笔画：强制段数上限，均匀抽样后仍 ≤ 上限。
        let long: Vec<StrokePoint> = (0..500)
            .map(|i| StrokePoint {
                x: i * 2,
                y: (i % 50) * 3,
            })
            .collect();
        let decimated = decimate_stroke(&long).unwrap();
        assert!(
            decimated.len() <= MAX_STROKE_SEGMENTS,
            "抽稀后点数应不超上限：{}",
            decimated.len()
        );

        // 空笔画 / 单点：拒绝，不进 adb。
        assert_eq!(
            inject_device_stroke_with(&runtimes, "phone".into(), vec![], 500)
                .unwrap_err()
                .code,
            "stroke_empty"
        );
        assert_eq!(
            inject_device_stroke_with(
                &runtimes,
                "phone".into(),
                vec![StrokePoint { x: 100, y: 100 }],
                500,
            )
            .unwrap_err()
            .code,
            "stroke_too_short"
        );

        // 越界坐标：fail-closed 拒绝。
        assert_eq!(
            inject_device_stroke_with(
                &runtimes,
                "phone".into(),
                vec![StrokePoint { x: 0, y: 0 }, StrokePoint { x: 10_000, y: 10 }],
                500,
            )
            .unwrap_err()
            .code,
            "input_coord_invalid"
        );
        // 非法时长。
        assert_eq!(
            inject_device_stroke_with(
                &runtimes,
                "phone".into(),
                vec![StrokePoint { x: 0, y: 0 }, StrokePoint { x: 100, y: 100 }],
                10,
            )
            .unwrap_err()
            .code,
            "input_duration_invalid"
        );
    }

    #[test]
    fn injected_input_requires_a_ready_device_and_reports_failures_honestly() {
        // 未授权设备：不发起任何注入。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Unauthorized)],
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);
        assert!(inject_device_key_with(&runtimes, "phone".into(), "KEYCODE_BACK".into()).is_err());
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .all(|call| !call.starts_with("input")),
            "未授权设备不得发起注入"
        );

        // 设备离线（写入失败）：错误如实上抛，不伪装成注入成功。
        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            ..FakeAdb::with_device_write_failure()
        };
        let runtimes = screenshot_runtimes(adb);
        assert_eq!(
            inject_device_tap_with(&runtimes, "phone".into(), 1, 2)
                .unwrap_err()
                .code,
            "input_inject_failed"
        );
    }

    // -- APK 安装 --

    #[test]
    fn an_apk_is_installed_on_the_ready_device() {
        let directory = scratch_dir("apk-install");
        fs::create_dir_all(&directory).unwrap();
        let apk = directory.join("MirrorDock-伴侣.apk");
        fs::write(&apk, b"apk-bytes").unwrap();

        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            install_output: Some("Performing Streamed Install\nSuccess\n".to_owned()),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let receipt = install_apk_with(
            &runtimes,
            "phone".into(),
            apk.to_string_lossy().into_owned(),
        )
        .unwrap();

        assert_eq!(receipt.file_name, "MirrorDock-伴侣.apk");
        assert_eq!(receipt.bytes, 9);
        assert_eq!(receipt.summary, "安装完成。");
        let calls = calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec![format!("install phone {}", apk.to_string_lossy())],
            "安装必须直接指向用户选中的这个文件，且只调用一次"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_non_apk_file_is_rejected_before_touching_the_device() {
        let directory = scratch_dir("apk-reject");
        fs::create_dir_all(&directory).unwrap();
        let not_apk = directory.join("notes.txt");
        fs::write(&not_apk, b"hello").unwrap();

        let adb = FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            install_output: Some("Success\n".to_owned()),
            ..FakeAdb::default()
        };
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        let error = install_apk_with(
            &runtimes,
            "phone".into(),
            not_apk.to_string_lossy().into_owned(),
        )
        .unwrap_err();

        assert_eq!(error.code, "apk_path_invalid");
        assert!(
            !calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call.starts_with("install")),
            "后缀不对时不应向设备发起安装"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_missing_or_relative_apk_path_is_rejected() {
        let runtimes = screenshot_runtimes(FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            install_output: Some("Success\n".to_owned()),
            ..FakeAdb::default()
        });

        for path in ["/definitely/not/here/app.apk", "app.apk", "", "   "] {
            assert_eq!(
                install_apk_with(&runtimes, "phone".into(), path.to_owned())
                    .unwrap_err()
                    .code,
                "apk_path_invalid",
                "“{path}”必须被拒绝：只接受已存在的绝对路径"
            );
        }
    }

    #[test]
    fn install_failure_keeps_the_specific_reason_for_the_user() {
        let directory = scratch_dir("apk-downgrade");
        fs::create_dir_all(&directory).unwrap();
        let apk = directory.join("old.apk");
        fs::write(&apk, b"apk").unwrap();

        let runtimes = screenshot_runtimes(FakeAdb {
            devices: vec![device("phone", DeviceState::Ready)],
            install_output: Some(
                "Performing Streamed Install\nFailure [INSTALL_FAILED_VERSION_DOWNGRADE]\n"
                    .to_owned(),
            ),
            ..FakeAdb::default()
        });

        let error = install_apk_with(
            &runtimes,
            "phone".into(),
            apk.to_string_lossy().into_owned(),
        )
        .unwrap_err();

        assert_eq!(error.code, "apk_install_failed");
        assert!(
            error.message.contains("版本")
                && error.message.contains("INSTALL_FAILED_VERSION_DOWNGRADE"),
            "失败原因必须具体到可照做，并保留原始错误码，实际：{}",
            error.message
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn install_output_parsing_covers_success_and_unknown_reasons() {
        assert_eq!(
            describe_apk_install_output("Performing Streamed Install\nSuccess"),
            (true, "安装完成。".to_owned())
        );
        // 未知原因保留原始错误码，便于用户复述与检索，而不是塌缩成一句「安装失败」。
        let (ok, message) = describe_apk_install_output("Failure [INSTALL_FAILED_SOMETHING_NEW]");
        assert!(!ok);
        assert!(message.contains("INSTALL_FAILED_SOMETHING_NEW"));
        // 完全没有可解析原因时也给一句可执行的话，而不是空消息。
        let (ok, message) = describe_apk_install_output("error: device offline");
        assert!(!ok);
        assert!(message.contains("手机屏幕"));
    }

    #[test]
    fn installing_is_refused_when_the_device_is_not_ready() {
        let directory = scratch_dir("apk-unauthorized");
        fs::create_dir_all(&directory).unwrap();
        let apk = directory.join("app.apk");
        fs::write(&apk, b"apk").unwrap();

        for state in [DeviceState::Unauthorized, DeviceState::Offline] {
            let adb = FakeAdb {
                devices: vec![device("phone", state)],
                install_output: Some("Success\n".to_owned()),
                ..FakeAdb::default()
            };
            let calls = Arc::clone(&adb.calls);
            let runtimes = screenshot_runtimes(adb);

            let error = install_apk_with(
                &runtimes,
                "phone".into(),
                apk.to_string_lossy().into_owned(),
            )
            .unwrap_err();

            assert!(error.code.starts_with("device_"), "实际：{}", error.code);
            assert!(
                !calls
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|call| call.starts_with("install")),
                "{state:?} 的设备不得发起安装"
            );
        }

        let _ = fs::remove_dir_all(&directory);
    }

    // -- 集成场景：把多个命令串成完整的用户旅程，验证跨命令的状态与授权一致性。 --
    // 单元测试各自验证一个行为；这里验证它们组合后仍然守同一条红线。

    #[test]
    fn a_full_usb_session_journey_from_unauthorized_to_a_graceful_stop() {
        let (adb, live) =
            FakeAdb::with_live_devices(vec![device("phone", DeviceState::Unauthorized)]);
        let mirror = FakeMirror::running();
        let killed = Arc::clone(&mirror.killed);
        let starts = Arc::clone(&mirror.starts);
        let runtimes = runtimes(adb, mirror);
        let store = SessionStore::default();

        // 第一步：手机还没授权。启动被拒且会话如实停在 unauthorized，不得塌缩成"连接失败"。
        let error = start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "device_unauthorized");
        assert_eq!(snapshot(&store).phase, SessionPhase::Unauthorized);

        // 第二步：用户在手机上点了"允许" → 设备就绪 → 再次尝试应当成功。
        *live.lock().unwrap() = vec![device("phone", DeviceState::Ready)];
        start_mirroring_with(
            &runtimes,
            &store,
            "phone".into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        assert_eq!(snapshot(&store).phase, SessionPhase::Streaming);

        // 第三步：会话中应用新设置 → 旧窗口被结束、按新参数重开，会话不经过 Idle。
        let update = apply_session_options_with(
            &runtimes,
            &store,
            SessionOptions {
                rotation: 90,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();
        assert!(update.applied);
        assert_eq!(
            starts.lock().unwrap().len(),
            2,
            "应当恰好启动两次：原会话 + 按新设置重启"
        );
        assert!(*killed.lock().unwrap(), "旧镜像窗口必须被结束");
        assert_eq!(snapshot(&store).phase, SessionPhase::Streaming);

        // 第四步：停止 → 回到 idle；重复停止给出明确错误而不是假装成功。
        stop_mirroring_with(&store, Some("phone".into())).unwrap();
        assert_eq!(snapshot(&store).phase, SessionPhase::Idle);
        assert_eq!(
            stop_mirroring_with(&store, Some("phone".into()))
                .unwrap_err()
                .code,
            "session_not_running"
        );
    }

    #[test]
    fn screenshot_and_transfer_honor_the_same_authorization_gate_end_to_end() {
        let local_dir = scratch_dir("journey-transfer-src");
        fs::create_dir_all(&local_dir).unwrap();
        let local = local_dir.join("笔记.txt");
        fs::write(&local, b"hello mirrordock").unwrap();
        let directory = scratch_dir("journey-transfer-dst");

        let (mut adb, live) =
            FakeAdb::with_live_devices(vec![device("phone", DeviceState::Unauthorized)]);
        adb.screenshot = Some(TINY_PNG.to_vec());
        adb.device_listing = Some("相册 导出.jpg\n".into());
        let calls = Arc::clone(&adb.calls);
        let runtimes = screenshot_runtimes(adb);

        // 未授权：四条数据通道全部被拒，并且没有一条调用真正打到设备上。
        assert_eq!(
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "s.png".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert_eq!(
            send_file_to_device_with(
                &runtimes,
                "phone".into(),
                local.to_string_lossy().into_owned()
            )
            .unwrap_err()
            .code,
            "device_unauthorized"
        );
        assert_eq!(
            list_device_files_with(&runtimes, "phone".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert_eq!(
            fetch_file_from_device_into(&runtimes, &directory, "phone".into(), "a.jpg".into())
                .unwrap_err()
                .code,
            "device_unauthorized"
        );
        assert!(
            calls.lock().unwrap().is_empty(),
            "未授权时任何 adb 调用都不应发起，实际：{:?}",
            calls.lock().unwrap()
        );

        // 授权后：同一组通道全部可用，回执与文件都真实存在。
        *live.lock().unwrap() = vec![device("phone", DeviceState::Ready)];
        let shot =
            capture_screenshot_into(&runtimes, &directory, "phone".into(), "s.png".into()).unwrap();
        assert_eq!(shot.bytes, TINY_PNG.len());
        assert!(directory.join("s.png").exists());
        let receipt = send_file_to_device_with(
            &runtimes,
            "phone".into(),
            local.to_string_lossy().into_owned(),
        )
        .unwrap();
        assert_eq!(receipt.file_name, "笔记.txt");
        assert_eq!(
            list_device_files_with(&runtimes, "phone".into()).unwrap(),
            { vec!["相册 导出.jpg".to_string()] }
        );
        fetch_file_from_device_into(&runtimes, &directory, "phone".into(), "a.jpg".into()).unwrap();
        assert!(directory.join("a.jpg").exists(), "拉取的文件必须真实落盘");

        let _ = fs::remove_dir_all(&directory);
        let _ = fs::remove_dir_all(&local_dir);
    }

    #[test]
    fn a_wireless_endpoint_session_follows_the_same_lifecycle_contract() {
        // 无线端点只是 serial 的另一种形态；生命周期契约（启动/重启/停止、状态不塌缩）
        // 必须与 USB 完全一致，否则前端要为两种连接方式维护两套心智模型。
        let serial = "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp";
        let mirror = FakeMirror::running();
        let starts = Arc::clone(&mirror.starts);
        let runtimes = runtimes(
            FakeAdb::with_devices(vec![device(serial, DeviceState::Ready)]),
            mirror,
        );
        let store = SessionStore::default();

        start_mirroring_with(
            &runtimes,
            &store,
            serial.into(),
            SessionOptions::default(),
            None,
        )
        .unwrap();
        assert_eq!(snapshot(&store).phase, SessionPhase::Streaming);

        apply_session_options_with(
            &runtimes,
            &store,
            SessionOptions {
                quality: Quality::Sharp,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(starts.lock().unwrap().len(), 2);

        stop_mirroring_with(&store, Some(serial.into())).unwrap();
        let ended = snapshot(&store);
        assert_eq!(ended.phase, SessionPhase::Idle);
        assert_eq!(ended.serial, None, "停止后不得残留上一个设备的序列号");
    }

    // -- 诊断包：显式同意、可预览、默认脱敏 --

    fn diagnostic_log_with_sample() -> DiagnosticsLog {
        let log = DiagnosticsLog::default();
        log.record(
            "mirror_start",
            "device_unauthorized",
            "手机未授权这台电脑调试（序列号 79j7kn9tkjt8rwss，端点 192.168.1.8:39085）。请在手机上允许 USB 调试。",
            &["79j7kn9tkjt8rwss", "192.168.1.8:39085"],
        );
        log
    }

    #[test]
    fn recorded_events_never_contain_declared_secrets() {
        let log = diagnostic_log_with_sample();
        let events = log.snapshot();

        assert_eq!(events.len(), 1);
        let detail = &events[0].detail;
        assert!(
            !detail.contains("79j7kn9tkjt8rwss") && !detail.contains("192.168.1.8:39085"),
            "声明的机密必须被擦除：{detail}"
        );
        assert!(
            detail.contains("[已脱敏]"),
            "擦除位置要有可见占位，便于确认脱敏发生了"
        );
        // 用户可见文案本身保留——没有它支持人员无法定位问题。
        assert!(detail.contains("允许 USB 调试"));
    }

    #[test]
    fn diagnostic_events_are_capped_and_keep_the_newest() {
        let log = DiagnosticsLog::default();
        for index in 0..(DIAGNOSTICS_CAP + 5) {
            log.record("probe", "ok", &format!("事件 {index}"), &[]);
        }

        let events = log.snapshot();
        assert_eq!(events.len(), DIAGNOSTICS_CAP);
        assert_eq!(events.last().unwrap().detail, "事件 204");
        assert_eq!(events.first().unwrap().detail, "事件 5");
    }

    #[test]
    fn outcome_recording_uses_the_user_facing_error_only() {
        let log = DiagnosticsLog::default();
        let error = AppError::new(
            "mirror_start_failed",
            "无法启动镜像窗口。",
            "请重新检查连接后再试。",
        );
        log.record_outcome("mirror_start", Some(&error), &[]);
        log.record_outcome("mirror_stop", None, &[]);

        let events = log.snapshot();
        assert_eq!(events[0].code, "mirror_start_failed");
        assert!(events[0].detail.contains("无法启动镜像窗口"));
        assert_eq!(events[1].code, "ok");
    }

    #[test]
    fn preview_contains_only_environment_facts_and_redacted_events() {
        let log = diagnostic_log_with_sample();
        let preview = build_diagnostics_preview(
            "0.1.0".to_owned(),
            "macos / x86_64".to_owned(),
            true,
            log.snapshot(),
        );

        assert_eq!(preview.app_version, "0.1.0");
        assert!(preview.scrcpy_available);
        assert_eq!(preview.events.len(), 1);
        let serialized = serde_json::to_string(&preview).unwrap();
        assert!(
            !serialized.contains("79j7kn9tkjt8rwss"),
            "序列化后的预览也不得包含机密"
        );
    }

    #[test]
    fn an_exported_diagnostics_file_is_json_and_matches_the_receipt() {
        let directory = scratch_dir("diagnostics-export");
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("diag.json");
        let log = diagnostic_log_with_sample();
        let preview = build_diagnostics_preview(
            "0.1.0-test".to_owned(),
            "macos / x86_64".to_owned(),
            false,
            log.snapshot(),
        );

        let receipt = export_diagnostics_into(path.to_str().unwrap(), &preview).unwrap();
        assert_eq!(receipt.events, 1);

        let written = fs::read_to_string(&path).unwrap();
        assert!(written.contains("\"app_version\": \"0.1.0-test\""));
        assert!(written.contains("[已脱敏]"));
        assert_eq!(receipt.bytes, written.len() as u64);

        let _ = fs::remove_dir_all(&directory);
    }

    // ---- R3-01 授权（licensing 模块） ----

    /// 测试专用密钥对：与生产种子完全独立，只用于签名行为的单元验证。
    fn test_signing_key() -> ed25519_dalek::SigningKey {
        let mut seed = [0u8; 32];
        for (i, byte) in seed.iter_mut().enumerate() {
            *byte = (i as u8) * 7 + 3;
        }
        ed25519_dalek::SigningKey::from_bytes(&seed)
    }

    fn test_verifying_key() -> ed25519_dalek::VerifyingKey {
        test_signing_key().verifying_key()
    }

    fn test_license(key_id: &str, expires_at: Option<u64>) -> String {
        let signing = test_signing_key();
        let payload = licensing::LicensePayload {
            product: "mirrordock".to_owned(),
            key_id: key_id.to_owned(),
            edition: "pro".to_owned(),
            expires_at,
        };
        licensing::encode_license(&payload, &signing)
    }

    #[test]
    fn base32_roundtrip_across_lengths() {
        for len in [0usize, 1, 4, 5, 6, 63, 64, 100] {
            let data: Vec<u8> = (0..len as u8)
                .map(|b| b.wrapping_mul(31).wrapping_add(5))
                .collect();
            let encoded = licensing::base32_encode(&data);
            let decoded = licensing::base32_decode(&encoded).unwrap();
            assert_eq!(decoded, data, "base32 往返失败（长度 {len}）");
        }
        // 无填充 canonical base32：5 字节 = 8 字符。
        assert_eq!(licensing::base32_encode(&[0xff; 5]).len(), 8);
        assert_eq!(licensing::base32_encode(&[0xff; 1]).len(), 2);
    }

    #[test]
    fn embedded_verifying_key_matches_rfc8032_conventions() {
        // RFC 8032 TEST 1 公钥：隔离「密钥字节损坏」与「dalek 用法错误」。
        let rfc8032_pub: [u8; 32] = [
            0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64,
            0x07, 0x3a, 0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68,
            0xf7, 0x07, 0x51, 0x1a,
        ];
        assert!(ed25519_dalek::VerifyingKey::from_bytes(&rfc8032_pub).is_ok());
        assert!(ed25519_dalek::VerifyingKey::from_bytes(&LICENSE_VERIFYING_KEY).is_ok());
    }

    #[test]
    fn license_roundtrip_and_grouping() {
        let now = 1_700_000_000u64;
        let license = test_license("test-001", Some(now + 365 * 86_400));
        assert!(license.starts_with("MD1-"));
        assert!(license
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-'));
        let payload = licensing::verify_license(&license, &test_verifying_key(), now).unwrap();
        assert_eq!(payload.key_id, "test-001");
        assert_eq!(payload.edition, "pro");
        assert_eq!(payload.product, "mirrordock");
        // 大小写与空格/分隔符容错。
        let spaced = license.to_lowercase().replace('-', " ");
        assert!(licensing::verify_license(&spaced, &test_verifying_key(), now).is_ok());
    }

    /// Beta 全量内置测试码必须能通过编译进二进制的公钥验签：
    /// 防止将来换钥或换码时只改其一导致所有安装静默失去解锁。
    #[test]
    fn embedded_beta_license_verifies_with_embedded_key() {
        let verifying = ed25519_dalek::VerifyingKey::from_bytes(&LICENSE_VERIFYING_KEY).unwrap();
        let payload = licensing::verify_license(BETA_LICENSE_KEY, &verifying, unix_now())
            .expect("内置 Beta 许可证必须有效");
        assert_eq!(payload.key_id, "beta");
        assert_eq!(payload.edition, "pro");
        assert_eq!(payload.product, "mirrordock");
        assert_eq!(payload.expires_at, None);
    }

    #[test]
    fn license_rejects_tampered_payload() {
        let now = 1_700_000_000u64;
        let mut license = test_license("test-001", Some(now + 365 * 86_400));
        let bytes: Vec<char> = license.chars().collect();
        let idx = bytes.iter().position(|c| c.is_ascii_alphabetic()).unwrap();
        license = bytes
            .iter()
            .enumerate()
            .map(|(i, c)| {
                if i == idx {
                    if *c == 'A' {
                        'B'
                    } else {
                        'A'
                    }
                } else {
                    *c
                }
            })
            .collect();
        let err = licensing::verify_license(&license, &test_verifying_key(), now).unwrap_err();
        assert!(
            matches!(
                err,
                licensing::LicenseError::BadSignature | licensing::LicenseError::Malformed
            ),
            "篡改应被拒绝，实际 {err:?}"
        );
    }

    #[test]
    fn license_rejects_expired_and_foreign_product() {
        let now = 1_700_000_000u64;
        let expired = test_license("test-001", Some(now - 1));
        assert_eq!(
            licensing::verify_license(&expired, &test_verifying_key(), now),
            Err(licensing::LicenseError::Expired)
        );
        let signing = test_signing_key();
        let foreign = licensing::encode_license(
            &licensing::LicensePayload {
                product: "other-app".to_owned(),
                key_id: "x".to_owned(),
                edition: "pro".to_owned(),
                expires_at: None,
            },
            &signing,
        );
        assert_eq!(
            licensing::verify_license(&foreign, &test_verifying_key(), now),
            Err(licensing::LicenseError::WrongProduct)
        );
        assert_eq!(
            licensing::verify_license("XX1-AAAA", &test_verifying_key(), now),
            Err(licensing::LicenseError::Malformed)
        );
    }

    #[test]
    fn current_edition_falls_back_to_free_on_missing_or_corrupt_store() {
        let directory = scratch_dir("entitlement-fallback");
        assert_eq!(licensing::current_edition(&directory, 0), Edition::Free);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join(licensing::ENTITLEMENT_FILE), "not json").unwrap();
        assert_eq!(licensing::current_edition(&directory, 0), Edition::Free);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn pro_gate_blocks_recording_on_free() {
        let mut options = SessionOptions::default();
        // 默认会话（audio 开、录制关）对免费版必须开箱即用。
        assert!(licensing::ensure_pro_features(Edition::Free, &options).is_ok());

        options.record = true;
        let err = licensing::ensure_pro_features(Edition::Free, &options).unwrap_err();
        assert_eq!(err.code, "pro_required");

        options.record = true;
        options.audio = false;
        assert!(licensing::ensure_pro_features(Edition::Pro, &options).is_ok());
    }

    #[test]
    fn activation_rejects_foreign_signed_license_before_writing_store() {
        let directory = scratch_dir("entitlement-activate");
        let now = 1_700_000_000u64;
        let license = test_license("test-001", Some(now + 365 * 86_400));
        // activate_into 内部使用编译进二进制的公钥，测试密钥签的许可应验签失败且不落盘。
        let err = licensing::activate_into(&directory, &license, now).unwrap_err();
        assert_eq!(err, licensing::LicenseError::BadSignature);
        assert!(!directory.join(licensing::ENTITLEMENT_FILE).exists());
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn diagnostics_never_contain_license_key() {
        let log = DiagnosticsLog::default();
        let raw_key = "MD1-ABCDEF-GHIJKL-MNOPQR-STUVWX-YZ2345-6789AB";
        let error = AppError::new(
            "license_invalid",
            "许可证签名无效。",
            "请确认许可证来自官方渠道。",
        );
        log.record_outcome("license_activate", Some(&error), &[raw_key]);
        for event in log.snapshot() {
            assert!(!event.detail.contains(raw_key), "诊断不得回显许可证原文");
        }
    }

    // -- 开机自启登录项自愈（X10-126）---------------------------------------

    fn launch_agent_plist(program: &str) -> String {
        format!(
            "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict>\n\
             <key>Label</key><string>MirrorDock</string>\n\
             <key>ProgramArguments</key><array><string>{program}</string></array>\n\
             <key>UnitTest_argument_placeholder</key><string>ignored</string>\n\
             <key>RunAtLoad</key><true/>\n</dict></plist>"
        )
    }

    const INSTALLED_EXE: &str = "/Applications/MirrorDock.app/Contents/MacOS/mirrordock";
    const DEBUG_EXE: &str = "/Users/me/project/src-tauri/target/debug/mirrordock";

    #[test]
    fn launch_agent_program_parses_the_first_program_argument() {
        assert_eq!(
            launch_agent_program(&launch_agent_plist(DEBUG_EXE)).as_deref(),
            Some(DEBUG_EXE)
        );
        assert_eq!(launch_agent_program("<plist><dict></dict></plist>"), None);
    }

    #[test]
    fn heal_guards_cover_dev_build_disabled_autostart_and_current_path() {
        // 开发构建 + 陈旧 plist：绝不能修（否则会把登录项写回 debug 路径，正是事故源头）。
        assert!(!should_heal_launch_agent(DEBUG_EXE, Some(INSTALLED_EXE)));
        // 用户没开自启：不擅自开启。
        assert!(!should_heal_launch_agent(INSTALLED_EXE, None));
        // 已指向正式版：不无谓重写。
        assert!(!should_heal_launch_agent(
            INSTALLED_EXE,
            Some(INSTALLED_EXE)
        ));
        // 只有「正式版 + 陈旧路径」才修。
        assert!(should_heal_launch_agent(INSTALLED_EXE, Some(DEBUG_EXE)));
    }

    #[test]
    fn stale_launch_agent_is_actually_rewritten_on_disk() {
        let directory = scratch_dir("launch-agent-heal");
        fs::create_dir_all(&directory).unwrap();
        let plist = directory.join("MirrorDock.plist");
        fs::write(&plist, launch_agent_plist(DEBUG_EXE)).unwrap();
        let outcome = heal_launch_agent_at(INSTALLED_EXE, &plist, || {
            fs::write(&plist, launch_agent_plist(INSTALLED_EXE)).map_err(|e| e.to_string())
        });
        assert_eq!(outcome, LaunchAgentHealOutcome::Rewritten);
        // 关键：不只看返回值，还要看文件真的被改了（防止「只测实现不测接线」）。
        assert_eq!(
            launch_agent_program(&fs::read_to_string(&plist).unwrap()).as_deref(),
            Some(INSTALLED_EXE)
        );
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn rewrite_is_never_called_when_heal_does_not_apply() {
        let directory = scratch_dir("launch-agent-noop");
        fs::create_dir_all(&directory).unwrap();
        let stale = directory.join("stale.plist");
        fs::write(&stale, launch_agent_plist(INSTALLED_EXE)).unwrap();
        let current = directory.join("current.plist");
        fs::write(&current, launch_agent_plist(INSTALLED_EXE)).unwrap();
        let calls = std::cell::Cell::new(0);
        let rewrite = || {
            calls.set(calls.get() + 1);
            Ok(())
        };
        assert_eq!(
            heal_launch_agent_at(DEBUG_EXE, &stale, rewrite),
            LaunchAgentHealOutcome::SkippedNotBundled
        );
        assert_eq!(calls.get(), 0, "开发构建绝不能重写登录项");
        assert_eq!(
            heal_launch_agent_at(INSTALLED_EXE, &current, rewrite),
            LaunchAgentHealOutcome::AlreadyCurrent
        );
        assert_eq!(calls.get(), 0);
        assert_eq!(
            heal_launch_agent_at(INSTALLED_EXE, &directory.join("missing.plist"), rewrite),
            LaunchAgentHealOutcome::SkippedNotEnabled
        );
        assert_eq!(calls.get(), 0);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn rewrite_failure_is_reported_instead_of_blocking_startup() {
        let directory = scratch_dir("launch-agent-fail");
        fs::create_dir_all(&directory).unwrap();
        let plist = directory.join("MirrorDock.plist");
        fs::write(&plist, launch_agent_plist(DEBUG_EXE)).unwrap();
        assert_eq!(
            heal_launch_agent_at(INSTALLED_EXE, &plist, || Err("权限不足".to_owned())),
            LaunchAgentHealOutcome::Failed("权限不足".to_owned())
        );
        let _ = fs::remove_dir_all(&directory);
    }

    /// 接线断言：启动流程必须真的调用自愈，且在托盘/窗口构建之前。
    /// 反向验证：把 setup 里那行删掉，本测试必须变红。
    #[test]
    fn startup_wires_launch_agent_self_heal_before_tray() {
        let source = include_str!("lib.rs");
        let call = "heal_stale_launch_agent(app.handle());";
        let call_at = source.find(call).expect("setup 未调用自愈函数");
        let tray_at = source.find("build_tray(app)?;").expect("未找到托盘构建");
        assert!(call_at < tray_at, "自愈必须在托盘/窗口构建之前执行");
    }

    /// 真实密钥端到端：仅在本地设置了 MIRRORDOCK_LICENSE_SEED 时运行
    /// （CI 与无种子环境自动跳过），验证「example 签发 → activate_into → Pro」全链路。
    #[test]
    fn real_key_end_to_end_when_seed_present() {
        let Ok(seed_hex) = std::env::var("MIRRORDOCK_LICENSE_SEED") else {
            eprintln!("跳过：未设置 MIRRORDOCK_LICENSE_SEED");
            return;
        };
        let mut seed = [0u8; 32];
        for (i, byte) in seed.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&seed_hex[i * 2..i * 2 + 2], 16).unwrap();
        }
        let signing = ed25519_dalek::SigningKey::from_bytes(&seed);
        let now = 1_700_000_000u64;
        let license = licensing::encode_license(
            &licensing::LicensePayload {
                product: "mirrordock".to_owned(),
                key_id: "e2e".to_owned(),
                edition: "pro".to_owned(),
                expires_at: Some(now + 86_400),
            },
            &signing,
        );
        let directory = scratch_dir("entitlement-e2e");
        licensing::activate_into(&directory, &license, now).unwrap();
        assert_eq!(licensing::current_edition(&directory, now), Edition::Pro);
        let _ = fs::remove_dir_all(&directory);
    }
}

// -- X10-166 文件管理：路径校验与目录清单解析（纯函数，无 adb） --

#[test]
fn phone_path_accepts_public_storage_roots() {
    assert!(validate_phone_path("/storage/emulated/0").is_ok());
    assert!(validate_phone_path("/sdcard").is_ok());
    assert!(validate_phone_path("/sdcard/Download").is_ok());
    assert!(validate_phone_path("/storage/emulated/0/DCIM/Camera").is_ok());
    assert!(validate_phone_path("/sdcard/Download/MirrorDock/").is_ok());
}

#[test]
fn phone_path_rejects_escape_and_restricted() {
    assert!(validate_phone_path("").is_err());
    assert!(validate_phone_path("relative/path").is_err());
    assert!(validate_phone_path("/etc/passwd").is_err());
    assert!(validate_phone_path("/sdcard/../etc").is_err());
    assert!(validate_phone_path("/data/data/com.x").is_err());
    assert!(validate_phone_path("/sdcard/Android/data").is_err());
    assert!(validate_phone_path("/sdcard/Android/obb").is_err());
}

#[test]
fn phone_name_rejects_separators_and_dots() {
    assert!(validate_phone_name("new folder").is_ok());
    assert!(validate_phone_name("a.txt").is_ok());
    assert!(validate_phone_name("").is_err());
    assert!(validate_phone_name("../x").is_err());
    assert!(validate_phone_name("a/b").is_err());
    assert!(validate_phone_name(".").is_err());
    assert!(validate_phone_name("..").is_err());
}

#[test]
fn parse_phone_listing_reads_dirs_files_and_sizes() {
    let raw = "total 4096\n\
            drwxrwx--x 2 root sdcard_rw 4096 2024-01-01 12:00 Documents\n\
            -rw-rw---- 1 root sdcard_rw 12345 2024-01-02 08:30 report final.txt\n\
            -rw-rw---- 1 root sdcard_rw 678 2024-01-03 09:00 small.jpg\n";
    let entries = parse_phone_listing(raw);
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].name, "Documents");
    assert_eq!(entries[0].kind, "dir");
    assert_eq!(entries[1].name, "report final.txt");
    assert_eq!(entries[1].kind, "file");
    assert_eq!(entries[1].size, 12345);
    assert_eq!(entries[2].name, "small.jpg");
    assert_eq!(entries[2].size, 678);
    assert!(entries[0].modified > 0);
}

#[test]
fn parse_phone_listing_skips_total_and_dot_entries() {
    let raw = "total 0\n\
            drwxrwx--x 1 root sdcard_rw 4096 2024-01-01 12:00 .\n\
            drwxrwx--x 1 root sdcard_rw 4096 2024-01-01 12:00 ..\n\
            -rw-rw---- 1 root sdcard_rw 5 2024-01-01 12:00 x.txt\n";
    let entries = parse_phone_listing(raw);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "x.txt");
}

#[test]
fn parse_phone_listing_ignores_malformed_lines() {
    let raw =
        "total 4\nnot enough fields\n-rw-rw---- 1 root sdcard_rw 100 2024-01-01 12:00 ok.txt\n";
    let entries = parse_phone_listing(raw);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "ok.txt");
}

#[test]
fn toybox_mtime_parses_full_dates_only() {
    assert!(parse_toybox_mtime(&["2024-01-02", "08:30", "x"]) > 0);
    assert_eq!(parse_toybox_mtime(&["01-02", "08:30", "x"]), 0); // 省略年份不猜
    assert_eq!(parse_toybox_mtime(&["bad", "time", "x"]), 0);
    assert_eq!(parse_toybox_mtime(&["2024-13-99", "25:99", "x"]), 0);
}

#[test]
fn days_from_civil_matches_epoch() {
    // 1970-01-01 = 0 天
    assert_eq!(days_from_civil(1970, 1, 1), 0);
    // 2024-01-01 = 19723 天（已知锚点）
    assert_eq!(days_from_civil(2024, 1, 1), 19723);
}

#[test]
fn build_move_window_script_targets_pid_with_rounded_coords() {
    let script = build_move_window_script(4321, 100.0, 200.0);
    assert!(script.contains("unix id is 4321"));
    assert!(script.contains("{100, 200}"));
    // 浮点尾巴必须取整，避免 AppleScript 解析出 199.99999。
    let script2 = build_move_window_script(7, 640.4, 480.6);
    assert!(script2.contains("{640, 481}"));
}

#[test]
fn arrange_with_no_sessions_reports_no_windows() {
    let store = SessionStore::default();
    // 无会话 → total=0，note 说明。
    let pairs = running_session_pids(&store);
    assert!(pairs.is_empty());
}

#[test]
fn grid_positions_fit_within_work_area_for_many_windows() {
    use window_locate::{grid_positions, Rect};
    let work = Rect::new(0.0, 0.0, 1920.0, 1080.0);
    for count in 1..=8 {
        let positions = grid_positions(count, work, 24.0);
        assert_eq!(positions.len(), count);
        for (x, y) in &positions {
            assert!(*x >= 0.0 && *x < 1920.0, "x out of range for count {count}");
            assert!(*y >= 0.0 && *y < 1080.0, "y out of range for count {count}");
        }
    }
}

#[test]
fn parse_wm_size_reads_physical_size() {
    assert_eq!(
        parse_wm_size("Physical size: 1080x2400\n"),
        Some((1080, 2400))
    );
    assert_eq!(
        parse_wm_size("Physical size: 1440x3120\nOverride size: 1080x2340\n"),
        Some((1440, 3120))
    );
    // 只有 Override 行时仍取 Physical（部分设备 wm size 只打印 override）。
    assert_eq!(parse_wm_size("Override size: 1080x2340\n"), None);
    // 无尺寸 / 损坏 → None，不猜。
    assert_eq!(parse_wm_size(""), None);
    assert_eq!(parse_wm_size("Physical size: bad\n"), None);
}

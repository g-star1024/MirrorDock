//! 阶段2：OS 级窗口定位基础设施（X10-189）。
//!
//! 镜像窗口是 scrcpy 自己创建的 SDL2 **原生窗口**，不是 Tauri 管理的窗口。演示增强
//! （激光笔 / 白板标注 / 多屏排版）需要在该窗口之上叠加一层 Tauri 透明 overlay，
//! 为此必须能：
//!  - 枚举屏幕上所有窗口并读取几何（macOS: `CGWindowListCopyWindowInfo`）；
//!  - 按「运行中镜像进程的 PID」过滤出属于本应用镜像会话的窗口；
//!  - 计算多窗口网格布局（多屏排版）；
//!  - 把 overlay 局部坐标映射到设备像素坐标（白板/激光笔注入）。
//!
//! **平台策略**（X10-194 三平台齐备，行为验证面各不相同）：
//! - **macOS**：`CGWindowListCopyWindowInfo` 原生实现（已在本机真实枚举验证）；
//!   移动窗口走 `System Events`（osascript，需「辅助功能」权限，lib.rs）。
//! - **Windows**：user32 `EnumWindows`/`GetWindowRect`/`SetWindowPos`（windows-sys
//!   0.59，类型检查已本地 `cargo check --target x86_64-pc-windows-msvc` 验证；
//!   **运行时行为需 Windows 真机**）。坐标为物理像素（DPI-aware 进程）；进程名
//!   不额外拉取（过滤只按 PID，owner_name 留空）。
//! - **Linux**：`xdotool` 命令行（运行时依赖，未安装则 fail-closed 返回空 +
//!   排版给明确提示；Wayland 下 xdotool 仅对 XWayland 窗口有效，如实标注）。
//!   输出解析是纯函数（CI 的 ubuntu job 真跑单测）。
//!
//! **真实状态原则**：overlay 几何跟踪、窗口移动、坐标注入均需各平台真机
//! 验证，交付时如实标注「待真机验收」，不伪造 ✅。这里交付的是**可在本机
//! 自动化验证的纯逻辑**（网格布局、坐标映射、PID 过滤、xdotool 输出解析）与
//! **可编译的三平台枚举实现**。

use serde::{Deserialize, Serialize};

/// 屏幕上某窗口的几何（逻辑坐标，与屏幕坐标一致，原点左上）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width: width.max(0.0),
            height: height.max(0.0),
        }
    }
}

/// OS 层枚举到的一个窗口。
#[derive(Debug, Clone, Serialize)]
pub struct OsWindow {
    /// macOS 为 CGWindowNumber；Linux 为 xdotool 窗口 id；Windows 无稳定等价物
    /// （定位/过滤走 owner_pid + bounds），如实置 0。
    pub window_id: u32,
    /// 拥有该窗口的进程 PID。
    pub owner_pid: u32,
    pub owner_name: String,
    pub title: String,
    pub bounds: Rect,
    pub on_screen: bool,
}

/// 枚举当前屏幕上所有窗口。
///
/// macOS 用 `CGWindowListCopyWindowInfo`；Windows 用 `EnumWindows`（仅可见窗口）；
/// Linux 用 `xdotool`（未安装返回空，fail-closed）。
pub fn list_all_windows() -> Vec<OsWindow> {
    #[cfg(target_os = "macos")]
    {
        imp::list_all_windows()
    }
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        imp::list_all_windows()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Vec::new()
    }
}

/// 主显示器工作区（逻辑坐标）。无法读取时返回 `None`。
///
/// 用于多屏排版的网格基准（把镜像窗口排进主屏可见区）。macOS 用
/// `CGDisplay::main().bounds()`；Windows 用 `GetSystemMetrics(SM_CXSCREEN)`；
/// Linux 用 `xdotool getdisplaygeometry`。
pub fn primary_display_bounds() -> Option<Rect> {
    #[cfg(target_os = "macos")]
    {
        use core_graphics::display::CGDisplay;
        let bounds = CGDisplay::main().bounds();
        Some(Rect::new(
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.width,
            bounds.size.height,
        ))
    }
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        imp::primary_display_bounds()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        None
    }
}

/// 把某进程的第一个可见窗口移到 `(x, y)`（多屏排版；保持窗口尺寸不变）。
///
/// macOS 在 lib.rs 走 osascript（需「辅助功能」权限）；Windows 走 `SetWindowPos`；
/// Linux 走 `xdotool windowmove`。失败返回面向用户的原因。
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub fn move_window_to(pid: u32, x: f64, y: f64) -> Result<(), String> {
    imp::move_window_to(pid, x, y)
}

/// 将指定进程的第一个可见窗口置前。macOS 需要辅助功能权限；Linux 仅在
/// X11/xdotool 可控制的窗口上可靠；Windows 使用 SetForegroundWindow。
pub fn focus_window(pid: u32) -> Result<(), String> {
    imp::focus_window(pid)
}

/// 从窗口列表里筛出「拥有者是运行中镜像进程」的窗口。
///
/// `pids` 是当前持有镜像进程的会话 PID 集合。纯函数，便于单测。
pub fn filter_owned_windows(windows: &[OsWindow], pids: &[u32]) -> Vec<OsWindow> {
    windows
        .iter()
        .filter(|w| pids.contains(&w.owner_pid))
        .cloned()
        .collect()
}

/// 多屏排版：把 `count` 个窗口按 2×N 网格排列进 `work` 区域，返回每个窗口的
/// **左上角目标位置**（保持窗口自身尺寸，不做缩放）。
///
/// 布局：列数 `cols = ceil(sqrt(count))`，行数 `rows = ceil(count / cols)`；
/// 每格 = 工作区均分。窗口左上角对齐格子左上角，间距 `gap` 在格子间让出。
/// 纯函数，便于单测。返回值顺序即输入顺序。
///
/// ⚠️ 窗口自身尺寸可能大于格子（重叠）——真正「缩放适配格子」需要 macOS
/// Accessibility 权限（AX 设置窗口大小），属真机验证面，见 [`arrange`] 说明。
pub fn grid_positions(count: usize, work: Rect, gap: f64) -> Vec<(f64, f64)> {
    if count == 0 {
        return Vec::new();
    }
    let cols = (count as f64).sqrt().ceil().max(1.0) as usize;
    let rows = (count as f64 / cols as f64).ceil().max(1.0) as usize;
    let cell_w = ((work.width - (cols as f64 - 1.0) * gap) / cols as f64).max(0.0);
    let cell_h = ((work.height - (rows as f64 - 1.0) * gap) / rows as f64).max(0.0);
    (0..count)
        .map(|i| {
            let col = (i % cols) as f64;
            let row = (i / cols) as f64;
            let x = work.x + col * (cell_w + gap);
            let y = work.y + row * (cell_h + gap);
            (x, y)
        })
        .collect()
}

/// 把 overlay 内的**局部**坐标映射到设备像素坐标（白板/激光笔注入）。
///
/// `local_x/local_y`：overlay 内容区内的坐标（从左上角起，与 scrcpy 窗口内容区
/// 对齐）。`src`：scrcpy 窗口内容区几何。`device_w/device_h`：设备显示分辨率。
/// 返回设备像素坐标。纯函数，便于单测。
///
/// 前端 overlay 页用等价的 JS 映射做实际注入（设备尺寸来自会话信息、几何来自
/// `list_mirror_windows`），本函数保留为**已单测的规范参考实现**。
#[allow(dead_code)]
pub fn map_local_to_device(
    local_x: f64,
    local_y: f64,
    src: Rect,
    device_w: f64,
    device_h: f64,
) -> (f64, f64) {
    if src.width <= 0.0 || src.height <= 0.0 || device_w <= 0.0 || device_h <= 0.0 {
        return (0.0, 0.0);
    }
    let nx = ((local_x - src.x) / src.width).clamp(0.0, 1.0);
    let ny = ((local_y - src.y) / src.height).clamp(0.0, 1.0);
    (nx * device_w, ny * device_h)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{OsWindow, Rect};
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::CFString;
    use core_graphics::window::{
        copy_window_info, kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly,
    };
    use std::os::raw::c_void;

    /// 读取窗口信息字典里 `name` 键对应的值，包装成 `CFType`。
    ///
    /// 字典来自 `CGWindowListCopyWindowInfo`，底层键是 `CFStringRef`（其字符串值
    /// 恰为键名本身，如 `kCGWindowOwnerPID`），值是不定型 `CFType`。这里用
    /// `*const c_void` 的未定型字典读取，绕开 `CFDictionary<CFString, _>` 上
    /// `ToVoid`/`ConcreteCFType` 未实现的问题。返回 `CFType` 而非裸指针，规避
    /// 跨函数返回原始指针的生命周期隐患。
    fn dict_value(dict: &CFDictionary<*const c_void, *const c_void>, name: &str) -> Option<CFType> {
        let key = CFString::new(name);
        let key_ptr = key.as_concrete_TypeRef() as *const c_void;
        // SAFETY: 只读字典；键指针在调用期间保持有效（CFString 未释放）。
        let value = dict.find(key_ptr)?;
        let ptr = *value;
        if ptr.is_null() {
            return None;
        }
        // SAFETY: 指针来自 CFDictionaryGetValueIfPresent，生命周期与字典一致。
        Some(unsafe { CFType::wrap_under_get_rule(ptr as CFTypeRef) })
    }

    fn number_u32(dict: &CFDictionary<*const c_void, *const c_void>, name: &str) -> Option<u32> {
        dict_value(dict, name)?
            .downcast::<CFNumber>()?
            .to_i64()
            .map(|n| n as u32)
    }

    fn string_value(
        dict: &CFDictionary<*const c_void, *const c_void>,
        name: &str,
    ) -> Option<String> {
        dict_value(dict, name)?
            .downcast::<CFString>()
            .map(|s| s.to_string())
    }

    fn bool_value(dict: &CFDictionary<*const c_void, *const c_void>, name: &str) -> Option<bool> {
        dict_value(dict, name)?
            .downcast::<CFBoolean>()
            .map(|b| b.into())
    }

    fn bounds(dict: &CFDictionary<*const c_void, *const c_void>) -> Option<Rect> {
        let inner = dict_value(dict, "kCGWindowBounds")?
            .downcast::<CFDictionary<*const c_void, *const c_void>>()?;
        let mut coords = [0.0f64; 4]; // X, Y, Width, Height
        for (i, key) in ["X", "Y", "Width", "Height"].iter().enumerate() {
            let k = CFString::new(key);
            let kp = k.as_concrete_TypeRef() as *const c_void;
            // SAFETY: 同 dict_value；键指针在调用期间有效。
            if let Some(v) = inner.find(kp) {
                let ptr = *v;
                if !ptr.is_null() {
                    let ncf: CFType = unsafe { CFType::wrap_under_get_rule(ptr as CFTypeRef) };
                    if let Some(n) = ncf.downcast::<CFNumber>().and_then(|n| n.to_f64()) {
                        coords[i] = n;
                    }
                }
            }
        }
        Some(Rect::new(coords[0], coords[1], coords[2], coords[3]))
    }

    pub(super) fn list_all_windows() -> Vec<OsWindow> {
        // 只枚举屏上窗口，排除桌面图标/系统层。
        let Some(array) = copy_window_info(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            0,
        ) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for item in array.iter() {
            // item 是 CFArray<*const c_void> 的元素（裸指针），先包成 CFType 再 downcast。
            let ptr = *item;
            if ptr.is_null() {
                continue;
            }
            let cf: CFType = unsafe { CFType::wrap_under_get_rule(ptr as CFTypeRef) };
            let Some(dict) = cf.downcast::<CFDictionary<*const c_void, *const c_void>>() else {
                continue;
            };
            let Some(window_id) = number_u32(&dict, "kCGWindowNumber") else {
                continue;
            };
            let Some(owner_pid) = number_u32(&dict, "kCGWindowOwnerPID") else {
                continue;
            };
            let owner_name = string_value(&dict, "kCGWindowOwnerName").unwrap_or_default();
            let title = string_value(&dict, "kCGWindowName").unwrap_or_default();
            let on_screen = bool_value(&dict, "kCGWindowIsOnscreen").unwrap_or(true);
            let Some(bounds) = bounds(&dict) else {
                continue;
            };
            out.push(OsWindow {
                window_id,
                owner_pid,
                owner_name,
                title,
                bounds,
                on_screen,
            });
        }
        out
    }

    pub(super) fn focus_window(pid: u32) -> Result<(), String> {
        use std::process::Command;

        // pid 是 u32，插入 AppleScript 不存在脚本注入面。AXRaise 需要辅助功能授权。
        let script = format!(
            "tell application \"System Events\"\n\
             set targetProcess to first process whose unix id is {pid}\n\
             set frontmost of targetProcess to true\n\
             perform action \"AXRaise\" of first window of targetProcess\n\
             end tell"
        );
        let output = Command::new("osascript")
            .args(["-e", script.as_str()])
            .output()
            .map_err(|_| "无法启动 osascript；请检查 macOS 系统环境。".to_owned())?;
        if !output.status.success() {
            return Err(
                "macOS 未能聚焦镜像窗口。请在“系统设置 → 隐私与安全性 → 辅助功能”中允许 MirrorDock，并确认窗口未关闭。"
                    .to_owned(),
            );
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use super::{OsWindow, Rect};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetSystemMetrics, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
        IsWindowVisible, SetForegroundWindow, SetWindowPos, HWND_TOP, SM_CXSCREEN, SM_CYSCREEN,
        SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    /// `EnumWindows` 收集到的一个窗口（Win32 原始数据，`hwnd` 以 isize 存放便于
    /// 在回调外持有——HWND 是指针，isize↔指针往返有损，但窗口句柄在枚举期间稳定）。
    struct RawWindow {
        hwnd: isize,
        pid: u32,
        title: String,
        rect: RECT,
    }

    /// `EnumWindows` 回调：把**可见**窗口的 PID / 标题 / 外接矩形收进 ctx。
    ///
    /// # SAFETY
    /// `lparam` 必须是 `&mut Vec<RawWindow>` 的裸指针：`EnumWindows` 是同步枚举，
    /// 回调期间该 Vec 一直存活在调用方栈上；回调内不重入窗口系统。
    unsafe extern "system" fn collect_windows(hwnd: HWND, lparam: LPARAM) -> i32 {
        let windows = &mut *(lparam as *mut Vec<RawWindow>);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return 1;
        }
        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        let title = if len > 0 {
            String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())])
        } else {
            String::new()
        };
        windows.push(RawWindow {
            hwnd: hwnd as isize,
            pid,
            title,
            rect,
        });
        1
    }

    fn enumerate() -> Vec<RawWindow> {
        let mut windows: Vec<RawWindow> = Vec::new();
        // SAFETY: 见 collect_windows 文档。
        unsafe { EnumWindows(Some(collect_windows), &mut windows as *mut _ as LPARAM) };
        windows
    }

    pub(super) fn list_all_windows() -> Vec<OsWindow> {
        enumerate()
            .into_iter()
            .map(|raw| OsWindow {
                // Win32 没有与 CGWindowNumber 等价的稳定 id；定位/过滤走
                // owner_pid + bounds，window_id 如实置 0（注释与结构体文档一致）。
                window_id: 0,
                owner_pid: raw.pid,
                // 不额外 OpenProcess 拉进程名：过滤只按 PID，减少权限面与编译面。
                owner_name: String::new(),
                title: raw.title,
                bounds: Rect::new(
                    raw.rect.left as f64,
                    raw.rect.top as f64,
                    (raw.rect.right - raw.rect.left) as f64,
                    (raw.rect.bottom - raw.rect.top) as f64,
                ),
                on_screen: true,
            })
            .collect()
    }

    pub(super) fn primary_display_bounds() -> Option<Rect> {
        // SAFETY: GetSystemMetrics 无失败路径；主屏宽高不可能为 0。
        let cx = unsafe { GetSystemMetrics(SM_CXSCREEN) };
        let cy = unsafe { GetSystemMetrics(SM_CYSCREEN) };
        if cx <= 0 || cy <= 0 {
            return None;
        }
        Some(Rect::new(0.0, 0.0, cx as f64, cy as f64))
    }

    pub(super) fn move_window_to(pid: u32, x: f64, y: f64) -> Result<(), String> {
        let target = enumerate()
            .into_iter()
            .find(|raw| raw.pid == pid)
            .ok_or_else(|| "未找到该进程的可见窗口（可能已退出或最小化）。".to_owned())?;
        let hwnd = target.hwnd as HWND;
        // SAFETY: hwnd 是枚举期拿到的实时句柄；SetWindowPos 只改位置不改大小。
        let ok = unsafe {
            SetWindowPos(
                hwnd,
                HWND_TOP,
                x.round() as i32,
                y.round() as i32,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            )
        };
        if ok == 0 {
            return Err("系统拒绝了窗口移动（SetWindowPos 失败）。".to_owned());
        }
        Ok(())
    }

    pub(super) fn focus_window(pid: u32) -> Result<(), String> {
        let target = enumerate()
            .into_iter()
            .find(|raw| raw.pid == pid)
            .ok_or_else(|| "未找到该进程的可见窗口（可能已退出或最小化）。".to_owned())?;
        // SAFETY: 枚举得到的 HWND 在调用期间属于当前桌面窗口；SetForegroundWindow
        // 只改变前台窗口，不读写进程内存。
        let ok = unsafe { SetForegroundWindow(target.hwnd as HWND) };
        if ok == 0 {
            return Err(
                "Windows 拒绝了前台窗口请求（SetForegroundWindow 失败）；请手动点击 scrcpy 窗口。"
                    .to_owned(),
            );
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{OsWindow, Rect};
    use std::process::Command;

    /// 运行 `xdotool` 子命令；未安装或非零退出返回 `None`（fail-closed，
    /// 调用方得到空列表/`None` 边界，前端如实显示「无窗口/不可排列」）。
    fn xdotool(args: &[&str]) -> Option<String> {
        let output = Command::new("xdotool").args(args).output().ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8(output.stdout).ok()
    }

    /// 解析 `xdotool getwindowgeometry --shell` 输出为 `Rect`。
    ///
    /// 输出形如 `WINDOW=94371845\nX=100\nY=200\nWIDTH=400\nHEIGHT=800\nSCREEN=0`。
    /// 纯函数，便于单测（CI 的 ubuntu job 真跑）。
    fn parse_geometry_shell(output: &str) -> Option<Rect> {
        let mut x = None;
        let mut y = None;
        let mut w = None;
        let mut h = None;
        for line in output.lines() {
            let line = line.trim();
            let mut parts = line.splitn(2, '=');
            let key = parts.next()?.trim();
            let value = parts.next()?.trim().parse::<i64>().ok();
            match key {
                "X" => x = value,
                "Y" => y = value,
                "WIDTH" => w = value,
                "HEIGHT" => h = value,
                _ => {}
            }
        }
        Some(Rect::new(x? as f64, y? as f64, w? as f64, h? as f64))
    }

    /// 解析 `xdotool getdisplaygeometry` 输出（`"1920 1080"`）。纯函数，便于单测。
    fn parse_display_geometry(output: &str) -> Option<Rect> {
        let mut numbers = output.trim().split_whitespace();
        let w = numbers.next()?.parse::<i64>().ok()?;
        let h = numbers.next()?.parse::<i64>().ok()?;
        if w <= 0 || h <= 0 {
            return None;
        }
        Some(Rect::new(0.0, 0.0, w as f64, h as f64))
    }

    /// 逐窗口调用 `getwindowpid`（无批量接口；窗口量级为数十个，可接受）。
    pub(super) fn list_all_windows() -> Vec<OsWindow> {
        // --name '' 是匹配任意名字的空正则，即「所有可见窗口」。
        let Some(list) = xdotool(&["search", "--onlyvisible", "--name", ""]) else {
            return Vec::new();
        };
        let mut windows = Vec::new();
        for line in list.lines() {
            let Ok(id) = line.trim().parse::<u32>() else {
                continue;
            };
            let id_s = id.to_string();
            // pid 取不到（如纯 X 桌面窗口）则跳过：过滤按 PID，取不到永远匹配不上。
            let Some(pid_out) = xdotool(&["getwindowpid", &id_s]) else {
                continue;
            };
            let Ok(pid) = pid_out.trim().parse::<u32>() else {
                continue;
            };
            if pid == 0 {
                continue;
            }
            let Some(geo_out) = xdotool(&["getwindowgeometry", "--shell", &id_s]) else {
                continue;
            };
            let Some(bounds) = parse_geometry_shell(&geo_out) else {
                continue;
            };
            let title = xdotool(&["getwindowname", &id_s]).unwrap_or_default();
            windows.push(OsWindow {
                window_id: id,
                owner_pid: pid,
                owner_name: String::new(),
                title: title.trim().to_owned(),
                bounds,
                on_screen: true,
            });
        }
        windows
    }

    pub(super) fn primary_display_bounds() -> Option<Rect> {
        parse_display_geometry(&xdotool(&["getdisplaygeometry"])?)
    }

    pub(super) fn move_window_to(pid: u32, x: f64, y: f64) -> Result<(), String> {
        let target = list_all_windows()
            .into_iter()
            .find(|w| w.owner_pid == pid)
            .ok_or_else(|| "未找到该进程的可见窗口（可能已退出，或未安装 xdotool）。".to_owned())?;
        let ok = xdotool(&[
            "windowmove",
            &target.window_id.to_string(),
            &(x.round() as i64).to_string(),
            &(y.round() as i64).to_string(),
        ]);
        if ok.is_none() {
            return Err("xdotool windowmove 失败（确认已安装 xdotool 且会话为 X11）。".to_owned());
        }
        Ok(())
    }

    pub(super) fn focus_window(pid: u32) -> Result<(), String> {
        let target = list_all_windows()
            .into_iter()
            .find(|w| w.owner_pid == pid)
            .ok_or_else(|| "未找到该进程的可见窗口（可能已退出，或未安装 xdotool）。".to_owned())?;
        let activated = xdotool(&["windowactivate", "--sync", &target.window_id.to_string()]);
        if activated.is_none() {
            return Err(
                "xdotool windowactivate 失败；请确认 X11 会话、窗口管理器和 xdotool，Wayland 下无法保证聚焦。"
                    .to_owned(),
            );
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn parse_geometry_shell_reads_all_fields() {
            let out = "WINDOW=94371845\nX=100\nY=200\nWIDTH=400\nHEIGHT=800\nSCREEN=0\n";
            let rect = parse_geometry_shell(out).expect("应解析出几何");
            assert_eq!(rect.x, 100.0);
            assert_eq!(rect.y, 200.0);
            assert_eq!(rect.width, 400.0);
            assert_eq!(rect.height, 800.0);
        }

        #[test]
        fn parse_geometry_shell_missing_field_is_none() {
            assert!(parse_geometry_shell("WINDOW=1\nX=5\nY=6\nWIDTH=7\n").is_none());
            assert!(parse_geometry_shell("garbage").is_none());
        }

        #[test]
        fn parse_display_geometry_w_h() {
            let rect = parse_display_geometry("1920 1080").expect("应解析出主屏");
            assert_eq!(rect.x, 0.0);
            assert_eq!(rect.y, 0.0);
            assert_eq!(rect.width, 1920.0);
            assert_eq!(rect.height, 1080.0);
        }

        #[test]
        fn parse_display_geometry_rejects_degenerate() {
            assert!(parse_display_geometry("0 0").is_none());
            assert!(parse_display_geometry("").is_none());
            assert!(parse_display_geometry("1920").is_none());
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod imp {
    pub(super) fn focus_window(_pid: u32) -> Result<(), String> {
        Err("当前操作系统不支持镜像窗口聚焦。".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_positions_single_window_at_origin() {
        let work = Rect::new(0.0, 0.0, 1920.0, 1080.0);
        let positions = grid_positions(1, work, 20.0);
        assert_eq!(positions.len(), 1);
        assert_eq!(positions[0], (0.0, 0.0));
    }

    #[test]
    fn grid_positions_two_windows_side_by_side() {
        let work = Rect::new(100.0, 50.0, 1600.0, 900.0);
        let positions = grid_positions(2, work, 20.0);
        assert_eq!(positions.len(), 2);
        // 两窗口并排：第一个在左上，第二个在同一行右移一格。
        assert_eq!(positions[0], (100.0, 50.0));
        assert!(positions[1].0 > positions[0].0);
        assert_eq!(positions[1].1, positions[0].1);
    }

    #[test]
    fn grid_positions_four_windows_two_by_two() {
        let work = Rect::new(0.0, 0.0, 1920.0, 1080.0);
        let positions = grid_positions(4, work, 20.0);
        assert_eq!(positions.len(), 4);
        // 2×2：索引 0,1 同一行；2,3 第二行。
        assert_eq!(positions[0].1, positions[1].1);
        assert!(positions[2].1 > positions[0].1);
        assert!(positions[2].0 < positions[3].0);
    }

    #[test]
    fn grid_positions_zero_count_is_empty() {
        assert!(grid_positions(0, Rect::new(0.0, 0.0, 1920.0, 1080.0), 20.0).is_empty());
    }

    #[test]
    fn filter_owned_windows_only_keeps_matching_pid() {
        let a = OsWindow {
            window_id: 1,
            owner_pid: 100,
            owner_name: "scrcpy".into(),
            title: "phone-a".into(),
            bounds: Rect::new(0.0, 0.0, 100.0, 100.0),
            on_screen: true,
        };
        let b = OsWindow {
            window_id: 2,
            owner_pid: 200,
            owner_name: "scrcpy".into(),
            title: "phone-b".into(),
            bounds: Rect::new(10.0, 10.0, 200.0, 200.0),
            on_screen: true,
        };
        let c = OsWindow {
            window_id: 3,
            owner_pid: 999,
            owner_name: "Finder".into(),
            title: "Desktop".into(),
            bounds: Rect::new(0.0, 0.0, 300.0, 300.0),
            on_screen: true,
        };
        let kept = filter_owned_windows(&[a, b, c], &[100, 200]);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].owner_pid, 100);
        assert_eq!(kept[1].owner_pid, 200);
        assert!(!kept.iter().any(|w| w.owner_pid == 999));
    }

    #[test]
    fn map_local_to_device_scales_to_device_pixels() {
        let src = Rect::new(0.0, 0.0, 400.0, 800.0);
        let (dx, dy) = map_local_to_device(200.0, 400.0, src, 1080.0, 2400.0);
        assert!((dx - 540.0).abs() < 1e-6);
        assert!((dy - 1200.0).abs() < 1e-6);
    }

    #[test]
    fn map_local_to_device_clamps_out_of_bounds() {
        let src = Rect::new(0.0, 0.0, 100.0, 100.0);
        let (dx, dy) = map_local_to_device(200.0, 200.0, src, 1000.0, 1000.0);
        assert_eq!(dx, 1000.0);
        assert_eq!(dy, 1000.0);
    }

    #[test]
    fn map_local_to_device_degenerate_src_returns_zero() {
        let src = Rect::new(0.0, 0.0, 0.0, 0.0);
        assert_eq!(
            map_local_to_device(10.0, 10.0, src, 1080.0, 2400.0),
            (0.0, 0.0)
        );
    }

    /// 真实 macOS 枚举（CI 的 Linux 上被 `cfg` 跳过）：验证 unsafe CF 代码
    /// 真能通过 CGWindowListCopyWindowInfo 枚举到屏幕窗口，而非只是编译通过。
    /// 这是 overlay 定位「接近真机」的一步——不需要手机，只验证窗口元数据读取。
    #[cfg(target_os = "macos")]
    #[test]
    fn real_macos_enumerates_screen_windows() {
        let windows = list_all_windows();
        // 本机（macOS 桌面会话）必然存在至少一个屏上窗口（自身终端/IDE 等）。
        assert!(!windows.is_empty(), "CGWindowList 应枚举到至少一个窗口");
        // 至少存在一个几何合理（宽高 > 0）且 owner_pid 有效的屏上窗口。
        let sane = windows
            .iter()
            .filter(|w| w.bounds.width > 0.0 && w.bounds.height > 0.0 && w.owner_pid > 0)
            .count();
        assert!(sane > 0, "应有几何合理的窗口，实际 {sane}");
        // 主屏边界也应返回一个非退化矩形。
        if let Some(b) = primary_display_bounds() {
            assert!(b.width > 0.0 && b.height > 0.0, "主屏边界应为非退化矩形");
        }
    }
}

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
//! **平台策略**：macOS 优先（用户主力平台，core-graphics 原生实现）；Windows
//! （`EnumWindows`/`GetWindowRect`）与 Linux（`xdotool`）留作后续，本模块在
//! 非 macOS 上返回空列表并如实标注——overlay/多屏在那些平台暂不可用，前端据此
//! 显示「本平台暂不支持」。
//!
//! **真实状态原则**：overlay 几何跟踪、窗口移动（AX 定位）、坐标注入均需真机
//! 验证（沙箱无法合成键击、无法验证原生窗口叠加），交付时如实标注「待用户真机
//! 验收」，不伪造 ✅。这里交付的是**可在本机自动化验证的纯逻辑**（网格布局、
//! 坐标映射、PID 过滤）与**可编译的 macOS 枚举实现**。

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
    /// CoreGraphics 窗口 id（macOS）；其它平台为 0。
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
/// macOS 用 `CGWindowListCopyWindowInfo`；其它平台返回空（未实现，如实标注）。
pub fn list_all_windows() -> Vec<OsWindow> {
    #[cfg(target_os = "macos")]
    {
        imp::list_all_windows()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// 主显示器工作区（逻辑坐标）。非 macOS 返回 `None`。
///
/// 用于多屏排版的网格基准（把镜像窗口排进主屏可见区）。macOS 用
/// `CGDisplay::main().bounds()`；其它平台暂不提供（返回 `None`，如实标注）。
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
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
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
    fn dict_value(
        dict: &CFDictionary<*const c_void, *const c_void>,
        name: &str,
    ) -> Option<CFType> {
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

    fn bool_value(
        dict: &CFDictionary<*const c_void, *const c_void>,
        name: &str,
    ) -> Option<bool> {
        dict_value(dict, name)?.downcast::<CFBoolean>().map(|b| b.into())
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
        let Some(array) =
            copy_window_info(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, 0)
        else {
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
        assert_eq!(map_local_to_device(10.0, 10.0, src, 1080.0, 2400.0), (0.0, 0.0));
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

// 镜像窗口 overlay 叠加层的纯绘制模型（X10-189 阶段2）。
//
// 这是可单测的**纯逻辑**：坐标映射、笔画数据结构、加/撤销/清空。
// 实际渲染与 Tauri 调用在 OverlayApp.tsx / main.tsx；本模块不依赖 DOM 或 Tauri，
// 便于 vitest 在 jsdom 外验证映射与笔画不变量。
//
// 架构：镜像窗口是 scrcpy 原生窗口，overlay 是 Tauri 透明置顶窗口，几何对齐
// scrcpy 窗口（bounds）。overlay 内局部坐标 → 设备像素坐标的映射必须与 Rust 侧
// window_locate::map_local_to_device 一致（两侧都按「归一化 → 乘设备分辨率」）。

export type Tool = "pen" | "line" | "arrow" | "rect" | "circle";

export type Point = { x: number; y: number };

export interface Stroke {
  id: string;
  tool: Tool;
  color: string;
  /** 线宽（overlay 逻辑像素）。 */
  size: number;
  /** 自由绘制 / 线段的路径点；矩形 / 圆只用首尾两点。 */
  points: Point[];
}

/** 屏幕上某个窗口的几何（与 Rust 侧 window_locate::Rect 对齐）。 */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 把 overlay 内**局部**坐标映射到设备像素坐标。
 *
 * 与 Rust `window_locate::map_local_to_device` 等价：先归一化到 [0,1]，再乘
 * 设备分辨率。越界点被夹到边界（防止手势拖出窗口时映射出屏）。
 */
export function mapLocalToDevice(
  localX: number,
  localY: number,
  bounds: Bounds,
  deviceW: number,
  deviceH: number,
): Point {
  if (bounds.width <= 0 || bounds.height <= 0 || deviceW <= 0 || deviceH <= 0) {
    return { x: 0, y: 0 };
  }
  const nx = clamp01((localX - bounds.x) / bounds.width);
  const ny = clamp01((localY - bounds.y) / bounds.height);
  return { x: nx * deviceW, y: ny * deviceH };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** 加一笔（不可变，返回新数组）。 */
export function pushStroke(strokes: Stroke[], stroke: Stroke): Stroke[] {
  return [...strokes, stroke];
}

/** 撤销最后一笔（不可变）。空列表时返回空列表。 */
export function popStroke(strokes: Stroke[]): Stroke[] {
  return strokes.slice(0, -1);
}

/** 笔画 id 生成（单调递增，测试可控）。 */
let strokeSeq = 0;
export function nextStrokeId(): string {
  strokeSeq += 1;
  return `stroke-${strokeSeq}`;
}
export function resetStrokeSeq(): void {
  strokeSeq = 0;
}

/** 计算矩形/圆的几何（由起点与当前点推导，含负方向处理）。 */
export function rectFromPoints(a: Point, b: Point): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** 生成箭头（线 + 三角头）路径点：返回主线端点到箭头两条边线的终点。 */
export function arrowHead(
  from: Point,
  to: Point,
  size: number,
): { a: Point; b: Point } {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const headLength = Math.max(10, size * 4);
  const spread = Math.PI / 7;
  return {
    a: {
      x: to.x - headLength * Math.cos(angle - spread),
      y: to.y - headLength * Math.sin(angle - spread),
    },
    b: {
      x: to.x - headLength * Math.cos(angle + spread),
      y: to.y - headLength * Math.sin(angle + spread),
    },
  };
}

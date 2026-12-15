import { useCallback, useEffect, useRef, useState } from "react";
import {
  arrowHead,
  mapLocalToDevice,
  nextStrokeId,
  popStroke,
  pushStroke,
  rectFromPoints,
  type Point,
  type Stroke,
  type Tool,
} from "./drawModel";

export interface OverlaySize {
  width: number;
  height: number;
}
export interface DeviceSize {
  width: number;
  height: number;
}

export type OverlayMode = "laser" | "whiteboard";

interface OverlayAppProps {
  /** overlay 模式：激光笔 / 白板标注。 */
  mode: OverlayMode;
  /** overlay 尺寸（= scrcpy 窗口内容区，局部坐标原点即窗口左上角）。 */
  size: OverlaySize;
  /** 设备显示分辨率（坐标映射目标）。 */
  deviceSize: DeviceSize;
  /** 点击「退出标注」：通知主窗口关闭 overlay。 */
  onExit: () => void;
  /** 激光笔模式下，点击映射到设备坐标后转发（注入 tap）。 */
  onTap?: (devicePoint: Point) => void;
  /** 白板模式下，一笔画完时把笔画点映射到设备坐标后转发（注入轨迹）。 */
  onStroke?: (devicePoints: Point[]) => void;
  /** 滚轮转发（overlay 激活时滚轮被拦截，转成设备滚动；方向 up/down）。 */
  onScroll?: (direction: "up" | "down") => void;
}

// X10-221：工具 label 用中文单字，不用缺字字形（PingFang SC 缺字会触发字体回退 XPC）；
// 按钮的完整可读名由 title 与 aria-label 承担。
const TOOLS: { id: Tool; label: string; title: string }[] = [
  { id: "pen", label: "画", title: "自由绘制" },
  { id: "line", label: "线", title: "直线" },
  { id: "arrow", label: "箭", title: "箭头" },
  { id: "rect", label: "框", title: "矩形" },
  { id: "circle", label: "圆", title: "圆形" },
];
const COLORS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#007aff", "#af52de", "#ffffff"];
const SIZES = [2, 4, 8];

export function OverlayApp({ mode, size, deviceSize, onExit, onTap, onStroke, onScroll }: OverlayAppProps) {
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0]);
  const [strokeSize, setStrokeSize] = useState(4);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [tapPoint, setTapPoint] = useState<Point | null>(null);
  // 白板「注入到设备」：默认关闭（避免画一笔就误触设备 UI），开启后每画完一笔
  // 即把该笔触摸轨迹注入设备（演示者可在设备上同步标注）。
  const [injectEnabled, setInjectEnabled] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);

  const localToDevice = useCallback(
    (lx: number, ly: number) =>
      mapLocalToDevice(lx, ly, { x: 0, y: 0, width: size.width, height: size.height }, deviceSize.width, deviceSize.height),
    [size, deviceSize],
  );

  // 把 overlay 局部坐标换算成 SVG viewBox 坐标（二者一致：原点都在窗口左上）。
  const pointFromEvent = useCallback((event: React.PointerEvent): Point => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);

  const startStroke = useCallback(
    (event: React.PointerEvent) => {
      const p = pointFromEvent(event);
      if (mode === "laser") {
        // 激光笔默认不注入点击；onTap 存在时点击转发为设备 tap。
        setTapPoint(p);
        const device = localToDevice(p.x, p.y);
        if (onTap) onTap(device);
        return;
      }
      setDraft({ id: nextStrokeId(), tool, color, size: strokeSize, points: [p] });
    },
    [mode, onTap, tool, color, strokeSize, localToDevice, pointFromEvent],
  );

  const movePointer = useCallback(
    (event: React.PointerEvent) => {
      const p = pointFromEvent(event);
      setCursor(p);
      if (mode === "whiteboard" && draft) {
        setDraft({ ...draft, points: [...draft.points, p] });
      }
    },
    [mode, draft, pointFromEvent],
  );

  const endStroke = useCallback(() => {
    if (mode === "whiteboard" && draft) {
      setStrokes((prev) => pushStroke(prev, draft));
      // 注入到设备：把该笔所有点映射到设备像素坐标后转发（演示者在设备上复现轨迹）。
      if (injectEnabled && onStroke && draft.points.length >= 2) {
        onStroke(draft.points.map((p) => localToDevice(p.x, p.y)));
      }
      setDraft(null);
    }
  }, [mode, draft, injectEnabled, onStroke, localToDevice]);

  useEffect(() => {
    // 切换 tool/color/size 时清理草稿（避免属性错配）。
    setDraft(null);
  }, [tool, color, strokeSize]);

  // 滚轮转发：overlay 激活时滚轮被本层拦截，转成设备滚动（单指 swipe 模拟）。
  // 双指捏合缩放 adb input 无法注入（单点限制），如实不提供（见台账 X10-193）。
  // 注：React onWheel 是 passive listener，preventDefault 无效；overlay 窗口
  // 本身无滚动内容，无需阻止默认行为。
  const wheelScroll = useCallback(
    (event: React.WheelEvent) => {
      if (!onScroll) return;
      onScroll(event.deltaY > 0 ? "down" : "up");
    },
    [onScroll],
  );

  const undo = () => setStrokes((prev) => popStroke(prev));
  const clear = () => setStrokes([]);
  const hasStrokes = strokes.length > 0;

  return (
    <div className={`overlay-root overlay-${mode}`} data-testid="overlay-root">
      <svg
        ref={svgRef}
        className="overlay-canvas"
        width={size.width}
        height={size.height}
        viewBox={`0 0 ${size.width} ${size.height}`}
        onPointerDown={startStroke}
        onPointerMove={movePointer}
        onPointerUp={endStroke}
        onPointerLeave={() => setCursor(null)}
        onWheel={wheelScroll}
        data-testid="overlay-canvas"
      >
        {strokes.map((stroke) => (
          <StrokeShape key={stroke.id} stroke={stroke} />
        ))}
        {draft && <StrokeShape stroke={draft} />}
        {/* 激光笔：光标跟随圆点（默认不注入点击）。 */}
        {mode === "laser" && cursor && (
          <g data-testid="laser-dot">
            <circle cx={cursor.x} cy={cursor.y} r={strokeSize + 4} fill={color} fillOpacity={0.25} />
            <circle cx={cursor.x} cy={cursor.y} r={strokeSize + 1} fill={color} />
          </g>
        )}
        {/* 激光笔点击反馈点（短暂显示）。 */}
        {mode === "laser" && tapPoint && (
          <circle data-testid="laser-tap" cx={tapPoint.x} cy={tapPoint.y} r={strokeSize + 2} fill="none" stroke={color} strokeWidth={2} />
        )}
      </svg>

      <div className="overlay-toolbar" role="toolbar" aria-label="标注工具">
        {mode === "whiteboard" && (
          <div className="overlay-tools" role="group" aria-label="笔型">
            {TOOLS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`overlay-btn${tool === item.id ? " active" : ""}`}
                title={item.title}
                aria-label={item.title}
                aria-pressed={tool === item.id}
                onClick={() => setTool(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
        <div className="overlay-colors" role="group" aria-label="颜色">
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={`overlay-swatch${color === c ? " active" : ""}`}
              style={{ background: c }}
              aria-label={`颜色 ${c}`}
              aria-pressed={color === c}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <div className="overlay-sizes" role="group" aria-label="粗细">
          {SIZES.map((s) => (
            <button
              key={s}
              type="button"
              className={`overlay-btn overlay-size${strokeSize === s ? " active" : ""}`}
              aria-pressed={strokeSize === s}
              aria-label={`粗细 ${s}`}
              onClick={() => setStrokeSize(s)}
            >
              {s}
            </button>
          ))}
        </div>
        {mode === "whiteboard" && (
          <>
            <button
              type="button"
              className={`overlay-btn overlay-inject${injectEnabled ? " active" : ""}`}
              aria-pressed={injectEnabled}
              aria-label="注入到设备"
              title="把画的一笔同步注入到手机屏幕（演示者可在设备上复现轨迹）"
              onClick={() => setInjectEnabled((v) => !v)}
            >
              注入
            </button>
            <button type="button" className="overlay-btn" onClick={undo} disabled={!hasStrokes} aria-label="撤销">
              撤销
            </button>
            <button type="button" className="overlay-btn" onClick={clear} disabled={!hasStrokes} aria-label="清空">
              清空
            </button>
          </>
        )}
        <span className="overlay-spacer" />
        <button type="button" className="overlay-btn overlay-exit" onClick={onExit} aria-label="退出标注">
          退出
        </button>
      </div>
      <div className="overlay-hint">
        {mode === "laser"
          ? "激光笔：移动显示指示点；点击将转发到手机；滚轮滚动手机屏幕。"
          : "白板：按住拖动画笔；滚轮滚动手机屏幕；「注入」开启后每画完一笔同步到手机屏幕；撤销 / 清空。"}
      </div>
    </div>
  );
}

function StrokeShape({ stroke }: { stroke: Stroke }) {
  const { tool, points, color, size } = stroke;
  const common = { stroke: color, strokeWidth: size, fill: "none", strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (tool === "pen" && points.length >= 2) {
    return <polyline points={points.map((p) => `${p.x},${p.y}`).join(" ")} {...common} />;
  }
  if (tool === "line" && points.length >= 2) {
    return <line x1={points[0].x} y1={points[0].y} x2={points[points.length - 1].x} y2={points[points.length - 1].y} {...common} />;
  }
  if (tool === "arrow" && points.length >= 2) {
    const from = points[0];
    const to = points[points.length - 1];
    const head = arrowHead(from, to, size);
    return (
      <g>
        <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} {...common} />
        <line x1={to.x} y1={to.y} x2={head.a.x} y2={head.a.y} {...common} />
        <line x1={to.x} y1={to.y} x2={head.b.x} y2={head.b.y} {...common} />
      </g>
    );
  }
  if ((tool === "rect" || tool === "circle") && points.length >= 2) {
    const r = rectFromPoints(points[0], points[points.length - 1]);
    if (tool === "rect") {
      return <rect x={r.x} y={r.y} width={r.width} height={r.height} {...common} />;
    }
    return <ellipse cx={r.x + r.width / 2} cy={r.y + r.height / 2} rx={r.width / 2} ry={r.height / 2} {...common} />;
  }
  return null;
}

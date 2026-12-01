// OverlayApp 纯组件测试：激光笔跟随/点击转发、白板绘制/撤销/清空、工具条。
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { OverlayApp } from "./OverlayApp";

const size = { width: 800, height: 600 };
const deviceSize = { width: 1080, height: 2400 };

function renderLaser(onTap = vi.fn()) {
  return render(<OverlayApp mode="laser" size={size} deviceSize={deviceSize} onExit={vi.fn()} onTap={onTap} />);
}

function renderWhiteboard() {
  return render(<OverlayApp mode="whiteboard" size={size} deviceSize={deviceSize} onExit={vi.fn()} />);
}

describe("OverlayApp laser mode", () => {
  beforeEach(() => {
    // jsdom 无布局：getBoundingClientRect 返回 0，局部坐标 = clientX/clientY。
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600,
      toJSON: () => ({}),
    });
  });

  it("shows a laser dot following the pointer", () => {
    renderLaser();
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 200 });
    expect(screen.getByTestId("laser-dot")).toBeInTheDocument();
  });

  it("forwards a tap mapped to device pixels on click", () => {
    const onTap = vi.fn();
    renderLaser(onTap);
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 400, clientY: 300 });
    // 400/800 → 0.5 * 1080 = 540；300/600 → 0.5 * 2400 = 1200。
    expect(onTap).toHaveBeenCalledWith({ x: 540, y: 1200 });
  });

  it("renders laser toolbar with exit button", () => {
    renderLaser();
    expect(screen.getByRole("button", { name: "退出标注" })).toBeInTheDocument();
  });
});

describe("OverlayApp whiteboard mode", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600,
      toJSON: () => ({}),
    });
  });

  it("draws a stroke from pointer down to up", () => {
    renderWhiteboard();
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 150 });
    fireEvent.pointerUp(canvas);
    // 笔画渲染为 polyline。
    expect(canvas.querySelectorAll("polyline").length).toBeGreaterThan(0);
  });

  it("undo removes the last stroke and clear empties all", () => {
    renderWhiteboard();
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 150 });
    fireEvent.pointerUp(canvas);
    fireEvent.pointerDown(canvas, { clientX: 300, clientY: 300 });
    fireEvent.pointerMove(canvas, { clientX: 350, clientY: 350 });
    fireEvent.pointerUp(canvas);
    expect(canvas.querySelectorAll("polyline").length).toBe(2);

    const undo = screen.getByRole("button", { name: "撤销" });
    fireEvent.click(undo);
    expect(canvas.querySelectorAll("polyline").length).toBe(1);

    const clear = screen.getByRole("button", { name: "清空" });
    fireEvent.click(clear);
    expect(canvas.querySelectorAll("polyline").length).toBe(0);
  });

  it("switches tool to rect and draws a rectangle", () => {
    renderWhiteboard();
    fireEvent.click(screen.getByRole("button", { name: "矩形" }));
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50 });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 150 });
    fireEvent.pointerUp(canvas);
    expect(canvas.querySelectorAll("rect").length).toBe(1);
  });

  it("calls onExit when the exit button is pressed", () => {
    const onExit = vi.fn();
    render(<OverlayApp mode="whiteboard" size={size} deviceSize={deviceSize} onExit={onExit} />);
    fireEvent.click(screen.getByRole("button", { name: "退出标注" }));
    expect(onExit).toHaveBeenCalled();
  });

  it("does not inject by default until the inject toggle is enabled", () => {
    const onStroke = vi.fn();
    render(<OverlayApp mode="whiteboard" size={size} deviceSize={deviceSize} onExit={vi.fn()} onStroke={onStroke} />);
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { clientX: 200, clientY: 150 });
    fireEvent.pointerUp(canvas);
    // 默认「注入」关闭：画一笔不触发注入。
    expect(onStroke).not.toHaveBeenCalled();
  });

  it("injects a mapped stroke when the toggle is on", () => {
    const onStroke = vi.fn();
    render(<OverlayApp mode="whiteboard" size={size} deviceSize={deviceSize} onExit={vi.fn()} onStroke={onStroke} />);
    // 开启「注入到设备」。
    fireEvent.click(screen.getByRole("button", { name: "注入到设备" }));
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.pointerDown(canvas, { clientX: 400, clientY: 300 });
    fireEvent.pointerMove(canvas, { clientX: 800, clientY: 600 });
    fireEvent.pointerUp(canvas);
    expect(onStroke).toHaveBeenCalledTimes(1);
    const points = onStroke.mock.calls[0][0] as { x: number; y: number }[];
    // 400/800→0.5*1080=540；300/600→0.5*2400=1200；800/800→1*1080=1080；600/600→1*2400=2400。
    expect(points[0]).toEqual({ x: 540, y: 1200 });
    expect(points[points.length - 1]).toEqual({ x: 1080, y: 2400 });
  });

  it("forwards wheel to onScroll with direction (touchpad scroll relay)", () => {
    const onScroll = vi.fn();
    render(<OverlayApp mode="laser" size={size} deviceSize={deviceSize} onExit={vi.fn()} onScroll={onScroll} />);
    const canvas = screen.getByTestId("overlay-canvas");
    fireEvent.wheel(canvas, { deltaY: 120 });
    fireEvent.wheel(canvas, { deltaY: -120 });
    expect(onScroll).toHaveBeenCalledTimes(2);
    expect(onScroll).toHaveBeenNthCalledWith(1, "down");
    expect(onScroll).toHaveBeenNthCalledWith(2, "up");
  });
});

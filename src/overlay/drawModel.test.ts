// overlay 纯绘制模型的测试：坐标映射、笔画管理、几何推导。
import { describe, expect, it, beforeEach } from "vitest";
import {
  arrowHead,
  mapLocalToDevice,
  nextStrokeId,
  popStroke,
  pushStroke,
  rectFromPoints,
  resetStrokeSeq,
  type Stroke,
} from "./drawModel";

describe("mapLocalToDevice", () => {
  it("maps overlay local coords to device pixels proportionally", () => {
    const bounds = { x: 0, y: 0, width: 400, height: 800 };
    expect(mapLocalToDevice(200, 400, bounds, 1080, 2400)).toEqual({ x: 540, y: 1200 });
  });

  it("clamps out-of-bounds points to device edges", () => {
    const bounds = { x: 0, y: 0, width: 100, height: 100 };
    expect(mapLocalToDevice(200, 200, bounds, 1000, 1000)).toEqual({ x: 1000, y: 1000 });
    expect(mapLocalToDevice(-50, -50, bounds, 1000, 1000)).toEqual({ x: 0, y: 0 });
  });

  it("accounts for window offset in bounds origin", () => {
    const bounds = { x: 100, y: 50, width: 400, height: 800 };
    // 局部坐标是 overlay 内坐标（0 基准）；这里传入已含窗口偏移的坐标按归一化。
    expect(mapLocalToDevice(100, 50, bounds, 1080, 2400)).toEqual({ x: 0, y: 0 });
    expect(mapLocalToDevice(500, 850, bounds, 1080, 2400)).toEqual({ x: 1080, y: 2400 });
  });

  it("returns origin for degenerate bounds or device size", () => {
    expect(mapLocalToDevice(10, 10, { x: 0, y: 0, width: 0, height: 0 }, 1080, 2400)).toEqual({ x: 0, y: 0 });
    expect(mapLocalToDevice(10, 10, { x: 0, y: 0, width: 100, height: 100 }, 0, 0)).toEqual({ x: 0, y: 0 });
  });
});

describe("stroke list", () => {
  beforeEach(() => resetStrokeSeq());

  it("push adds a stroke immutably", () => {
    const stroke: Stroke = { id: nextStrokeId(), tool: "pen", color: "#ff0000", size: 4, points: [{ x: 1, y: 1 }] };
    const next = pushStroke([], stroke);
    expect(next).toHaveLength(1);
    expect(next[0]).toEqual(stroke);
  });

  it("pop removes the last stroke immutably and is idempotent on empty", () => {
    const a: Stroke = { id: "a", tool: "pen", color: "#000", size: 2, points: [{ x: 0, y: 0 }] };
    const b: Stroke = { id: "b", tool: "line", color: "#000", size: 2, points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] };
    const two = pushStroke(pushStroke([], a), b);
    expect(two).toHaveLength(2);
    const one = popStroke(two);
    expect(one).toHaveLength(1);
    expect(one[0].id).toBe("a");
    expect(two).toHaveLength(2); // 原数组未被修改
    expect(popStroke([])).toEqual([]);
  });

  it("nextStrokeId is monotonic", () => {
    const first = nextStrokeId();
    const second = nextStrokeId();
    expect(second).not.toBe(first);
  });
});

describe("rectFromPoints", () => {
  it("handles negative drag direction", () => {
    const r = rectFromPoints({ x: 200, y: 300 }, { x: 50, y: 100 });
    expect(r).toEqual({ x: 50, y: 100, width: 150, height: 200 });
  });
});

describe("arrowHead", () => {
  it("returns two head points symmetric around the line direction", () => {
    const head = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 4);
    // 水平向右：两个箭头点应在 x<100、y 一上一下（关于 y=0 对称）。
    expect(head.a.x).toBeLessThan(100);
    expect(head.b.x).toBeLessThan(100);
    expect(Math.sign(head.a.y)).toBe(-Math.sign(head.b.y));
    expect(head.a.y).not.toBe(0);
  });

  it("head length scales with stroke size", () => {
    const small = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 2);
    const large = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 8);
    const dist = (p: { x: number; y: number }) => Math.hypot(100 - p.x, 0 - p.y);
    expect(dist(large.a)).toBeGreaterThan(dist(small.a));
  });
});

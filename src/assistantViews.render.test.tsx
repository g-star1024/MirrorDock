import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AssistantViewPage } from "./assistantViews";

describe("common V4 view structures", () => {
  it("associates a scrollable table region with its visible title and caption", () => {
    render(
      <AssistantViewPage
        view="multi"
        filter=""
        sections={[{
          kind: "table",
          title: "当前设备",
          columns: ["设备", "状态", "操作"],
          rows: [{ cells: ["Pixel 8", "已就绪", <button key="start" type="button">开始镜像</button>] }],
        }]}
      />,
    );

    const region = screen.getByRole("region", { name: "当前设备" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("table", { name: "当前设备" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "设备" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Pixel 8" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始镜像" })).toBeInTheDocument();
    expect(screen.getByText("1 项")).toBeInTheDocument();
  });

  it("distinguishes initial loading, recoverable failure and a genuine empty table", () => {
    const retry = vi.fn();
    const { rerender } = render(
      <AssistantViewPage view="multi" filter="" sections={[{
        kind: "table", title: "当前设备", columns: ["设备"], rows: [], loading: true,
      }]} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("正在读取");
    expect(screen.queryByText("暂时没有数据")).not.toBeInTheDocument();

    rerender(
      <AssistantViewPage view="multi" filter="" sections={[{
        kind: "table", title: "当前设备", columns: ["设备"], rows: [],
        error: "ADB 暂时不可用", onRetry: retry,
      }]} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("ADB 暂时不可用");
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(retry).toHaveBeenCalledOnce();

    rerender(
      <AssistantViewPage view="multi" filter="" sections={[{
        kind: "table", title: "当前设备", columns: ["设备"], rows: [], empty: "未检测到设备。",
      }]} />,
    );
    expect(screen.getByText("未检测到设备。")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps filter zero-results separate from the underlying empty message", () => {
    render(
      <AssistantViewPage view="multi" filter="平板" sections={[{
        kind: "table", title: "当前设备", columns: ["设备"], rows: [], empty: "未检测到设备。",
      }]} />,
    );
    expect(screen.getByRole("heading", { name: "没有匹配内容" })).toBeInTheDocument();
    expect(screen.getByText(/平板/)).toBeInTheDocument();
    expect(screen.queryByText("未检测到设备。")).not.toBeInTheDocument();
  });
});

// overlay.html 的入口：Tauri 胶水层（监听几何事件、转发点击注入）。
//
// 纯渲染在 OverlayApp.tsx（不依赖 Tauri，便于单测）；本文件只做窗口/事件接线。
// 非 Tauri 环境（Playwright 走查纯组件时）不加载本入口，直接渲染 OverlayApp。
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { OverlayApp, type DeviceSize, type OverlayMode, type OverlaySize } from "./OverlayApp";
import "./overlay.css";

interface OverlayConfig {
  mode: OverlayMode;
  label: string;
  serial: string | null;
  size: OverlaySize;
  deviceSize: DeviceSize | null;
}

function readConfig(): OverlayConfig {
  const params = new URLSearchParams(window.location.search);
  const mode: OverlayMode = params.get("kind") === "whiteboard" ? "whiteboard" : "laser";
  const label = params.get("label") ?? "mirror-overlay";
  const serial = params.get("serial");
  const width = numParam(params, "w", 800);
  const height = numParam(params, "h", 600);
  const dw = numParam(params, "dw", 0);
  const dh = numParam(params, "dh", 0);
  return {
    mode,
    label,
    serial,
    size: { width, height },
    deviceSize: dw > 0 && dh > 0 ? { width: dw, height: dh } : null,
  };
}

function numParam(params: URLSearchParams, key: string, fallback: number): number {
  const raw = params.get(key);
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function OverlayRoot() {
  const [config] = useState<OverlayConfig>(readConfig);
  const [size, setSize] = useState<OverlaySize>(config.size);
  const [deviceSize, setDeviceSize] = useState<DeviceSize | null>(config.deviceSize);

  useEffect(() => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauri) return;
    // 主窗口轮询 scrcpy 窗口几何，变化时 emit 到这里，overlay 实时跟随。
    const unlistenGeometry = listen<OverlaySize>("overlay-geometry", (event) => {
      const next = event.payload;
      if (next && next.width > 0 && next.height > 0) setSize(next);
    });
    const unlistenDevice = listen<DeviceSize>("overlay-device-size", (event) => {
      const next = event.payload;
      if (next && next.width > 0 && next.height > 0) setDeviceSize(next);
    });
    return () => {
      void unlistenGeometry.then((un) => un());
      void unlistenDevice.then((un) => un());
    };
  }, []);

  const exit = () => {
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (hasTauri) void invoke("close_mirror_overlay", { label: config.label }).catch(() => undefined);
  };

  const tap = (devicePoint: { x: number; y: number }) => {
    if (!config.serial) return;
    const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (hasTauri) {
      void invoke("inject_device_tap", {
        serial: config.serial,
        x: Math.round(devicePoint.x),
        y: Math.round(devicePoint.y),
      }).catch(() => undefined);
    }
  };

  return (
    <OverlayApp
      mode={config.mode}
      size={size}
      deviceSize={deviceSize ?? { width: 0, height: 0 }}
      onExit={exit}
      onTap={tap}
    />
  );
}

createRoot(document.getElementById("root")!).render(<OverlayRoot />);

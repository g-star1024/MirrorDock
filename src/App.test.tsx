// App 层纯函数与初始渲染的测试。
// 组件测试通过 vi.mock 拦截 Tauri 命令面：这里验证的是前端的**呈现契约**——
// 七种会话状态不得塌缩成一句"连接失败"、未知能力必须如实显示"未知"。
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(),
  openUrl: vi.fn(),
  openPath: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn().mockResolvedValue("0.0.0-test"),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));
// updater 插件（X10-47）：测试环境无 Tauri 运行时；check 默认「无更新」。
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn().mockResolvedValue(null),
}));
// 全局快捷键插件在测试环境中没有 Tauri 运行时；App 内部会先探测
// __TAURI_INTERNALS__ 再注册，这里 mock 掉以保证双保险。
vi.mock("@tauri-apps/plugin-global-shortcut", () => ({
  register: vi.fn().mockResolvedValue(undefined),
  unregisterAll: vi.fn().mockResolvedValue(undefined),
}));
// X10-219：qrcode 改为动态 import 拆包；jsdom 没有 canvas，真实 toDataURL 会抛错，
// 这里 mock 成固定 data URL，用来验证两个配对流程的按需加载与渲染链路。
vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,qr-mock") },
}));

import App, {
  buildDesktopPrefDevices,
  capabilitySummary,
  composeOptionsWithDesktop,
  defaultShortcuts,
  isMacPlatform,
  isValidShortcut,
  pairingPayload,
  editionLabel,
  errorMessage,
  expiryText,
  formatBytes,
  groupTransferFiles,
  isProEdition,
  lockSummary,
  lockTag,
  notificationIdentity,
  notificationTime,
  readDesktopPrefs,
  readDeviceNicknames,
  readOptions,
  readShortcuts,
  recordingFileName,
  relativeTime,
  screenshotFileName,
  screenshotFileNameForDevice,
  sessionShortcutKeys,
  sessionStatus,
  suggestedUsbSerial,
  preferredChannelLabel,
  supportText,
  writeDeviceNickname,
  type DeviceCapabilities,
  type DeviceLockReport,
  type MirrorSession,
  verificationCode,
} from "./App";

function adbCheck(overrides: Record<string, unknown> = {}) {
  return {
    adb_available: true,
    scrcpy_available: true,
    devices: [],
    diagnostic: null,
    ...overrides,
  };
}

function idleSession(): MirrorSession {
  return { phase: "idle", serial: null, first_frame: "unknown", error: null };
}

// Aurora 默认只展示高频工作区；覆盖高级功能的既有测试先展开完整导航。
// 这不是绕过功能：另有的首屏断言会验证默认精简结构和全部功能入口。
function openAllToolsForTest(): HTMLElement {
  const sidebar = screen.getByRole("complementary", { name: "主导航" });
  const toggle = within(sidebar).queryByRole("button", { name: /全部功能/ });
  if (toggle?.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle!);
  return sidebar;
}

async function openCompanionConnectMode() {
  const sidebar = openAllToolsForTest();
  fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
  fireEvent.click(screen.getByRole("button", { name: /^扫码 \/ 伴侣配对$/ }));
  expect(await screen.findByRole("button", { name: "开始配对" })).toBeInTheDocument();
}

// X10-221：设置卡改为按分组条件挂载后，必须先进入「设置」并切到对应分组，
// 目标卡片才会出现在 DOM 中；分组按钮可访问名含附注小字，统一用正则匹配。
async function openSettingsGroup(groupName: RegExp) {
  // 已在设置页时只切分组：重复点「设置」会走 openView 同视图分支调用 scrollTo，
  // 而 jsdom 不实现该方法，会抛 Uncaught Exception。
  if (!document.querySelector(".settings-nav")) {
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "设置" }));
  }
  const nav = await screen.findByRole("navigation", { name: "设置分组" });
  fireEvent.click(within(nav).getByRole("button", { name: groupName }));
}

// X10-27 起 Device 携带 physical_serial 与 connections（多通道合并），
// 夹具缺字段会让 connectionLabel 在渲染期崩溃；这里统一补齐。
function testDevice(serial: string, label: string, state: "ready" | "unauthorized" | "offline" | "unknown") {
  return { serial, label, state, physical_serial: null, connections: [] };
}

// App 挂载时会并行轮询多条命令；每个命令都必须返回结构正确的值，
// 否则组件在渲染期崩溃——这个 helper 保证任何测试忘记 mock 的命令都有安全兜底。
function baseInvoke(cmd: string): Promise<unknown> {
  switch (cmd) {
    case "check_adb_devices":
      return Promise.resolve(adbCheck());
    case "mirror_session":
      return Promise.resolve(idleSession());
    case "mirror_sessions":
      // X10-27 起前端轮询的是会话列表（Vec<MirrorSession>）；漏 mock 会回落到
      // default 的 {}，组件拿到非数组直接渲染崩溃。
      return Promise.resolve([]);
    case "current_recording":
      return Promise.resolve(null);
    case "list_recent_devices":
      return Promise.resolve([]);
    case "list_trusted_wireless_devices":
      return Promise.resolve([]);
    case "probe_device_capabilities":
      return Promise.resolve({
        serial: "",
        label: "",
        android_release: null,
        sdk: null,
        mirroring_supported: null,
        audio_forwarding_supported: null,
        notices: [],
      });
    case "device_lock_report":
      return Promise.resolve({
        keyguard: "unknown",
        secure_lock: null,
        screen: "unknown",
        explanation: "",
        recovery: "",
      });
    case "entitlement_status":
      return Promise.resolve({ edition: "free", key_id: null, expires_at: null });
    case "companion_pairing_status":
      return Promise.resolve({ phase: "idle", events: [], offer: null });
    case "get_app_settings":
      return Promise.resolve({ hide_dock_icon: false });
    case "plugin:autostart|is_enabled":
      return Promise.resolve(false);
    default:
      return Promise.resolve({});
  }
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(baseInvoke);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

// X10-111（B+C）：USB 优先判定——首选通道徽标 + 「改用有线」提示。
describe("usbPreference", () => {
  const conn = (serial: string, kind: "usb" | "wireless", state: "ready" | "offline" | "unauthorized" | "unknown") => ({ serial, kind, state });
  const dev = (serial: string, connections: ReturnType<typeof conn>[]) => ({
    serial, label: "M2104K10AC", state: "ready" as const, physical_serial: "PHYS-1", connections,
  });

  it("labels_preferred_channel_from_primary_serial", () => {
    expect(preferredChannelLabel(dev("79j7kn9tkjt8rwss", [conn("79j7kn9tkjt8rwss", "usb", "ready")]))).toBe("首选 USB");
    expect(preferredChannelLabel(dev("192.168.2.90:41901", [conn("192.168.2.90:41901", "wireless", "ready")]))).toBe("首选 无线");
    expect(preferredChannelLabel(dev("adb-x._adb-tls-connect._tcp", [conn("adb-x._adb-tls-connect._tcp", "wireless", "ready")]))).toBe("首选 无线");
  });

  it("suggests_usb_only_when_primary_wireless_and_usb_ready", () => {
    // 首选无线 + 有 ready USB ⇒ 提示该 USB。
    const dual = dev("192.168.2.90:41901", [
      conn("192.168.2.90:41901", "wireless", "ready"),
      conn("79j7kn9tkjt8rwss", "usb", "ready"),
    ]);
    expect(suggestedUsbSerial(dual)).toBe("79j7kn9tkjt8rwss");
    // 首选已是 USB ⇒ 不提示。
    const usbFirst = dev("79j7kn9tkjt8rwss", [conn("79j7kn9tkjt8rwss", "usb", "ready")]);
    expect(suggestedUsbSerial(usbFirst)).toBeNull();
    // 首选无线、USB offline ⇒ 不提示（休眠的 USB 不作数）。
    const usbSleeping = dev("192.168.2.90:41901", [
      conn("192.168.2.90:41901", "wireless", "ready"),
      conn("79j7kn9tkjt8rwss", "usb", "offline"),
    ]);
    expect(suggestedUsbSerial(usbSleeping)).toBeNull();
    // 纯无线（无 USB）⇒ 不提示。
    const wirelessOnly = dev("192.168.2.90:41901", [conn("192.168.2.90:41901", "wireless", "ready")]);
    expect(suggestedUsbSerial(wirelessOnly)).toBeNull();
  });
});

describe("sessionStatus", () => {
  it("gives_every_phase_its_own_writing_never_a_generic_connection_failure", () => {
    const cases: [MirrorSession, string | null][] = [
      [idleSession(), null],
      [{ ...idleSession(), phase: "connecting" }, "正在启动镜像窗口…"],
      [
        { ...idleSession(), phase: "streaming", first_frame: "unknown" },
        "画面正在启动…若几秒后仍未出现，请检查手机屏幕是否亮起并确认授权。",
      ],
      [
        { ...idleSession(), phase: "streaming", first_frame: "reached" },
        "镜像正在运行。关闭镜像窗口即可结束本次会话。",
      ],
      [{ ...idleSession(), phase: "unauthorized" }, "手机尚未允许这台电脑进行调试，请解锁手机后重新允许。"],
      [{ ...idleSession(), phase: "offline" }, "手机当前处于离线状态，请重新插拔数据线或重新连接无线调试。"],
      [{ ...idleSession(), phase: "paired" }, "无线设备已配对并连接，可以开始镜像。"],
      [{ ...idleSession(), phase: "failed" }, "镜像会话失败，请重新检查连接后再试。"],
    ];
    for (const [session, expected] of cases) {
      expect(sessionStatus(session), `phase: ${session.phase}`).toBe(expected);
    }
    const writings = cases.map(([, text]) => text);
    expect(new Set(writings).size).toBe(writings.length);
  });

  it("prefers_the_backend_error_copy_over_the_local_fallback", () => {
    const session: MirrorSession = {
      phase: "failed",
      serial: "phone",
      first_frame: "unknown",
      error: { code: "x", message: "设备已断开", recovery: "重新连接后再试" },
    };
    expect(sessionStatus(session)).toBe("设备已断开 重新连接后再试");
  });
});

describe("supportText and capabilitySummary", () => {
  it("never_turns_an_unknown_capability_into_a_yes_or_no", () => {
    expect(supportText(null, "支持", "不支持", "未知")).toBe("未知");
    expect(supportText(true, "支持", "不支持", "未知")).toBe("支持");
    expect(supportText(false, "支持", "不支持", "未知")).toBe("不支持");
  });

  it("summarizes_capabilities_with_honest_unknowns", () => {
    const capabilities: DeviceCapabilities = {
      serial: "phone",
      label: "Xiaomi M2104K10AC",
      android_release: "13",
      sdk: 33,
      mirroring_supported: true,
      audio_forwarding_supported: null,
      notices: [],
    };
    const summary = capabilitySummary(capabilities);
    expect(summary).toContain("Xiaomi M2104K10AC");
    expect(summary).toContain("Android 13");
    expect(summary).toContain("画面可以镜像到电脑");
    expect(summary).toContain("手机声音能否转发还无法确认");
  });
});

describe("lockSummary", () => {
  it("separates_secure_locks_from_simple_locks", () => {
    const base: DeviceLockReport = {
      keyguard: "locked",
      secure_lock: true,
      screen: "awake",
      explanation: "",
      recovery: "",
    };
    expect(lockSummary(base)).toBe("已锁屏（需要解锁凭据） · 屏幕已点亮");
    expect(lockSummary({ ...base, secure_lock: false })).toBe("锁屏中 · 屏幕已点亮");
    expect(lockSummary({ ...base, secure_lock: null, screen: "unknown" })).toBe(
      "锁屏中 · 屏幕状态未知",
    );
    expect(lockSummary({ ...base, keyguard: "unlocked", screen: "asleep" })).toBe(
      "已解锁 · 屏幕已关闭",
    );
  });
});

describe("lockTag", () => {
  it("renders_short_tag_for_each_lock_state", () => {
    const base: DeviceLockReport = {
      keyguard: "unlocked",
      secure_lock: false,
      screen: "awake",
      explanation: "",
      recovery: "",
    };
    expect(lockTag(base)).toBe("已解锁 · 亮屏");
    expect(lockTag({ ...base, keyguard: "locked", secure_lock: true, screen: "awake" })).toBe(
      "安全锁屏 · 亮屏",
    );
    expect(lockTag({ ...base, keyguard: "locked", screen: "asleep" })).toBe("已锁屏 · 熄屏");
    expect(lockTag({ ...base, keyguard: "unknown", screen: "unknown" })).toBe("锁屏未知 · 屏幕未知");
  });
});

describe("errorMessage", () => {
  it("joins_message_and_recovery_for_structured_backend_errors", () => {
    const error = { code: "c", message: "无法启动", recovery: "请重试" };
    expect(errorMessage(error, "fallback")).toBe("无法启动 请重试");
  });

  it("falls_back_for_plain_strings_and_unknown_shapes", () => {
    expect(errorMessage("字符串错误", "fallback")).toBe("字符串错误");
    expect(errorMessage(new Error("boom"), "fallback")).toBe("fallback");
    expect(errorMessage(undefined, "fallback")).toBe("fallback");
  });
});

describe("formatBytes", () => {
  it("uses_human_readable_units", () => {
    expect(formatBytes(512)).toBe("512 字节");
    expect(formatBytes(15_580)).toBe("15 KB");
    expect(formatBytes(6_815_792)).toBe("6.5 MB");
  });
});

describe("relativeTime", () => {
  it("describes_recency_without_precision_theory", () => {
    const now = Date.now() / 1000;
    expect(relativeTime(0)).toBe("使用时间未知");
    expect(relativeTime(now - 30)).toBe("刚刚使用");
    expect(relativeTime(now - 5 * 60)).toBe("5 分钟前使用");
    expect(relativeTime(now - 3 * 3600)).toBe("3 小时前使用");
    expect(relativeTime(now - 86400)).toBe("昨天使用");
    expect(relativeTime(now - 3 * 86400)).toBe("3 天前使用");
  });
});

describe("notificationTime", () => {
  it("shows_time_only_for_today_and_date_for_other_days", () => {
    const now = new Date(2026, 9, 2, 15, 0).getTime();
    // 当天上午的通知：只显示时刻。
    const morning = new Date(2026, 9, 2, 9, 5).getTime();
    expect(notificationTime(morning, now)).toBe("09:05");
    // 昨天的通知：带日期。
    const yesterday = new Date(2026, 9, 1, 23, 59).getTime();
    expect(notificationTime(yesterday, now)).toBe("10-01 23:59");
  });

  it("returns an empty string for missing or invalid posted timestamps instead of 1970 dates", () => {
    expect(notificationTime(0)).toBe("");
    expect(notificationTime(-1)).toBe("");
    expect(notificationTime(Number.NaN)).toBe("");
    expect(notificationTime(Number.POSITIVE_INFINITY)).toBe("");
  });
});

describe("notificationIdentity (通知去重身份)", () => {
  it("prefers the backend key and falls back to pkg/posted/title for keyless payloads", () => {
    expect(
      notificationIdentity({ pkg: "com.tencent.mm", app: "微信", title: "a", text: "", posted: 1, key: "k-1" }),
    ).toBe("key:k-1");
    const keyless = { pkg: "com.tencent.mm", app: "微信", title: "a", text: "", posted: 1 };
    expect(notificationIdentity(keyless)).toBe("noid:com.tencent.mm:1:a");
  });

  it("treats repeated pushes with the same key as one identity even if text changes", () => {
    const first = { pkg: "p", app: "app", title: "t", text: "旧内容", posted: 100, key: "k" };
    const second = { pkg: "p", app: "app", title: "t", text: "新内容", posted: 101, key: "k" };
    expect(notificationIdentity(first)).toBe(notificationIdentity(second));
    // 无 key 通道：标题或时间不同即视为另一条。
    expect(
      notificationIdentity({ pkg: "p", app: "app", title: "t1", text: "", posted: 100 }),
    ).not.toBe(
      notificationIdentity({ pkg: "p", app: "app", title: "t2", text: "", posted: 100 }),
    );
  });
});

describe("verificationCode (P0-1 保守提取)", () => {
  it("extracts codes only from explicit verification contexts", () => {
    expect(verificationCode("您的验证码是 492817，5 分钟内有效。")).toBe("492817");
    expect(verificationCode("校验码：1234")).toBe("1234");
    expect(verificationCode("Your verification code is 849201")).toBe("849201");
    expect(verificationCode("one-time password: 654321")).toBe("654321");
    expect(verificationCode("OTP 是 334455")).toBe("334455");
  });
  it("never mistakes amounts, phone numbers or bare digits for codes", () => {
    expect(verificationCode("转账金额 1234 元")).toBeNull();
    expect(verificationCode("13800138000")).toBeNull();
    expect(verificationCode("安全补丁可下载")).toBeNull();
    expect(verificationCode("订单号 20261125123456789")).toBeNull();
    // 9 位数字不能截前 8 位冒充验证码。
    expect(verificationCode("验证码 123456789")).toBeNull();
    expect(verificationCode("")).toBeNull();
  });
});

describe("screenshot and recording file names", () => {
  it("keeps_file_names_ascii_only_so_the_backend_whitelist_accepts_them", () => {
    const now = new Date(2026, 8, 28, 20, 5, 9);
    expect(screenshotFileName(now)).toBe("MirrorDock-20260928-200509.png");
    expect(recordingFileName(now)).toBe("MirrorDock-20260928-200509.mp4");
  });

  it("tags_batch_screenshot_names_with_the_serial_so_same_second_devices_do_not_collide", () => {
    const now = new Date(2026, 8, 28, 20, 5, 9);
    // USB 序列号原样保留。
    expect(screenshotFileNameForDevice(now, "ABC123")).toBe("MirrorDock-20260928-200509-ABC123.png");
    // 无线地址里的冒号换成短横线；连续点压缩成单点，绕开「..」白名单拒绝。
    expect(screenshotFileNameForDevice(now, "192.168.1.8:5555")).toBe("MirrorDock-20260928-200509-192.168.1.8-5555.png");
  });
});

describe("readOptions", () => {
  it("backfills_new_fields_for_older_stored_settings", () => {
    localStorage.setItem(
      "mirrordock.sessionOptions",
      JSON.stringify({ quality: "sharp", rotation: 90, fullscreen: true, always_on_top: false }),
    );
    expect(readOptions()).toEqual({
      quality: "sharp",
      video_codec: "h264",
      rotation: 90,
      fullscreen: true,
      always_on_top: false,
      keep_awake: true,
      record: false,
      clipboard_autosync: true,
      audio: true,
      mic_audio: false,
      shortcut_mod: null,
      show_touches: false,
      keyboard_uhid: true,
      read_only: false,
      max_fps: null,
      desktop_mode: false,
      desktop_app: null,
      camera_source: false,
    });
  });

  it("drops_invalid_shortcut_modifiers_from_older_stored_settings", () => {
    // 修饰键只允许白名单值：被篡改或过期的值回落到 scrcpy 默认（null）。
    localStorage.setItem(
      "mirrordock.sessionOptions",
      JSON.stringify({ quality: "balanced", video_codec: "vp9", rotation: 0, fullscreen: false, always_on_top: false, shortcut_mod: "--video-codec=h265", show_touches: true, read_only: true }),
    );
    const options = readOptions();
    expect(options.video_codec).toBe("h264");
    expect(options.shortcut_mod).toBeNull();
    expect(options.show_touches).toBe(true);
    expect(options.read_only).toBe(true);
    expect(options.keyboard_uhid).toBe(true);
  });

  it("rejects_invalid_stored_values_and_returns_defaults", () => {
    localStorage.setItem("mirrordock.sessionOptions", JSON.stringify({ quality: "ultra" }));
    expect(readOptions().quality).toBe("balanced");
    localStorage.setItem("mirrordock.sessionOptions", "{not json");
    expect(readOptions().quality).toBe("balanced");
  });
});

describe("readDesktopPrefs", () => {
  it("keeps_valid_per_device_entries_and_drops_broken_ones", () => {
    localStorage.setItem(
      "mirrordock.desktopPrefs",
      JSON.stringify({
        phoneA: { desktop_mode: true, desktop_app: "com.android.browser" },
        phoneB: { desktop_mode: false, desktop_app: "  " },
        phoneC: { desktop_app: "com.x" }, // 缺 desktop_mode → 整条丢弃
        phoneD: "garbage",
      }),
    );
    expect(readDesktopPrefs()).toEqual({
      phoneA: { desktop_mode: true, desktop_app: "com.android.browser" },
      phoneB: { desktop_mode: false, desktop_app: null },
    });
  });

  it("returns_empty_prefs_for_missing_or_corrupt_storage", () => {
    expect(readDesktopPrefs()).toEqual({});
    localStorage.setItem("mirrordock.desktopPrefs", "{not json");
    expect(readDesktopPrefs()).toEqual({});
    localStorage.setItem("mirrordock.desktopPrefs", JSON.stringify([1, 2]));
    expect(readDesktopPrefs()).toEqual({});
  });
});

describe("composeOptionsWithDesktop", () => {
  const global = {
    quality: "balanced" as const,
    video_codec: "h264" as const,
    rotation: 0,
    fullscreen: false,
    always_on_top: false,
    keep_awake: true,
    record: false,
    clipboard_autosync: true,
    audio: true,
    mic_audio: false,
    shortcut_mod: null,
    show_touches: false,
    keyboard_uhid: true,
    read_only: false,
    max_fps: null,
    desktop_mode: false,
    desktop_app: null,
    camera_source: true,
  };

  it("returns_global_options_untouched_when_device_has_no_pref", () => {
    expect(composeOptionsWithDesktop(global, null)).toBe(global);
  });

  it("applies_device_desktop_pref_and_enforces_camera_exclusion", () => {
    const effective = composeOptionsWithDesktop(global, { desktop_mode: true, desktop_app: "com.android.browser" });
    expect(effective.desktop_mode).toBe(true);
    expect(effective.desktop_app).toBe("com.android.browser");
    // 桌面模式与摄像头画面互斥：设备开了桌面模式，全局的摄像头源不再下发。
    expect(effective.camera_source).toBe(false);
    // 全局对象不被修改。
    expect(global.camera_source).toBe(true);
    expect(global.desktop_mode).toBe(false);
  });

  it("hides_desktop_app_while_device_desktop_mode_is_off", () => {
    const pref = { desktop_mode: false, desktop_app: "com.android.browser" };
    const effective = composeOptionsWithDesktop({ ...global, desktop_mode: true }, pref);
    expect(effective.desktop_mode).toBe(false);
    expect(effective.desktop_app).toBeNull();
    // 摄像头源不被误伤。
    expect(effective.camera_source).toBe(true);
  });
});

describe("buildDesktopPrefDevices", () => {
  // state 必须是 DeviceState 联合类型，不能是宽泛的 string —— 否则 tsc 会拒收
  // 这个夹具（Type 'string' is not assignable to type 'DeviceState'）。
  type DeviceStateLiteral = "ready" | "unauthorized" | "offline" | "unknown";
  const adbDevice = (
    serial: string,
    physical: string | null,
    state: DeviceStateLiteral,
    label = serial,
  ) => ({
    serial,
    label,
    state,
    physical_serial: physical,
    connections: [] as { serial: string; kind: "usb" | "wireless"; state: DeviceStateLiteral }[],
  });

  it("lists_single_ready_device_so_per_device_module_is_always_visible", () => {
    // X10-72 回归：旧实现单设备时不渲染设备选择器，用户以为桌面模式是全局开关。
    const devices = buildDesktopPrefDevices({
      adbDevices: [adbDevice("usb-1", "PHYS1", "ready", "Pixel 8")],
      labels: { "usb-1": "Pixel 8" },
    });
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ serial: "usb-1", label: "Pixel 8", state: "ready", configured: false, streaming: false });
  });

  it("merges_usb_and_wireless_endpoints_of_same_physical_device", () => {
    // 同一台手机的 USB 与无线端点应合并成一行，且优先保留 ready 的那条。
    const devices = buildDesktopPrefDevices({
      adbDevices: [
        adbDevice("192.168.1.9:44093", "PHYS1", "offline", "Pixel 8"),
        adbDevice("usb-1", "PHYS1", "ready", "Pixel 8"),
      ],
    });
    expect(devices).toHaveLength(1);
    expect(devices[0].serial).toBe("usb-1");
    expect(devices[0].state).toBe("ready");
  });

  it("keeps_offline_and_unauthorized_devices_so_user_can_preconfigure_them", () => {
    // 未插线/未授权的设备也要能提前配置桌面模式，否则「按设备设置」名不副实。
    const devices = buildDesktopPrefDevices({
      adbDevices: [
        adbDevice("usb-1", "PHYS1", "ready", "Pixel 8"),
        adbDevice("usb-2", "PHYS2", "unauthorized", "Galaxy"),
        adbDevice("usb-3", "PHYS3", "offline", "旧手机"),
      ],
    });
    expect(devices.map((d) => d.serial)).toEqual(["usb-1", "usb-2", "usb-3"]);
    expect(devices[1].state).toBe("unauthorized");
    expect(devices[2].state).toBe("offline");
  });

  it("includes_session_devices_and_devices_with_stored_prefs_even_when_absent_from_adb", () => {
    // 配置持久化在本地；设备长期没插也必须能找回入口，否则用户无法调整或清理。
    const devices = buildDesktopPrefDevices({
      adbDevices: [],
      sessionSerials: ["session-serial"],
      prefs: { "old-wireless:1234": { desktop_mode: true, desktop_app: "com.android.browser" } },
    });
    const serials = devices.map((d) => d.serial).sort();
    expect(serials).toEqual(["old-wireless:1234", "session-serial"]);
    expect(devices.find((d) => d.serial === "session-serial")?.streaming).toBe(true);
    expect(devices.find((d) => d.serial === "old-wireless:1234")?.configured).toBe(true);
  });

  it("marks_configured_and_streaming_flags_independently", () => {
    const devices = buildDesktopPrefDevices({
      adbDevices: [adbDevice("usb-1", "PHYS1", "ready", "Pixel 8")],
      sessionSerials: ["usb-1"],
      // X10-84：pref 键统一为 physical_serial；这里存到 PHYS1 才会被识别为已配置。
      prefs: { PHYS1: { desktop_mode: true, desktop_app: null } },
    });
    expect(devices[0]).toMatchObject({ streaming: true, configured: true, pref_key: "PHYS1" });
  });

  it("uses_physical_serial_as_pref_key_regardless_of_endpoint", () => {
    // X10-84 回归：无线端点（adb-xxx._adb-tls-connect._tcp）会变，
    // 但 pref 必须按稳定 physical_serial 命中——这是「选了应用仍白屏」的根因修复。
    const wireless = adbDevice("adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp", "qc8d8tonbmmzm7qs", "ready", "Redmi");
    const devices = buildDesktopPrefDevices({
      adbDevices: [wireless],
      sessionSerials: ["adb-qc8d8tonbmmzm7qs-rQWqVr._adb-tls-connect._tcp"],
      prefs: { qc8d8tonbmmzm7qs: { desktop_mode: true, desktop_app: "com.netease.dhxy.qihoo" } },
    });
    expect(devices[0].pref_key).toBe("qc8d8tonbmmzm7qs");
    expect(devices[0].configured).toBe(true);
    expect(devices[0].streaming).toBe(true);
  });

  it("returns_empty_when_no_device_is_known", () => {
    // 空列表是"回落全局默认"的唯一合法条件，UI 依赖它决定是否显示设备清单。
    expect(buildDesktopPrefDevices({ adbDevices: [] })).toEqual([]);
  });

  it("merges_mdns_endpoint_and_short_physical_id_into_one_row", () => {
    // X10-87 回归：用户只连过 2 台设备，桌面模式列表却显示 5 条——
    // 同一物理设备的 mDNS 端点（adb-xxx-..._tcp）与短物理 id 被当成两台。
    // 归一化后必须合并为一行。
    const devices = buildDesktopPrefDevices({
      adbDevices: [],
      prefs: {
        "79j7kn9tkjt8rwss": { desktop_mode: true, desktop_app: null },
        "adb-79j7kn9tkjt8rwss-rF7qH8._adb-tls-connect._tcp": { desktop_mode: true, desktop_app: null },
      },
    });
    // 两个键同属一台物理设备 → 只应有一行。
    expect(devices).toHaveLength(1);
    expect(devices[0].pref_key).toBe("79j7kn9tkjt8rwss");
  });
});

describe("device nicknames (X10-88)", () => {
  it("stores_and_clears_nicknames_by_physical_key", () => {
    localStorage.removeItem("mirrordock.deviceNicknames");
    let nicknames = writeDeviceNickname("PHYS1", "我的主力机");
    expect(nicknames["PHYS1"]).toBe("我的主力机");
    // 空串 = 清除备注，回落到型号名。
    nicknames = writeDeviceNickname("PHYS1", "   ");
    expect(nicknames["PHYS1"]).toBeUndefined();
  });

  it("reads_back_persisted_nicknames", () => {
    localStorage.setItem("mirrordock.deviceNicknames", JSON.stringify({ PHYS2: "备用机" }));
    expect(readDeviceNicknames()["PHYS2"]).toBe("备用机");
  });
});

describe("App rendering", () => {
  it("x10_228_aurora_shell_keeps_primary_workspaces_and_real_home_actions", async () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "设备中心" })).toBeInTheDocument();
    const sidebar = screen.getByRole("complementary", { name: "主导航" });
    expect(within(sidebar).getByRole("button", { name: "文件中心" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: "应用与安装" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: /工具箱/ })).toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: "文件管理" })).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll(".quick-grid .quick-tile")).toHaveLength(8));
    expect(screen.getByRole("heading", { name: "最近任务" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "设备健康" })).toBeInTheDocument();
    expect(screen.getByText(/系统与本机引擎状态/)).toBeInTheDocument();

    fireEvent.click(within(sidebar).getByRole("button", { name: "文件中心" }));
    fireEvent.click(screen.getByRole("tab", { name: "手机存储" }));
    await screen.findByRole("heading", { name: "文件中心" });
    expect(screen.getByRole("tab", { name: "手机存储" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(within(sidebar).getByRole("button", { name: "应用与安装" }));
    expect(screen.getByRole("heading", { name: "应用与安装" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /已安装应用/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /APK 安装队列/ })).toBeInTheDocument();
  });

  it("x10_228_settings_search_jumps_to_matching_group_and_help_recovery_sets_query", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "设置" }));
    const search = screen.getByRole("searchbox", { name: "搜索设置分组" });
    fireEvent.change(search, { target: { value: "UHID" } });
    expect(screen.getByRole("button", { name: "镜像窗口" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: /^镜像窗口/ })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "没有这个设置项xyz" } });
    expect(screen.getByRole("heading", { name: "没有匹配的设置分组" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));

    fireEvent.click(within(sidebar).getByRole("button", { name: "帮助中心" }));
    fireEvent.click(screen.getByRole("button", { name: "镜像黑屏 →" }));
    expect(screen.getByRole("searchbox", { name: "搜索帮助主题或错误现象" })).toHaveValue("黑屏");
    expect(screen.getByText("黑屏与被屏蔽的操作")).toBeInTheDocument();
  });

  it("coverage_index_lists_real_views_and_jumps_to_desktop_settings", async () => {
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: "全部功能" })[0]);
    expect(await screen.findByRole("heading", { name: "全部功能" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^设置 ·/ })).toHaveLength(8);
    const search = screen.getByRole("textbox", { name: "搜索全部功能" });
    fireEvent.change(search, { target: { value: "桌面模式" } });
    fireEvent.click(screen.getByRole("button", { name: /设置 · 设备与桌面模式/ }));
    await screen.findByRole("heading", { name: "设置" });
    expect(screen.getByRole("button", { name: /设备与桌面模式/ })).toHaveAttribute("aria-current", "page");
  });

  it("persists_the_selected_ui_theme_without_touching_device_state", async () => {
    render(<App />);
    // 主题外壳不是设备状态机：没有设备时首页仍如实写空态，不伪造连接。
    // X10-221：首页面板改为条件挂载，这条空态断言必须在切到设置之前完成；
    // 空态要等异步设备检查结束（!isChecking）才挂载，因此用 findBy 等待。
    expect(await screen.findByText("在电脑上安心使用手机")).toBeInTheDocument();
    // X10-153：侧栏改为重构预览结构（side-scroll 内多组静态导航），用侧栏 aside 作用域。
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "设置" }));
    // v2.5：主题切换入口在顶栏「主题 · …」菜单里（menuitemradio）。
    fireEvent.click(await screen.findByRole("button", { name: /切换外观主题/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /深空 Midnight/ }));

    expect(document.documentElement.dataset.theme).toBe("b");
    expect(localStorage.getItem("mirrordock.uiTheme")).toBe("b");
  });

  it("resets_scroll_on_view_entry_and_restores_it_when_returning", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    const scroll = document.querySelector<HTMLElement>(".main-area");
    expect(scroll).not.toBeNull();
    if (!scroll) return;
    let storedTop = 640;
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => storedTop,
      set: (value) => { storedTop = value; },
    });

    fireEvent.click(within(sidebar).getByRole("button", { name: "应用管理" }));
    await screen.findByRole("heading", { name: "应用与安装" });
    storedTop = 640;
    fireEvent.click(within(sidebar).getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "设置" });
    await waitFor(() => expect(storedTop).toBe(0));

    storedTop = 280;
    fireEvent.click(within(sidebar).getByRole("button", { name: "应用管理" }));
    await waitFor(() => expect(storedTop).toBe(640));
  });

  it("keeps_a_compact_count_badge_for_collapsed_notification_navigation", async () => {
    localStorage.setItem("mirrordock.notifyKeep", "1");
    localStorage.setItem("mirrordock.notifyLog", JSON.stringify(Array.from({ length: 50 }, (_, index) => ({
      pkg: "com.example", app: "Example", title: `通知 ${index}`, text: "内容", posted: index, key: `n-${index}`,
    }))));
    render(<App />);
    const sidebar = openAllToolsForTest();
    const notifyButton = await within(sidebar).findByRole("button", { name: /50 条通知/ });
    const badge = within(notifyButton).getByText("50");
    expect(badge).toHaveClass("nav-count");
    expect(badge).toHaveAttribute("aria-label", "50 条通知");
    expect(JSON.parse(localStorage.getItem("mirrordock.notifyLog") ?? "[]")).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "折叠侧栏" }));
    expect(document.querySelector(".app-shell")).toHaveClass("rail-collapsed");
    expect(within(notifyButton).getByText("50")).toBe(badge);
  });

  it("notification_filters_only_visible_rows_and_keeps_all_history_when_cleared", async () => {
    localStorage.setItem("mirrordock.notifyKeep", "1");
    localStorage.setItem("mirrordock.notifyLog", JSON.stringify([
      { pkg: "com.tencent.mm", app: "微信", title: "项目组", text: "今晚评审改到 20:00", posted: Date.now(), key: "n1", replyable: true },
      { pkg: "com.android.mms", app: "信息", title: "验证码", text: "登录验证码 483920，五分钟内有效", posted: Date.now(), key: "n2", replyable: true },
      { pkg: "com.example.news", app: "资讯", title: "系统通知", text: "你关注的创作者发布了新作品", posted: Date.now(), key: "n3", replyable: false },
    ]));
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
    // X10-213：标题与正文在新 DOM 中分置于 <b> 与文本节点，分别断言。
    expect(await screen.findByText("项目组")).toBeInTheDocument();
    expect(screen.getByText(/今晚评审改到 20:00/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "验证码" }));
    expect(screen.getByText(/登录验证码 483920/)).toBeInTheDocument();
    expect(screen.queryByText(/今晚评审改到 20:00/)).not.toBeInTheDocument();
    expect(screen.queryByText(/你关注的创作者发布了新作品/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "可回复" }));
    expect(screen.queryByText(/今晚评审改到 20:00/)).toBeInTheDocument();
    expect(screen.getByText(/登录验证码 483920/)).toBeInTheDocument();
    expect(screen.queryByText(/你关注的创作者发布了新作品/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部通知" }));
    expect(screen.getByText(/今晚评审改到 20:00/)).toBeInTheDocument();
    expect(screen.getByText(/你关注的创作者发布了新作品/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("mirrordock.notifyLog") ?? "[]")).toHaveLength(3);
  });

  it("notification_reply_and_clear_call_the_companion_and_report_success", async () => {
    localStorage.setItem("mirrordock.notifyKeep", "1");
    localStorage.setItem("mirrordock.notifyLog", JSON.stringify([
      { pkg: "com.tencent.mm", app: "微信", title: "项目组", text: "今晚评审", posted: Date.now(), key: "n1", replyable: true },
    ]));
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "companion_notification_reply") return Promise.resolve(true);
      if (cmd === "companion_notification_clear") {
        expect(args).toEqual({ key: "n1" });
        return Promise.resolve(true);
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));

    fireEvent.click(await screen.findByText("快捷回复"));
    const input = await screen.findByPlaceholderText("回复 微信…");
    fireEvent.change(input, { target: { value: "收到，马上处理" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("回复已发送到手机。")).toBeInTheDocument();
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "companion_notification_reply");
      expect(call?.[1]).toMatchObject({ key: "n1", text: "收到，马上处理" });
    });

    fireEvent.click(screen.getByRole("button", { name: "清除这条通知" }));
    expect(await screen.findByText("已清除该通知，手机同步移除。")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".notify-item")).not.toBeInTheDocument());
  });

  it("notification_reply_ignores_enter_during_ime_composition_and_exposes_an_accessible_label", async () => {
    localStorage.setItem("mirrordock.notifyKeep", "1");
    localStorage.setItem("mirrordock.notifyLog", JSON.stringify([
      { pkg: "com.tencent.mm", app: "微信", title: "项目组", text: "今晚评审", posted: Date.now(), key: "n1", replyable: true },
    ]));
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "companion_notification_reply") return Promise.resolve(true);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));

    fireEvent.click(await screen.findByText("快捷回复"));
    // 输入框同时具备可见 placeholder 与无障碍名（屏幕阅读器不报「edit text」无名控件）。
    const input = await screen.findByLabelText("回复 微信");
    expect(input).toHaveAttribute("placeholder", "回复 微信…");
    fireEvent.change(input, { target: { value: "好的" } });

    // 中文输入法选词阶段的 Enter（isComposing=true）不得触发发送。
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await Promise.resolve();
    expect(invokeMock.mock.calls.find(([cmd]) => cmd === "companion_notification_reply")).toBeUndefined();

    // 组合结束后的正常 Enter 才发送。
    fireEvent.keyDown(input, { key: "Enter", isComposing: false });
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "companion_notification_reply");
      expect(call?.[1]).toMatchObject({ key: "n1", text: "好的" });
    });
  });

  it("notification_history_dedupes_repeated_entries_on_restore", async () => {
    localStorage.setItem("mirrordock.notifyKeep", "1");
    // 持久化日志的真实顺序为最新在前；同 key 的旧条目排在后面，恢复时应被折叠。
    localStorage.setItem("mirrordock.notifyLog", JSON.stringify([
      { pkg: "com.tencent.mm", app: "微信", title: "项目组", text: "重复推送", posted: 1001, key: "dup" },
      { pkg: "com.tencent.mm", app: "微信", title: "项目组", text: "第一条", posted: 1000, key: "dup" },
      { pkg: "com.smzdm", app: "什么值得买", title: "优惠提醒", text: "好价", posted: 2000, key: "other" },
    ]));
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
    const items = await screen.findAllByRole("article");
    expect(items).toHaveLength(2);
    // 同 key 去重保留最新一条（监听/恢复路径均为后写覆盖前写）；正文与标题在同一 <p> 内混排，用正则匹配。
    expect(screen.getByText(/重复推送/)).toBeInTheDocument();
    expect(screen.queryByText(/第一条/)).not.toBeInTheDocument();
  });

  it("keymap_capture_is_cancelled_when_navigating_away_and_does_not_swallow_keys_on_other_views", async () => {
    window.history.replaceState(null, "", "/legacy.html#keymap");
    render(<App />);
    const sidebar = openAllToolsForTest();
    expect(within(sidebar).queryByRole("button", { name: "按键映射" })).not.toBeInTheDocument();

    // 捕获按键的编辑器仅在存在激活方案时渲染，先新建一个本机方案。
    fireEvent.click(await screen.findByRole("button", { name: "＋ 新建方案" }));
    const captureButton = await screen.findByRole("button", { name: "捕获按键" });
    fireEvent.click(captureButton);
    expect(screen.getByRole("button", { name: "请按下任意键…" })).toBeInTheDocument();

    // 切到其他视图：openView 必须解除全局捕获。
    fireEvent.click(within(sidebar).getByRole("button", { name: "设备中心" }));
    fireEvent.keyDown(document, { key: "k" });

    // 通过保留的开发直链回到按键映射页：捕获态已取消，首页按的 k 没有被吞成映射键。
    window.location.hash = "#keymap";
    expect(await screen.findByRole("button", { name: "捕获按键" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^物理键：/ })).not.toBeInTheDocument();
  });

  describe("notify center prototype (X10-213 notifyPage)", () => {
    beforeEach(() => {
      window.localStorage.clear();
      invokeMock.mockImplementation(baseInvoke);
    });

    it("shows the unconnected surface empty state and disables the head danger clear button", async () => {
      render(<App />);
      const sidebar = openAllToolsForTest();
      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
      expect(await screen.findByRole("heading", { name: "连接手机并授权通知读取" })).toBeVisible();
      expect(screen.getByText(/Android 只允许通过/)).toBeInTheDocument();
      expect(screen.getByText(/电脑端不能代替/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "查看连接帮助" }));
      expect(await screen.findByRole("heading", { name: "连接与授权" })).toBeInTheDocument();

      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
      const clearAll = await screen.findByRole("button", { name: "页面操作：清空通知" });
      expect(clearAll).toBeDisabled();
      expect(clearAll).toHaveClass("btn-danger");
    });

    it("switches to the connected empty state once the companion channel reports connected", async () => {
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "companion_pairing_status") {
          return Promise.resolve({ phase: "connected", resident: true, events: [], offer: null });
        }
        return baseInvoke(cmd);
      });
      render(<App />);
      const sidebar = openAllToolsForTest();
      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
      expect(await screen.findByRole("heading", { name: "当前没有通知" })).toBeVisible();
      expect(
        screen.getByText("新通知到达时会显示在这里。是否保留最近记录由下方选项控制。"),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "查看连接帮助" })).not.toBeInTheDocument();
    });

    it("renders notify-item structure and the head danger button clears every notification", async () => {
      const notification = {
        pkg: "com.tencent.mm", app: "微信", title: "文件传输助手",
        text: "你有一个新文件", posted: Date.now(), key: "n-key-1", replyable: true,
      };
      // 历史通知恢复以「本机保留通知」开关为闸门，两键必须同设。
      window.localStorage.setItem("mirrordock.notifyKeep", "1");
      window.localStorage.setItem("mirrordock.notifyLog", JSON.stringify([notification]));
      render(<App />);
      const sidebar = openAllToolsForTest();
      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));

      const item = await screen.findByRole("article");
      expect(item.querySelector(".notify-app")?.textContent).toBe("微");
      expect(item.querySelector(".notify-content b")?.textContent).toBe("微信");
      expect(item.querySelector("time")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "打开应用" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "清除这条通知" })).toBeInTheDocument();

      const clearAll = screen.getByRole("button", { name: "页面操作：清空通知" });
      expect(clearAll).toBeEnabled();
      fireEvent.click(clearAll);
      await waitFor(() => expect(screen.queryByRole("article")).not.toBeInTheDocument());
      // clearNotifications() 无参时实际透传空对象（有 key 才传 { key }）。
      expect(invokeMock).toHaveBeenCalledWith("companion_notification_clear", {});
    });

    it("filters notifications by real app and clears the combined empty state", async () => {
      const now = Date.now();
      window.localStorage.setItem("mirrordock.notifyKeep", "1");
      window.localStorage.setItem("mirrordock.notifyLog", JSON.stringify([
        { pkg: "com.tencent.mm", app: "微信", title: "普通消息", text: "你好", posted: now, key: "n-wechat" },
        { pkg: "com.android.sms", app: "信息", title: "验证码", text: "验证码 123456", posted: now, key: "n-sms" },
      ]));
      render(<App />);
      const sidebar = openAllToolsForTest();
      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
      await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
      fireEvent.change(screen.getByRole("combobox", { name: "按应用筛选通知" }), { target: { value: "com.tencent.mm" } });
      await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
      expect(screen.getByText("微信", { selector: ".notify-content b" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^验证码$/ }));
      expect(await screen.findByRole("heading", { name: "当前筛选没有匹配的通知" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "查看全部通知" }));
      await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
    });

    it("keeps the prototype setting-row switch for local notification retention", async () => {
      render(<App />);
      const sidebar = openAllToolsForTest();
      fireEvent.click(within(sidebar).getByRole("button", { name: /通知中心/ }));
      expect(await screen.findByText("本机保留通知记录")).toBeInTheDocument();
      expect(
        screen.getByText("最多保留 50 条；关闭后重启应用即清空。预览不持久化任何通知内容。"),
      ).toBeInTheDocument();
      const toggle = screen.getByRole("checkbox", { name: "本机保留通知" });
      expect(toggle).not.toBeChecked();
      fireEvent.click(toggle);
      expect(toggle).toBeChecked();
      // toggleNotifyKeep 以 "1"/"0" 字符串持久化，而非 JSON 布尔。
      expect(window.localStorage.getItem("mirrordock.notifyKeep")).toBe("1");
    });
  });

  it("settings_groups_expose_their_own_heading_and_panel_relationship", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "设置" }));
    const groups = [
      ["外观主题", "外观主题", "settings-panel-appearance"],
      ["通用", "通用", "settings-panel-general"],
      ["镜像窗口", "镜像窗口", "settings-panel-mirror"],
      ["设备与桌面模式", "按设备设置 · 桌面模式", "settings-panel-desktop"],
      ["全局快捷键", "全局快捷键", "settings-panel-shortcuts"],
      ["版本与授权", "版本与授权", "settings-panel-license"],
      ["关于 MirrorDock", "关于 MirrorDock", "settings-panel-about"],
      ["运行日志", "运行日志", "settings-panel-logs"],
    ] as const;
    for (const [navName, headingName, panelId] of groups) {
      const button = within(document.querySelector(".settings-nav") as HTMLElement).getByRole("button", { name: new RegExp(navName) });
      expect(button).toHaveAttribute("aria-controls", panelId);
      fireEvent.click(button);
      const panel = document.getElementById(panelId);
      expect(panel).not.toHaveClass("panel-hidden");
      expect(panel?.querySelector("h2")?.textContent).toContain(headingName);
    }
  });

  it("switches_i4_style_function_views_and_keeps_unimplemented_capabilities_honest", async () => {
    window.history.replaceState(null, "", "/legacy.html");
    render(<App />);
    // X10-153：侧栏改为重构预览结构（side-scroll 内多组静态导航），用侧栏 aside 作用域。
    const sidebar = openAllToolsForTest();

    // 镜像一级页已取消：从设备中心打开会话弹层，原会话业务仍完整保留。
    fireEvent.click(screen.getAllByRole("button", { name: "会话控制" })[0]);
    expect(await screen.findByRole("heading", { name: "会话参数" })).toBeInTheDocument();

    fireEvent.click(within(sidebar).getByRole("button", { name: "投屏演示" }));
    // X10-204：对齐 V4 原型——permission-steps 三步带 + home-grid 双栏（演示设置/演示材料）。
    expect(await screen.findByRole("heading", { name: "演示设置" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "演示材料" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "显示触摸点" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "演示时保持唤醒" })).toBeInTheDocument();
    // X10-186/187/189/194：麦克风采集 + 演示文稿 + 激光笔/白板/多屏排版均已落地，
    // 三平台窗口移动（macOS 辅助功能 / Windows 免配 / Linux xdotool）如实标注。
    expect(screen.getByText("演示控制")).toBeInTheDocument();
    expect(screen.getByText("演示增强")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "激光笔" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "白板标注" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全部排列" })).toBeInTheDocument();
    expect(screen.getAllByText(/辅助功能/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/xdotool/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/尚未连接/).length).toBeGreaterThan(0);

    // 按键映射已从正常导航隐藏；保留 #keymap 直链与原实现供开发回归。
    window.location.hash = "#keymap";
    expect(await screen.findByRole("heading", { name: "我的方案" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "手机键盘设置" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "按键绑定预览" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "页面操作：新建方案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在手机上打开设置" })).toBeDisabled();
    expect(screen.getByText(/还没有键位方案/)).toBeInTheDocument();
    // 功能扩展保留：方案编辑器、测试面板、本机全局快捷键。
    expect(screen.getByRole("heading", { name: "方案编辑器" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "测试面板" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "本机全局快捷键" })).toBeInTheDocument();

    // X10-206：对齐 V4 原型 replayPage——home-grid 双栏（回放脚本 4 列表 /
    // 执行边界 kv surface + 停止按钮），页头为「导入」+「开始回放」双按钮。
    fireEvent.click(within(sidebar).getByRole("button", { name: "操作回放" }));
    expect(await screen.findByRole("heading", { name: "回放脚本" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "执行边界" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "步骤编辑器" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "页面操作：导入" })).toBeInTheDocument();
    const startReplay = screen.getByRole("button", { name: "页面操作：开始回放" });
    expect(startReplay).toBeDisabled();
    expect(screen.getByRole("button", { name: "停止回放" })).toBeDisabled();
    expect(screen.getByText(/还没有回放脚本/)).toBeInTheDocument();
    // 执行边界 3 行 kv 文案。
    expect(screen.getByText("输入授权")).toBeInTheDocument();
    expect(screen.getByText("需要已授权设备")).toBeInTheDocument();
    expect(screen.getByText("取消方式")).toBeInTheDocument();
    expect(screen.getByText("点击停止或移动鼠标")).toBeInTheDocument();
    expect(screen.getByText("敏感输入")).toBeInTheDocument();
    expect(screen.getByText("不记录密码与屏幕帧")).toBeInTheDocument();

    // X10-161：相册升级为 MediaStore 全机媒体库（图片 + 视频）。
    // 没有设备时依然诚实：提示尚未读取，不伪造照片列表。
    fireEvent.click(within(sidebar).getByRole("button", { name: "相册" }));
    expect(await screen.findByRole("heading", { name: "相册媒体库" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "连接手机后浏览相册" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "视频" })).toBeInTheDocument();

    // X10-134：应用管理升级为启动/卸载；卸载需要显式确认，旧「只读」文案已下线。
    // X10-159：静态说明移入帮助中心知识库，页面底部只显示动态状态（目标设备/进度）。
    fireEvent.click(within(sidebar).getByRole("button", { name: "应用管理" }));
    expect(await screen.findByText(/目标设备：/)).toBeInTheDocument();
    expect(screen.queryByText(/「打开」用系统默认入口启动应用/)).not.toBeInTheDocument();
    expect(screen.queryByText(/应用清单只读/)).not.toBeInTheDocument();
  });

  it("multi_view_merges_sessions_and_stops_the_selected_serial", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("serial-a", "Pixel A", "ready")] }));
      }
      if (cmd === "mirror_sessions") {
        return Promise.resolve([{ phase: "streaming", serial: "serial-a", first_frame: "reached", error: null }]);
      }
      if (cmd === "list_device_files" || cmd === "list_phone_files" || cmd === "list_file_directory" || cmd === "list_gallery_media" || cmd === "list_installed_apps") {
        return Promise.resolve([]);
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "多端与会话" }));
    const region = await screen.findByRole("region", { name: "设备与镜像会话" });
    expect(within(region).getByText("Pixel A")).toBeInTheDocument();
    expect(within(region).getByText(/首帧已到达/)).toBeInTheDocument();
    fireEvent.click(within(region).getByRole("button", { name: /^结束$/ }));
    await waitFor(() => expect(invokeMock.mock.calls.find(([cmd]) => cmd === "stop_mirroring")?.[1]).toMatchObject({ serial: "serial-a" }));
  });

  it("schedule_header_focuses_form_and_only_submit_creates_a_plan", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "定时录制" }));
    const header = await screen.findByRole("heading", { name: "工具箱" });
    expect(screen.getByRole("tab", { name: "定时录制" })).toHaveAttribute("aria-selected", "true");
    const headerActions = header.closest(".assistant-work-head") as HTMLElement;
    const headerButton = within(headerActions).getByRole("button", { name: "页面操作：添加计划" });
    const nameInput = screen.getByRole("textbox", { name: "计划名称" });
    fireEvent.click(headerButton);
    expect(nameInput).toHaveFocus();

    // X10-207：对齐 V4 原型 schedulePage——warn 横幅直接接 5 列表（含网络限制），
    // 外层无 section/section-head；空表给真实空态，表单含网络限制 select。
    expect(screen.getByText(/定时录制依赖已有设备与镜像会话/)).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "计划时间" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "录制时长" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "网络限制" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "状态" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "操作" })).toBeInTheDocument();
    expect(screen.getByText("还没有录制计划；填写下方表单添加。")).toBeInTheDocument();
    const networkSelect = screen.getByRole("combobox", { name: "网络限制" });
    expect(within(networkSelect).getByRole("option", { name: "仅 Wi-Fi" })).toBeInTheDocument();
    expect(within(networkSelect).getByRole("option", { name: "不限制" })).toBeInTheDocument();

    fireEvent.change(nameInput, { target: { value: "晚间录制" } });
    fireEvent.submit(screen.getByRole("form", { name: "添加录制计划" }));
    const planRow = (await screen.findByText("晚间录制 09:30")).closest("tr") as HTMLElement;
    // 默认草稿：15 分钟、仅 Wi-Fi、启用态；ops 含「立即录制/删除」与真实扩展「暂停」。
    expect(within(planRow).getByText("15 分钟")).toBeInTheDocument();
    expect(within(planRow).getByText("仅 Wi-Fi")).toBeInTheDocument();
    expect(within(planRow).getByText("已启用")).toBeInTheDocument();
    // X10-217：原型「立即检查」名不副实，改为动作直述「立即录制」。
    expect(within(planRow).getByRole("button", { name: "立即录制" })).toBeInTheDocument();
    expect(within(planRow).getByRole("button", { name: "暂停" })).toBeInTheDocument();
    expect(within(planRow).getByRole("button", { name: "删除计划：晚间录制" })).toBeInTheDocument();
    expect(screen.queryByText("还没有录制计划；填写下方表单添加。")).not.toBeInTheDocument();
  });

  it("capture_header_invokes_the_real_device_command_once", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "capture_screenshot") {
        return Promise.resolve({ file_name: "mirrordock-shot.png", path: "/tmp/MirrorDock/mirrordock-shot.png", bytes: 1024 });
      }
      if (cmd === "list_device_files" || cmd === "list_gallery_media") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "截图" }));
    const action = await screen.findByRole("button", { name: "立即截图" });
    fireEvent.click(action);
    expect(await screen.findByText("mirrordock-shot.png")).toBeInTheDocument();
    const calls = invokeMock.mock.calls.filter(([cmd]) => cmd === "capture_screenshot");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ serial: "phone" });
    expect(screen.queryByRole("searchbox", { name: "筛选本页内容" })).not.toBeInTheDocument();
  });

  it("x10_210_matches_prototype_capture_page_gallery_structure", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "capture_screenshot") {
        return Promise.resolve({ file_name: "mirrordock-shot.png", path: "/tmp/MirrorDock/mirrordock-shot.png", bytes: 1024 });
      }
      if (cmd === "list_device_files" || cmd === "list_gallery_media") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "截图" }));

    // 空态：原型 capturePage 无空态分支（4 条写死示例），实现给真实空态，不伪造历史文件。
    const headButton = await screen.findByRole("button", { name: "立即截图" });
    expect(screen.getByRole("heading", { name: "本机截图" })).toBeInTheDocument();
    expect(screen.getByText("0 个文件")).toBeInTheDocument();
    const openFolder = within(document.querySelector(".capture-overview") as HTMLElement).getAllByRole("button", { name: "打开文件夹" })[0];
    expect(openFolder).toBeDisabled();
    expect(screen.getByRole("heading", { name: "还没有截图文件" })).toBeInTheDocument();
    expect(screen.getByText(/缩略图为抽象占位/)).toBeInTheDocument();
    expect(document.querySelector(".gallery-item")).toBeNull();
    expect(document.querySelector(".gallery-grid")).toBeNull();

    // 截图后：对齐原型 gallery-grid > gallery-item（gallery-art + gallery-meta）的真实单项网格。
    fireEvent.click(headButton);
    const item = await screen.findByRole("button", { name: "在文件夹中显示 mirrordock-shot.png" });
    expect(item).toHaveClass("gallery-item");
    expect(item.querySelector(".gallery-art")).toHaveClass("one");
    expect(item.querySelector(".gallery-meta .truncate")).toHaveTextContent("mirrordock-shot.png");
    expect(within(item).getByText("1 KB")).toBeInTheDocument();
    expect(screen.getByText("1 个文件")).toBeInTheDocument();
    expect(openFolder).toBeEnabled();
    expect(screen.queryByRole("heading", { name: "还没有截图文件" })).not.toBeInTheDocument();
    // A1-04 撤销入口作为功能扩展保留在网格下方，仍走真实 delete_screenshot 命令。
    fireEvent.click(screen.getByRole("button", { name: "删除这张截图" }));
    await waitFor(() =>
      expect(invokeMock.mock.calls.find(([cmd]) => cmd === "delete_screenshot")?.[1]).toMatchObject({ fileName: "mirrordock-shot.png" }),
    );
  });

  it("apps_header_forces_a_fresh_device_list", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_apps") return Promise.resolve([]);
      if (cmd === "list_device_files" || cmd === "list_gallery_media") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "应用管理" }));
    const refresh = await screen.findByRole("button", { name: "页面操作：重新读取清单" });
    await waitFor(() => expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "list_device_apps")).toHaveLength(1));
    fireEvent.click(refresh);
    await waitFor(() => expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "list_device_apps")).toHaveLength(2));
  });

  it("pro_banner_focuses_real_activation_and_submits_from_pro_page", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "Pro / 激活" }));
    const bannerButton = await screen.findByRole("button", { name: "输入激活码" });
    const input = screen.getByRole("textbox", { name: "许可证密钥" });
    fireEvent.click(bannerButton);
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "MD1-PRO-PAGE" } });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "entitlement_activate") {
        return Promise.resolve({ edition: "pro", key_id: "k", expires_at: null });
      }
      return baseInvoke(cmd);
    });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "entitlement_activate");
      expect(call?.[1]).toEqual({ licenseKey: "MD1-PRO-PAGE" });
    });
  });

  // X10-72 回归：用户报告"多设备各自设置桌面模式看起来还是全局设置，找不到按设备
  // 设置的模块"。根因是设备选择器只在 sessionActive && 多会话时渲染。这里锁定：
  // **只有一台设备、且没有会话时**，按设备模块也必须可见，且必须写明归属设备。
  it("shows_the_per_device_desktop_module_even_with_a_single_device_and_no_session", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("usb-only", "Xiaomi M2104K10AC", "ready")] }));
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    // X10-221：桌面模式卡条件挂载，先进入设置的对应分组。
    await openSettingsGroup(/设备与桌面模式/);

    // 模块本身存在（不是藏在多会话条件下）。
    expect(await screen.findByText("按设备设置 · 桌面模式")).toBeInTheDocument();
    // 设备清单里出现这台设备，说明"选哪台设备"这一步对用户可见。
    expect(await screen.findByRole("list", { name: "各设备桌面模式状态" })).toBeInTheDocument();
    // 明确告知下面两项属于哪台设备——这是旧实现缺失、用户报"看不出是全局"的关键。
    expect(await screen.findByText(/下面两项正在编辑/)).toBeInTheDocument();
    expect(await screen.findByText(/仅对「Xiaomi M2104K10AC」这台设备生效/)).toBeInTheDocument();
    // 不允许出现"当前保存为全局默认"这种回落文案（有一台设备时不成立）。
    expect(screen.queryByText(/当前保存为全局默认/)).not.toBeInTheDocument();
  });

  it("falls_back_to_global_default_copy_when_no_device_is_known", async () => {
    // 没有任何设备时，如实说明保存为全局默认，而不是静默把用户设置写到不可见的地方。
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") return Promise.resolve(adbCheck({ devices: [] }));
      return baseInvoke(cmd);
    });
    render(<App />);
    // X10-221：桌面模式卡条件挂载，先进入设置的对应分组。
    await openSettingsGroup(/设备与桌面模式/);

    expect(await screen.findByText("按设备设置 · 桌面模式")).toBeInTheDocument();
    expect(await screen.findByText(/会作为/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "各设备桌面模式状态" })).not.toBeInTheDocument();
  });

  // X10-90 反向验证：桌面模式偏好必须落到**后端持久层**，不再写 localStorage——
  // 否则托盘「连接设备」这条 Rust 路径读不到，从托盘启动仍是普通镜像（用户实测）。
  it("persists_desktop_pref_to_backend_not_localstorage", async () => {
    const device = testDevice("usb-only", "Xiaomi M2104K10AC", "ready");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [device] }));
      }
      if (cmd === "get_desktop_prefs") return Promise.resolve({});
      if (cmd === "set_desktop_prefs") return Promise.resolve(null);
      // 打开桌面模式会渲染应用 datalist，需要一份（可空的）已安装应用清单。
      if (cmd === "list_device_apps") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    // X10-221：桌面模式卡条件挂载，先进入设置的对应分组。
    await openSettingsGroup(/设备与桌面模式/);

    const toggle = await screen.findByRole("checkbox", { name: "桌面模式（独立虚拟屏幕）" });
    // 挂载拉取后清空调用记录，只关注「翻转开关」这一次动作。
    invokeMock.mockClear();
    localStorage.removeItem("mirrordock.desktopPrefs");
    fireEvent.click(toggle);

    // 键 = 这台设备的 physical_serial（testDevice 的 physical_serial 见夹具）。
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "set_desktop_prefs");
      expect(call).toBeDefined();
    });
    const call = invokeMock.mock.calls.find(([cmd]) => cmd === "set_desktop_prefs");
    const prefs = (call?.[1] as { prefs: Record<string, { desktop_mode: boolean }> }).prefs;
    const prefKey = device.physical_serial ?? device.serial;
    expect(prefs[prefKey]?.desktop_mode).toBe(true);
    // 关键断言：不再写 localStorage——它是唯一的真相来源必须在后端。
    expect(localStorage.getItem("mirrordock.desktopPrefs")).toBeNull();
  });

  it("help_search_filters_both_knowledge_groups_and_restores_collapsed_state", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "帮助中心" }));

    const search = await screen.findByRole("searchbox", { name: "搜索帮助主题或错误现象" });
    const authorizationSummary = screen.getByText("为什么需要授权");
    const authorizationDetails = authorizationSummary.closest("details");
    expect(authorizationDetails).not.toBeNull();
    expect(authorizationDetails).not.toHaveAttribute("open");

    fireEvent.click(authorizationSummary);
    await waitFor(() => expect(authorizationDetails).toHaveAttribute("open"));

    fireEvent.change(search, { target: { value: "无线调试" } });
    expect(screen.getByText("无线连接（不用数据线）").closest("details")).toHaveAttribute("open");
    expect(screen.queryByText("三步开始镜像")).not.toBeInTheDocument();
    expect(screen.getAllByText(/找到 \d+ 个常见问题/).length).toBe(1);

    fireEvent.change(search, { target: { value: "不存在的帮助主题-zzz" } });
    expect(await screen.findByRole("heading", { name: "没有找到相关说明" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));

    expect(search).toHaveValue("");
    expect(screen.getByText("三步开始镜像")).toBeInTheDocument();
    expect(authorizationDetails).toHaveAttribute("open");
    expect(screen.getByText("无线连接（不用数据线）").closest("details")).not.toHaveAttribute("open");
  });

  it("diagnostics_panel_previews_before_export_and_never_lists_secrets", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "diagnostics_preview") {
        return Promise.resolve({
          generated_at_ms: 1_789_000_000_000,
          app_version: "0.1.0-test",
          system: "macos / x86_64",
          scrcpy_available: true,
          events: [
            {
              timestamp_ms: 1_789_000_000_000,
              kind: "mirror_start",
              code: "ok",
              detail: "成功",
            },
          ],
        });
      }
      return baseInvoke(cmd);
    });

    render(<App />);
    // X10-221：诊断面板随帮助中心条件挂载，先从侧栏进入帮助中心。
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "帮助中心" }));

    // 导出在预览前不可用。
    const exportButton = await screen.findByRole("button", { name: "导出为文件" });
    expect(exportButton).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "预览诊断内容" }));
    const diagnosticRegion = screen.getByRole("region", { name: "联系支持前，先预览诊断内容" });
    expect(await within(diagnosticRegion).findByText(/0\.1\.0-test/)).toBeInTheDocument();
    expect(within(diagnosticRegion).getByText(/镜像引擎可用/)).toBeInTheDocument();
    // 预览出现后导出可用。
    expect(exportButton).toBeEnabled();
    // 界面明确告知不会自动上传。
    expect(within(diagnosticRegion).getByText(/不会自动上传/)).toHaveTextContent(/屏幕帧、剪贴板或密码/);
  });

  it("shows_setup_steps_and_brand_guidance_when_no_device_is_connected", async () => {
    render(<App />);
    await waitFor(() => {
      // invoke 的实际调用记录带一个 undefined 参数位，所以按命令名匹配。
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "check_adb_devices")).toBe(true);
    });
    // 三步引导与品牌知识库在无设备时都应可见。
    expect(await screen.findByText("使用可传输数据的数据线连接手机")).toBeInTheDocument();
    expect(await screen.findByText("按品牌查看开启步骤")).toBeInTheDocument();
    expect(await screen.findByText(/以手机实际设置为准/)).toBeInTheDocument();
  });

  it("reports_an_unauthorized_device_with_its_own_state_copy", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(
          adbCheck({ devices: [testDevice("phone", "Xiaomi M2104K10AC", "unauthorized")] }),
        );
      }
      if (cmd === "mirror_sessions") {
        return Promise.resolve([{ phase: "unauthorized", serial: "phone", first_frame: "unknown", error: null }]);
      }
      if (cmd === "mirror_session") {
        return Promise.resolve({ phase: "unauthorized", serial: "phone", first_frame: "unknown", error: null });
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    expect(await screen.findByText("等待手机确认")).toBeInTheDocument();
    // 会话状态文案（而非三步引导里的相似句子）必须原样出现。
    expect(await screen.findByText(/手机尚未允许这台电脑进行调试/)).toBeInTheDocument();
  });

  it("surfaces_the_streaming_session_copy_once_a_session_is_running", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(
            adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }),
          );
        case "mirror_sessions":
          return Promise.resolve([
            { phase: "streaming", serial: "phone", first_frame: "reached", error: null },
          ]);
        case "mirror_session":
          return Promise.resolve({
            phase: "streaming",
            serial: "phone",
            first_frame: "reached",
            error: null,
          });
        default:
          return baseInvoke(cmd);
      }
    });
    render(<App />);
    expect(
      await screen.findByText("镜像正在运行。关闭镜像窗口即可结束本次会话。"),
    ).toBeInTheDocument();
  });

  it("start_recording_uses_a_dedicated_command_and_never_restarts_the_display", async () => {
    // X10-92 反向验证：点「开始录制」必须走 start_recording（独立通道），
    // 绝不能调 update_session_options/start_mirroring（那会重启显示窗口）。
    const started: string[][] = [];
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
        case "mirror_sessions":
        case "mirror_session":
          return Promise.resolve(
            cmd === "mirror_sessions"
              ? [{ phase: "streaming", serial: "phone", first_frame: "reached", error: null }]
              : { phase: "streaming", serial: "phone", first_frame: "reached", error: null },
          );
        case "entitlement_status":
          return Promise.resolve({ edition: "pro", key_id: "k", expires_at: null });
        case "current_recording":
          return Promise.resolve(null);
        case "list_device_files":
          return Promise.resolve([]);
        case "start_recording":
          started.push([cmd, String(args?.fileName ?? "")]);
          return Promise.resolve({
            file_name: "mirrordock-record-x.mp4",
            path: "/v/MirrorDock/mirrordock-record-x.mp4",
            active: true,
          });
        default:
          return baseInvoke(cmd);
      }
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "录像" }));
    const btn = await screen.findByRole("button", { name: "开始录制" });
    // entitlement 轮询是异步的：等 Pro 生效、按钮可点后再触发。
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.click(btn);
    // X10-211：录制中横幅改为原型 .notice.danger（role=status +「正在录制」+ 停止按钮）。
    const liveNotice = await screen.findByRole("status");
    expect(within(liveNotice).getByText("正在录制")).toBeInTheDocument();
    expect(within(liveNotice).getByRole("button", { name: "停止" })).toHaveClass("btn-danger");

    expect(started.length).toBe(1);
    const forbidden = invokeMock.mock.calls.filter(([cmd]) =>
      cmd === "update_session_options" || cmd === "start_mirroring",
    );
    expect(forbidden, "开始录制绝不得重启显示窗口").toHaveLength(0);
  });

  it("x10_211_record_empty_state_uses_real_empty_instead_of_fake_examples", async () => {
    // 原型 capturePage('video') 写死 2 条示例录像且无空态分支；实现无录像时给真实空态，不伪造。
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "录像" }));
    expect(await screen.findByRole("heading", { name: "录制文件" })).toBeInTheDocument();
    expect(screen.getByText("0 个文件")).toBeInTheDocument();
    const folderButtons = screen.getAllByRole("button", { name: "打开文件夹" });
    const openFolder = folderButtons[folderButtons.length - 1];
    expect(openFolder).toBeDisabled();
    expect(screen.getByRole("heading", { name: "还没有录像文件" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(document.querySelector(".gallery-item")).toBeNull();
    expect(document.querySelector(".video-mark")).toBeNull();
    expect(screen.getByText(/缩略图为抽象占位/)).toBeInTheDocument();
    // 功能扩展行只在有真实录像时出现。
    expect(screen.queryByRole("button", { name: "转为 GIF" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "删除录像" })).not.toBeInTheDocument();
  });

  it("x10_211_active_recording_notice_and_gallery_match_prototype_then_stop_ends_it", async () => {
    // 有状态 mock：停止后轮询也返回已结束录像，避免轮询把界面翻回「录制中」造成竞态。
    let currentRecording: Record<string, unknown> = {
      file_name: "mirrordock-record-live.mp4",
      path: "/v/MirrorDock/mirrordock-record-live.mp4",
      active: true,
    };
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
        case "entitlement_status":
          return Promise.resolve({ edition: "pro", key_id: "k", expires_at: null });
        case "current_recording":
          return Promise.resolve(currentRecording);
        case "list_device_files":
          return Promise.resolve([]);
        case "stop_recording":
          currentRecording = { ...currentRecording, active: false };
          return Promise.resolve(currentRecording);
        default:
          return baseInvoke(cmd);
      }
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "录像" }));

    // 录制中：原型 .notice.danger 横幅（dot danger +「正在录制」+ spacer + 停止）+ MP4 单项网格。
    const notice = await screen.findByRole("status");
    expect(notice).toHaveClass("notice", "danger");
    expect(notice.querySelector(".dot")).toHaveClass("danger");
    expect(within(notice).getByText("正在录制")).toBeInTheDocument();
    const stop = within(notice).getByRole("button", { name: "停止" });
    expect(stop).toHaveClass("btn-danger", "btn-sm");
    expect(screen.getByText("1 个文件")).toBeInTheDocument();
    const item = await screen.findByRole("button", { name: "在文件夹中显示 mirrordock-record-live.mp4" });
    expect(item).toHaveClass("gallery-item");
    expect(item.querySelector(".gallery-art")).toHaveClass("one");
    expect(item.querySelector(".video-mark")).toHaveTextContent("MP4");
    expect(within(item).getByText("正在写入…")).toBeInTheDocument();
    // 录制中 GIF/删除入口禁用（后端会拒绝写文件期操作）。
    expect(screen.getByRole("button", { name: "转为 GIF" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除录像" })).toBeDisabled();

    // 停止走独立 stop_recording：横幅消失、网格保留为「已结束」、扩展入口恢复可用。
    fireEvent.click(stop);
    await waitFor(() =>
      expect(invokeMock.mock.calls.find(([cmd]) => cmd === "stop_recording")).toBeTruthy(),
    );
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    const endedItem = screen.getByRole("button", { name: "在文件夹中显示 mirrordock-record-live.mp4" });
    expect(within(endedItem).getByText("已结束")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "转为 GIF" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "删除录像" })).toBeEnabled();
  });

  it("explains_when_the_mirror_runtime_itself_is_missing", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ scrcpy_available: false, diagnostic: "未找到 scrcpy" }));
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    // 用诊断条专用 class 定位：设置页「关于」卡片与帮助 FAQ 里也会出现 scrcpy 字样。
    expect(await screen.findByText("未找到 scrcpy")).toBeInTheDocument();
  });
});

describe("entitlement", () => {
  it("editionLabel_and_helpers_map_states_honestly", () => {
    expect(editionLabel("free")).toBe("免费版");
    expect(editionLabel("pro")).toBe("专业版");
    expect(editionLabel(undefined)).toBe("版本未知");
    expect(editionLabel("corrupted")).toBe("版本未知");
    expect(isProEdition("pro")).toBe(true);
    expect(isProEdition("free")).toBe(false);
    expect(isProEdition(null)).toBe(false);
    expect(expiryText(null)).toBe("永久有效");
    expect(expiryText(0)).toBe("永久有效");
    expect(expiryText(1_700_000_000)).toContain("有效期至");
  });

  it("free_edition_shows_activation_ui_and_locks_recording_switch", async () => {
    render(<App />);
    // X10-221：录制开关在「镜像窗口」卡，授权 UI 在「版本与授权」卡，分两次切换分组断言。
    await openSettingsGroup(/镜像窗口/);
    const recordBox = screen.getByRole("checkbox", { name: /启用视频录制/ });
    expect(recordBox).toBeDisabled();
    expect(screen.getByText(/专业版功能，在下方「版本与授权」激活后可用/)).toBeInTheDocument();

    await openSettingsGroup(/版本与授权/);
    expect(await screen.findByText((_, el) => el?.classList.contains("badge") === true && el.textContent === "免费版")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "激活专业版" })).toBeDisabled();
  });

  it("activate_clicks_send_license_to_local_backend_only", async () => {
    render(<App />);
    // X10-221：授权输入与激活按钮在「版本与授权」卡；录制开关在「镜像窗口」卡。
    await openSettingsGroup(/版本与授权/);
    const input = await screen.findByPlaceholderText("MD1-XXXXXX-XXXXXX-…");
    fireEvent.change(input, { target: { value: "MD1-TESTLICENSE" } });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "entitlement_activate") {
        return Promise.resolve({ edition: "pro", key_id: "2026-001", expires_at: null });
      }
      return baseInvoke(cmd);
    });
    fireEvent.click(screen.getByRole("button", { name: "激活专业版" }));
    expect(await screen.findByText(/MP4 录制现已可用/)).toBeInTheDocument();
    const activateCall = invokeMock.mock.calls.find(([cmd]) => cmd === "entitlement_activate");
    expect(activateCall).toBeTruthy();
    expect(activateCall![1]).toEqual({ licenseKey: "MD1-TESTLICENSE" });
    // 激活后呈现专业版状态与撤销入口，录制开关恢复可用。
    expect(await screen.findByText((_, el) => el?.classList.contains("badge") === true && el.textContent === "专业版 · 2026-001 · 永久有效")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "撤销本机授权" })).toBeEnabled();
    // 授权状态全局更新；切到「镜像窗口」卡后录制开关恢复可用。
    await openSettingsGroup(/镜像窗口/);
    expect(await screen.findByRole("checkbox", { name: /启用视频录制/ })).toBeEnabled();
  });

  it("activation_failure_shows_backend_message_without_echoing_key", async () => {
    render(<App />);
    // X10-221：授权卡条件挂载，先进入「版本与授权」分组。
    await openSettingsGroup(/版本与授权/);
    const input = await screen.findByPlaceholderText("MD1-XXXXXX-XXXXXX-…");
    fireEvent.change(input, { target: { value: "MD1-BADKEY" } });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "entitlement_activate") {
        return Promise.reject({ code: "license_invalid", message: "许可证签名无效。", recovery: "请确认许可证来自官方渠道。" });
      }
      return baseInvoke(cmd);
    });
    fireEvent.click(screen.getByRole("button", { name: "激活专业版" }));
    expect(await screen.findByText(/许可证签名无效。 请确认许可证来自官方渠道。/)).toBeInTheDocument();
    expect(screen.getByText((_, el) => el?.classList.contains("badge") === true && el.textContent === "免费版")).toBeInTheDocument();
  });
});

describe("shortcuts and rotation", () => {
  it("session_shortcuts_cover_screenshot_record_and_rotation", () => {
    expect(sessionShortcutKeys(defaultShortcuts)).toEqual([
      "CommandOrControl+Alt+S",
      "CommandOrControl+Alt+R",
      "CommandOrControl+Alt+D",
    ]);
  });

  it("isValidShortcut_requires_a_modifier_and_a_key", () => {
    expect(isValidShortcut("CommandOrControl+Alt+S")).toBe(true);
    expect(isValidShortcut("Ctrl+Shift+K")).toBe(true);
    expect(isValidShortcut("S")).toBe(false);
    expect(isValidShortcut("Ctrl")).toBe(false);
    expect(isValidShortcut("Ctrl++")).toBe(false);
  });

  it("readShortcuts_persists_user_combos_and_rejects_invalid_values", () => {
    localStorage.setItem(
      "mirrordock.shortcuts",
      JSON.stringify({ screenshot: "Ctrl+Shift+X", record: "not a combo", rotate: 42 }),
    );
    const settings = readShortcuts();
    expect(settings.screenshot).toBe("Ctrl+Shift+X");
    expect(settings.record).toBe(defaultShortcuts.record);
    expect(settings.rotate).toBe(defaultShortcuts.rotate);
  });

  it("settings_page_edits_and_persists_shortcut_combos", async () => {
    render(<App />);
    // X10-221：快捷键卡条件挂载，先进入「全局快捷键」分组。
    await openSettingsGroup(/全局快捷键/);
    const input = await screen.findByPlaceholderText("CommandOrControl+Alt+S");
    fireEvent.change(input, { target: { value: "Ctrl+Shift+K" } });
    const stored = JSON.parse(localStorage.getItem("mirrordock.shortcuts") ?? "{}");
    expect(stored.screenshot).toBe("Ctrl+Shift+K");
  });

  it("rotation_defaults_to_following_the_device_instead_of_locking", async () => {
    render(<App />);
    // X10-221：镜像窗口卡条件挂载，先进入对应分组。
    await openSettingsGroup(/镜像窗口/);
    // 统一选择控件保留原生 select 的 value 与 change 语义，同时由 CSS 美化浮层。
    const rotationSelect = await screen.findByRole("combobox", { name: /显示方向/ });
    // 「自动（跟随手机）」必须是默认选中项，锁定角度只能由用户显式选择。
    expect(rotationSelect).toHaveValue("0");
  });
});

describe("companion pairing", () => {
  const offer = {
    version: 1,
    hosts: ["192.168.1.5", "127.0.0.1"],
    port: 45123,
    token: "AB234567CDEF2345",
    fingerprint: "a".repeat(64),
  };

  it("pairingPayload_encodes_hosts_port_token_fingerprint", () => {
    expect(pairingPayload(offer)).toBe(
      "MDP2|192.168.1.5,127.0.0.1|45123|AB234567CDEF2345|" + "a".repeat(64)
    );
  });

  it("begin_pairing_shows_token_and_status_then_end_clears", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "companion_begin_pairing") return Promise.resolve(offer);
      if (cmd === "companion_pairing_status") {
        return Promise.resolve({ phase: "listening", events: ["19:00:00 配对监听已就绪"], offer });
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    await openCompanionConnectMode();
    fireEvent.click(screen.getByRole("button", { name: "开始配对" }));
    expect(await screen.findByText(/AB234567CDEF2345/)).toBeInTheDocument();
    expect(await screen.findByText(/等待伴侣扫码/)).toBeInTheDocument();
    // 结束配对后回到未开始状态。
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "companion_end_pairing") return Promise.resolve(null);
      return baseInvoke(cmd);
    });
    fireEvent.click(screen.getByRole("button", { name: "结束配对" }));
    await waitFor(() => {
      expect(screen.queryByText(/等待伴侣扫码/)).not.toBeInTheDocument();
    });
  });

  it("resident_channel_copy_states_ordering_and_rescan_recovery", async () => {
    render(<App />);
    await openCompanionConnectMode();
    // X10-64：常驻端口只在扫码配对的那一刻交给手机，电脑无法通知已断开的手机。
    // 界面必须写清顺序要求与补救动作（重新扫码），不得再出现会让用户走进
    // 「没有可直连的电脑」死胡同的「扫码配对时无需开启」说法。
    expect(await screen.findByText(/先开启常驻通道、再在手机上扫码/)).toBeInTheDocument();
    expect(await screen.findByText(/需要在手机上重新扫一次码（电脑这边不用改）/)).toBeInTheDocument();
    expect(screen.queryByText(/扫码配对时无需开启/)).not.toBeInTheDocument();
    // 常驻通道关闭时，扫码入口旁边要先说清顺序。
    expect(
      await screen.findByText(/请先在下方开启「常驻通道」，再让手机扫码/),
    ).toBeInTheDocument();
  });

  it("connect_modes_show_only_the_selected_connection_method", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    // X10-203：原型是单卡内 tabs + 单面板——卡头「连接方式」常驻，USB 步骤随面板切换。
    expect(await screen.findByRole("heading", { name: "连接方式" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "1. 用数据线连接手机" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "生成配对二维码" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^无线调试$/ }));
    expect(screen.getByRole("button", { name: "生成配对二维码" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "1. 用数据线连接手机" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "连接方式" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /^扫码 \/ 伴侣配对$/ }));
    expect(screen.getByRole("button", { name: "开始配对" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "生成配对二维码" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^扫码 \/ 伴侣配对$/ })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("general settings (tray, autostart, dock)", () => {
  it("isMacPlatform_only_matches_apple_desktop_agents", () => {
    expect(isMacPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe(true);
    expect(isMacPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120")).toBe(false);
    expect(isMacPlatform("Mozilla/5.0 (X11; Linux x86_64) Firefox/120")).toBe(false);
  });

  it("toggles_launch_at_login_through_the_autostart_plugin", async () => {
    render(<App />);
    // X10-221：通用设置卡条件挂载，先进入「通用」分组。
    await openSettingsGroup(/通用/);
    const checkbox = await screen.findByRole("checkbox", { name: /开机自动启动/ });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === "plugin:autostart|enable")).toBe(true);
    });
    expect(await screen.findByText("已开启开机自动启动。")).toBeInTheDocument();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "plugin:autostart|disable")).toBe(false);
  });

  it("explains_close_to_tray_and_right_click_wake_upfront", async () => {
    render(<App />);
    // X10-221：通用设置卡条件挂载，先进入「通用」分组。
    await openSettingsGroup(/通用/);
    expect(await screen.findByText(/点窗口关闭按钮 = 最小化到菜单栏\/托盘/)).toBeInTheDocument();
    expect(
      await screen.findByText(/在镜像窗口上点右键即可直接点亮屏幕，不必回到本窗口/),
    ).toBeInTheDocument();
  });

  it("auto_reconnect_switch_copy_covers_both_data_cable_and_wireless", async () => {
    // X10-59 起该开关同时覆盖 USB 与无线：拔线后同样会自动等待重新插线。
    // 旧文案（「无线断线自动重连」）会让拔线用户以为这条恢复路径与自己无关。
    invokeMock.mockImplementation((cmd: string, args?: { settings?: { auto_reconnect?: boolean } }) => {
      if (cmd === "set_app_settings") {
        return Promise.resolve({
          hide_dock_icon: false,
          auto_reconnect: args?.settings?.auto_reconnect !== false,
        });
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    // X10-221：通用设置卡条件挂载，先进入「通用」分组。
    await openSettingsGroup(/通用/);
    const checkbox = await screen.findByRole("checkbox", { name: "断线自动重连" });
    expect((checkbox as HTMLInputElement).checked).toBe(true);
    expect(await screen.findByText(/无线掉线等手机回网/)).toBeInTheDocument();
    expect(await screen.findByText(/数据线被拔掉等重新插线/)).toBeInTheDocument();
    // 手动关闭后仍如实说明影响范围（两种连接都要手动重连）。
    fireEvent.click(checkbox);
    expect(await screen.findByText("已关闭自动重连：断开后需要手动重新连接。")).toBeInTheDocument();
    // 重新开启时提示必须点明 USB 也在覆盖范围内。
    fireEvent.click(checkbox);
    expect(
      await screen.findByText(/已开启断线自动重连：无线掉线或数据线被拔掉后/),
    ).toBeInTheDocument();
  });

  it("shows_the_dock_option_only_on_macos", async () => {
    const stubUserAgent = (userAgent: string) => {
      Object.defineProperty(window.navigator, "userAgent", { value: userAgent, configurable: true });
    };
    const original = window.navigator.userAgent;
    try {
      stubUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120");
      const windows = render(<App />);
      // X10-221：通用卡条件挂载，两次 render 后都要显式进入设置分组。
      await openSettingsGroup(/通用/);
      expect(await screen.findByRole("checkbox", { name: /开机自动启动/ })).toBeInTheDocument();
      expect(screen.queryByRole("checkbox", { name: /隐藏 Dock 图标/ })).not.toBeInTheDocument();
      windows.unmount();

      stubUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15");
      render(<App />);
      await openSettingsGroup(/通用/);
      expect(await screen.findByRole("checkbox", { name: /隐藏 Dock 图标/ })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window.navigator, "userAgent", { value: original, configurable: true });
    }
  });
});

describe("apk install", () => {
  // X10-217：旧「工具」tab 的单 APK 面板是永不挂载的死代码，已删除；
  // 单包安装契约改由批量安装视图（单元素队列）承接，断言保持等价。
  function withReadyDevice(extra: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(
          adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }),
        );
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      const custom = extra(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openInstallView() {
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "批量安装" }));
    return screen.findByRole("button", { name: /把 APK 拖到这里，或点击选择/ });
  }

  it("installs_the_chosen_apk_and_reports_the_backend_summary", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(["/Users/me/下载/伴侣 App.apk"]);
    withReadyDevice((cmd) =>
      cmd === "install_apk_to_device"
        ? Promise.resolve({ file_name: "伴侣 App.apk", bytes: 2048, summary: "安装完成。" })
        : undefined,
    );
    render(<App />);

    const dropzone = await openInstallView();
    // 未选包时不允许安装：「全部安装」保持禁用，避免装错文件。
    expect(screen.getByRole("button", { name: "全部安装" })).toBeDisabled();

    fireEvent.click(dropzone);
    // 选中的包名必须显示出来，用户才能核对自己装的是哪一个包。
    expect(await screen.findByText("伴侣 App.apk")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部安装" }));

    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "install_apk_to_device");
      expect(call?.[1]).toMatchObject({ serial: "phone", apkPath: "/Users/me/下载/伴侣 App.apk" });
    });
    // 回执：状态徽标 + 行内后端结论。
    expect(await screen.findByText("已安装")).toBeInTheDocument();
    expect(screen.getAllByText(/安装完成。/).length).toBeGreaterThan(0);
    // 安装由手机上的系统安装器完成，界面必须提醒用户本人在手机上确认。
    expect(screen.getByText(/需要你本人同意/)).toBeInTheDocument();
  });

  it("keeps_the_backend_reason_when_the_phone_refuses_to_install", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(["/tmp/old.apk"]);
    withReadyDevice((cmd) =>
      cmd === "install_apk_to_device"
        ? Promise.reject({
            code: "apk_install_failed",
            message:
              "手机里已安装的版本比这个安装包更新。（INSTALL_FAILED_VERSION_DOWNGRADE）",
            recovery: "如果手机屏幕上有提示，请按提示处理后再试一次。",
          })
        : undefined,
    );
    render(<App />);

    const dropzone = await openInstallView();
    fireEvent.click(dropzone);
    await screen.findByText("old.apk");
    fireEvent.click(screen.getByRole("button", { name: "全部安装" }));

    // 具体失败原因（而非笼统的「安装失败」）必须原样呈现在行内，并打失败徽标。
    expect(await screen.findByText(/INSTALL_FAILED_VERSION_DOWNGRADE/)).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByText(/批量安装结束：0 个成功，1 个失败/)).toBeInTheDocument();
  });
});

describe("batch install queue (X10-212 prototype installPage)", () => {
  // 五列队列（安装包/大小/进度/状态/操作）+ 裸拖放区 + 真实空态，对齐 V4 原型 installPage。
  function withReadyDevice(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(
          adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }),
        );
      }
      // 进入工具页会自动拉取手机文件列表；夹具缺这条会回落 default {}，
      // 让 groupTransferFiles 在重渲染期拿到非数组而崩溃。
      if (cmd === "list_device_files") return Promise.resolve([]);
      return extra?.(cmd) ?? baseInvoke(cmd);
    });
  }

  async function openInstallView() {
    const result = render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "批量安装" }));
    return result;
  }

  it("x10_212_empty_queue_uses_real_empty_state_and_prototype_skeleton", async () => {
    await openInstallView();

    // 页头主按钮（原型 pickApk）与裸拖放区（无 card 外壳），文案逐字对齐原型。
    expect(screen.getByRole("button", { name: "页面操作：选择 APK" })).toBeEnabled();
    const dropzone = screen.getByRole("button", { name: /把 APK 拖到这里，或点击选择/ });
    expect(dropzone).toHaveClass("dropzone", "install-dropzone");
    expect(dropzone.querySelector("b")).toHaveTextContent("把 APK 拖到这里，或点击选择");
    expect(dropzone.querySelector("span")).toHaveTextContent("支持逐个安装；不会绕过手机系统的安装确认");

    // section-head：h2「安装队列」+ 真实计数「0 个 APK」（原型写死的「2 个示例 APK」不伪造）。
    expect(screen.getByRole("heading", { name: "安装队列", level: 2 })).toBeInTheDocument();
    expect(screen.getByText("0 个 APK")).toBeInTheDocument();

    // 真实空态，而不是原型写死的 2 条假队列行。
    expect(screen.getByRole("heading", { name: "队列为空", level: 3 })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    // 无队列时底部动作全部禁用；停止队列在空闲时也禁用。
    expect(screen.getByRole("button", { name: "全部安装" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "停止队列" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清空队列" })).toBeDisabled();
    // 原型脚注逐字保留。
    expect(screen.getByText("安装失败会保留原因，并允许从失败项重试。")).toBeInTheDocument();
  });

  it("x10_212_dialog_enqueue_renders_five_column_table_and_remove_updates_queue", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(["/tmp/MirrorDock.apk", "/tmp/toolbox.apk"]);
    withReadyDevice();
    const { container } = await openInstallView();

    fireEvent.click(screen.getByRole("button", { name: /把 APK 拖到这里，或点击选择/ }));

    // 五列 th 逐字对齐原型：安装包/大小/进度/状态/操作。
    const table = await screen.findByRole("table");
    const headers = within(table).getAllByRole("columnheader").map((th) => th.textContent);
    expect(headers).toEqual(["安装包", "大小", "进度", "状态", "操作"]);

    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    // 无 fs 插件拿不到 APK 大小：大小列统一「—」，绝不假造原型的 18.6 MB。
    expect(within(table).getAllByText("—")).toHaveLength(2);
    // 入队即待安装：neutral badge + 0% 进度条（不伪造百分比）。
    expect(within(table).getAllByText("待安装")).toHaveLength(2);
    const bars = container.querySelectorAll("[data-view='install'] .progress");
    expect(bars).toHaveLength(2);
    bars.forEach((bar) => {
      expect(bar).not.toHaveClass("indeterminate");
      expect(bar.querySelector("i")?.getAttribute("style")).toContain("width: 0%");
    });
    expect(screen.getByText("2 个 APK")).toBeInTheDocument();

    // 每行都有原型同款 ghost-sm「移除」，移除后队列与计数实时更新。
    const removeButtons = within(table).getAllByRole("button", { name: "移除" });
    expect(removeButtons).toHaveLength(2);
    fireEvent.click(removeButtons[0]);
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(2));
    expect(screen.getByText("toolbox.apk")).toBeInTheDocument();
    expect(screen.queryByText("MirrorDock.apk")).not.toBeInTheDocument();
    expect(screen.getByText("1 个 APK")).toBeInTheDocument();

    // 有就绪设备 + 有队列：全部安装启用；清空队列回到真实空态。
    expect(screen.getByRole("button", { name: "全部安装" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "清空队列" }));
    expect(await screen.findByRole("heading", { name: "队列为空", level: 3 })).toBeInTheDocument();
  });

  it("x10_212_install_all_maps_real_state_machine_to_badges_progress_and_message", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(["/tmp/a.apk", "/tmp/b.apk"]);
    let resolveFirst: (value: unknown) => void = () => undefined;
    const firstInstall = new Promise((resolve) => { resolveFirst = resolve; });
    let installCalls = 0;
    withReadyDevice((cmd) => {
      if (cmd === "install_apk_to_device") {
        installCalls += 1;
        return installCalls === 1
          ? firstInstall
          : Promise.reject({ code: "apk_install_failed", message: "INSTALL_FAILED_VERIFICATION_FAILURE", recovery: "重试" });
      }
      return undefined;
    });
    const { container } = await openInstallView();

    fireEvent.click(screen.getByRole("button", { name: /把 APK 拖到这里，或点击选择/ }));
    const table = await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: "全部安装" }));

    // installing 态：warn badge「安装中…」+ indeterminate 不定态进度条（后端无进度回调，不给假百分比）。
    await waitFor(() => expect(within(table).getByText("安装中…")).toBeInTheDocument());
    const liveBar = container.querySelector("[data-view='install'] .progress.indeterminate") as HTMLElement;
    expect(liveBar).toBeTruthy();
    expect(liveBar.querySelector("i")?.getAttribute("style")).toContain("width: 100%");
    // 安装中：单项移除锁定、停止队列启用。
    expect(screen.getByRole("button", { name: "停止队列" })).toBeEnabled();
    within(table).getAllByRole("button", { name: "移除" }).forEach((button) => {
      expect(button).toBeDisabled();
    });

    resolveFirst({ file_name: "a.apk", bytes: 1024, summary: "安装完成。" });

    // 终态：第一项 ok「已安装」，第二项 danger「失败」+ cell-sub 保留真实 adb 原因。
    expect(await within(table).findByText("已安装")).toBeInTheDocument();
    expect(await within(table).findByText("失败")).toBeInTheDocument();
    expect(within(table).getByText(/INSTALL_FAILED_VERIFICATION_FAILURE/)).toBeInTheDocument();
    const settledBars = [...container.querySelectorAll("[data-view='install'] .progress:not(.indeterminate) i")] as HTMLElement[];
    expect(settledBars).toHaveLength(2);
    settledBars.forEach((bar) => expect(bar.style.width).toBe("100%"));

    // 底部汇总：真实成功/失败计数 + 手机确认提示；结束后停止队列恢复禁用。
    expect(await screen.findByText(/批量安装结束：1 个成功，1 个失败/)).toBeInTheDocument();
    expect(screen.getByText(/需要你本人同意/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止队列" })).toBeDisabled();
  });
});

describe("phone → computer file transfer (X10-74)", () => {
  // 用户报「手机发送到电脑的文件，客户端一直看不到」。根因是三处叠加：
  // ① deviceFiles 初始 null，列表只在手动点按钮后才渲染；② files_changed 事件
  // 的自动刷新被 `deviceFiles !== null` 卡住 → 死锁，不点按钮就永远看不到；
  // ③ 整个文件传输面板被关在 {readyDevice ? ...} 里，而文件传输其实不依赖镜像会话。
  // 这组测试锁死修复后的行为。
  function withPhone(extra: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      const custom = extra(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openToolsTab() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件传输" }));
  }

  it("loads_the_phone_file_list_on_entering_the_tools_tab_without_any_button_press", async () => {
    // 关键回归：不点任何按钮，进入工具页就应看到手机上的文件。
    withPhone((cmd) =>
      cmd === "list_device_files"
        ? Promise.resolve(["增值税发票.pdf", "安装狮.apk.1"])
        : undefined,
    );
    await openToolsTab();

    expect(await screen.findByText("增值税发票.pdf")).toBeInTheDocument();
    expect(await screen.findByText("安装狮.apk.1")).toBeInTheDocument();
    // 后端确实被调用过，且带的是这台设备的 serial。
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "list_device_files");
      expect(call?.[1]).toMatchObject({ serial: "phone" });
    });
  });

  it("shows_the_panel_even_when_no_mirror_session_is_running", async () => {
    // 文件传输走 adb 通道，不依赖 scrcpy 会话 —— 没有会话时面板也必须在。
    withPhone((cmd) =>
      cmd === "list_device_files" ? Promise.resolve(["报告.pdf"]) : undefined,
    );
    await openToolsTab();

    expect(await screen.findByText("报告.pdf")).toBeInTheDocument();
    // 「取回到电脑」入口必须在，否则用户看到了也拿不回来。
    expect(screen.getAllByRole("button", { name: "取回到电脑" }).length).toBeGreaterThan(0);
  });

  it("does_not_pretend_the_list_is_current_after_a_read_failure", async () => {
    // 读取失败时不得留着上一次的列表冒充当前状态。
    withPhone((cmd) =>
      cmd === "list_device_files"
        ? Promise.reject({
            code: "transfer_list_failed",
            message: "无法读取手机上的文件列表。",
            recovery: "请确认连接仍然有效，然后重试。",
          })
        : undefined,
    );
    await openToolsTab();

    expect(await screen.findByText(/无法读取手机上的文件列表/)).toBeInTheDocument();
    // 失败后不应显示"当前没有文件"——那会把"读不到"说成"没有"，是假的。
    expect(screen.queryByText(/当前没有文件/)).not.toBeInTheDocument();
  });
});

describe("file transfer presentation (X10-75)", () => {
  // 用户截图指出：①「取回到电脑」列参差不齐；②取回后一直显示「取回到电脑」，
  // 不知道哪个已经取回；③底部「已保存到这台电脑的下载/MirrorDock 文件夹」会让人
  // 误会**全部**都保存了，实际只保存了刚取回的那一个。
  function withPhoneFiles(files: string[], extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_files") return Promise.resolve(files);
      const custom = extra?.(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openTools() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件传输" }));
  }

  it("groups_files_by_purpose_so_users_can_scan_the_list", () => {
    const groups = groupTransferFiles([
      "增值税发票.pdf",
      "安装狮.apk.1",
      "MirrorDock 传输 冒烟.txt",
      "shizuku-v13.5.3.apk",
    ]);
    // 分组顺序固定：安装包 → 文档 → 其他；空组不出现（这 4 个文件没有"其他"类）。
    expect(groups.map((g) => g.kind)).toEqual(["installer", "document"]);
    // 组内按 zh-Hans-CN 排序（中文在前），保证刷新时行不跳动。
    expect(groups[0].files).toEqual(["安装狮.apk.1", "shizuku-v13.5.3.apk"]);
    expect(groups[1].files).toEqual(["增值税发票.pdf", "MirrorDock 传输 冒烟.txt"]);
  });

  it("treats_android_duplicate_copies_as_installers_not_other_files", () => {
    // 真实场景（取自用户手机上的文件）：`foo.apk.1`、`foo.apk (1).1` 是 Android
    // 传输产生的重名副本，本质仍是安装包。若按严格结尾判断会被甩进「其他文件」，
    // 用户一眼扫不出哪些是安装包 —— 那分组就白做了。
    const real = [
      "MirrorDock 传输 冒烟.txt",
      "mirrordock-companion-debug-0.1.0-poc.apk",
      "shizuku-v13.5.3.r1036.fff3f87-release.apk (1).1",
      "shizuku-v13.5.3.r1036.fff3f87-release.apk.1",
      "增值税发票.pdf",
      "安装狮.apk.1",
    ];
    const groups = groupTransferFiles(real);
    const installer = groups.find((g) => g.kind === "installer")?.files ?? [];
    expect(installer).toContain("shizuku-v13.5.3.r1036.fff3f87-release.apk.1");
    expect(installer).toContain("shizuku-v13.5.3.r1036.fff3f87-release.apk (1).1");
    expect(installer).toContain("安装狮.apk.1");
    // 这 4 个安装包不该有任何一个落到「其他文件」。
    const other = groups.find((g) => g.kind === "other")?.files ?? [];
    expect(other.some((n) => n.includes(".apk"))).toBe(false);
  });

  it("returns_no_groups_for_an_empty_list", () => {
    expect(groupTransferFiles([])).toEqual([]);
  });

  it("swaps_the_row_action_to_a_fetched_state_after_retrieval", async () => {
    // 核心回归：取回后该行不再显示「取回到电脑」，而是「已取回」。
    withPhoneFiles(["报告.pdf"], (cmd) =>
      cmd === "fetch_file_from_device"
        ? Promise.resolve({
            file_name: "报告.pdf",
            path: "/Users/huluobo/Downloads/MirrorDock/报告.pdf",
            bytes: 2048,
          })
        : undefined,
    );
    await openTools();

    fireEvent.click(await screen.findByRole("button", { name: "取回到电脑" }));

    // 该行变成已取回状态：状态格 badge 与操作列禁用按钮都显示「已取回」
    // （X10-208 核对原型 filesPage，双文本并存是原型骨架，不是重复 bug）。
    expect(await screen.findAllByText("已取回")).toHaveLength(2);
    // X10-208：列表级工具条对齐原型文案「打开下载目录」（原「打开文件夹」）。
    expect(screen.getByRole("button", { name: "打开下载目录" })).toBeInTheDocument();
    // 整个列表里不应再有「取回到电脑」按钮。
    expect(screen.queryByRole("button", { name: "取回到电脑" })).not.toBeInTheDocument();
  });

  it("names_the_single_retrieved_file_instead_of_implying_all_were_saved", async () => {
    withPhoneFiles(["报告.pdf", "图片.png"], (cmd) =>
      cmd === "fetch_file_from_device"
        ? Promise.resolve({ file_name: "报告.pdf", path: "/Users/huluobo/Downloads/MirrorDock/报告.pdf", bytes: 2048 })
        : undefined,
    );
    await openTools();

    // 列表有两行，按行定位「报告.pdf」那一行的取回按钮。
    const row = (await screen.findByText("报告.pdf")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "取回到电脑" }));

    // 提示必须点名是哪个文件，且给出计数 —— 不能让用户以为全部都存好了。
    const notice = await screen.findByText(/已取回「报告.pdf」，保存在这台电脑/);
    expect(notice).toBeInTheDocument();
    // X10-208：旧卡脚计数 span 随原型骨架移除，文件总数在左栏 section-head「N 项」。
    expect(await screen.findByText("2 项")).toBeInTheDocument();
    // 另一行仍是未取回状态 —— 逐文件独立，不是整体标记。
    const other = (await screen.findByText("图片.png")).closest("tr") as HTMLElement;
    expect(within(other).getByRole("button", { name: "取回到电脑" })).toBeInTheDocument();
  });

  it("shows_the_failure_on_the_row_with_a_retry_instead_of_a_bare_red_line", async () => {
    // impeccable 评审：失败态必须落在**行内**且有恢复动作。8 行列表里面板底部一行
    // 红字扫不出来，而且失败后没重试会让人卡死。
    withPhoneFiles(["报告.pdf"], (cmd) =>
      cmd === "fetch_file_from_device"
        ? Promise.reject({ code: "transfer_pull_failed", message: "文件没有从手机取回。", recovery: "请确认手机上这个文件还在，然后重试。" })
        : undefined,
    );
    await openTools();

    fireEvent.click(await screen.findByRole("button", { name: "取回到电脑" }));

    // 失败原因显示在该行，且该行出现「重试」。
    expect(await screen.findByText(/文件没有从手机取回/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "重试" })).toBeInTheDocument();
    // 失败后仍可重新取回，不是死路。
    expect(screen.queryByRole("button", { name: "取回到电脑" })).not.toBeInTheDocument();
  });

  it("drops_the_fetched_marker_when_the_file_is_deleted", async () => {    withPhoneFiles(["报告.pdf"], (cmd) =>
      cmd === "fetch_file_from_device"
        ? Promise.resolve({ file_name: "报告.pdf", path: "/Users/huluobo/Downloads/MirrorDock/报告.pdf", bytes: 2048 })
        : undefined,
    );
    await openTools();

    fireEvent.click(await screen.findByRole("button", { name: "取回到电脑" }));
    expect(await screen.findAllByText("已取回")).toHaveLength(2);

    // 删除后（列表里已无此文件）计数归零 —— 不留"已取回 1 个"的幽灵数字。
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "delete_device_file") return Promise.resolve(undefined);
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    // X10-218：window.confirm 已换成主题化对话框（X10-75 的确认文案契约不变）。
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "删除手机文件" });
    expect(within(confirmDialog).getByText(/会删掉手机上的这个文件/)).toBeInTheDocument();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(screen.queryAllByText("已取回")).toHaveLength(0);
    });
  });

  it("x10_208_matches_prototype_files_layout_and_order", async () => {
    withPhoneFiles(["报告.pdf"]);
    await openTools();
    expect(await screen.findByText("报告.pdf")).toBeInTheDocument();

    // 页头「刷新文件」归位（原型 filesPage 页头按钮，旧实现埋在卡脚）。
    const pageHead = screen.getByRole("heading", { name: "文件中心" }).closest(".assistant-work-head") as HTMLElement;
    expect(within(pageHead).getByRole("button", { name: "页面操作：刷新" })).toBeInTheDocument();

    // 原型骨架：transfer-layout 内先 section（手机 / 电脑）后 aside（电脑 / 手机），
    // 旧实现左右顺序反转。
    const layout = document.querySelector(".transfer-layout") as HTMLElement;
    expect(layout).toBeInTheDocument();
    expect(layout.firstElementChild?.tagName).toBe("SECTION");
    expect(layout.children[1]?.tagName).toBe("ASIDE");
    expect(within(layout).getByRole("heading", { name: "手机 / 电脑" })).toBeInTheDocument();
    expect(within(layout).getByRole("heading", { name: "电脑 / 手机" })).toBeInTheDocument();

    // 左栏 3 列表：文件 / 状态 / 操作（原型表头文案，旧实现为「名称」）。
    expect(within(layout).getByRole("columnheader", { name: "文件" })).toBeInTheDocument();
    expect(within(layout).getByRole("columnheader", { name: "状态" })).toBeInTheDocument();
    expect(within(layout).getByRole("columnheader", { name: "操作" })).toBeInTheDocument();
    expect(within(layout).getByText(/文件通道不依赖镜像会话/)).toBeInTheDocument();
    expect(within(layout).getByRole("button", { name: "打开下载目录" })).toBeInTheDocument();

    // 右栏 dropzone + 手动剪贴板 surface。
    expect(within(layout).getByText("拖入文件，或点击选择")).toBeInTheDocument();
    expect(within(layout).getByText(/目标：/)).toBeInTheDocument();
    expect(within(layout).getByRole("heading", { name: "手动剪贴板" })).toBeInTheDocument();
    expect(within(layout).getByText("仅在点击按钮时读写，不后台监听。")).toBeInTheDocument();
    expect(within(layout).getByRole("button", { name: "发送本机剪贴板到手机" })).toBeInTheDocument();
  });
});

describe("gallery batch retrieval", () => {
  it("retrieves_only_selected_media_and_reports_success_count", async () => {
    class ObserverMock {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", ObserverMock);
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_gallery_media") {
        return Promise.resolve([
          { id: "a", name: "A.jpg", path: "/storage/emulated/0/DCIM/Camera/A.jpg", kind: "image", dateAdded: 1734000000, size: 2048 },
          { id: "b", name: "B.jpg", path: "/storage/emulated/0/DCIM/Camera/B.jpg", kind: "image", dateAdded: 1734000100, size: 4096 },
        ]);
      }
      if (cmd === "fetch_gallery_media") {
        return Promise.resolve({ file_name: "A.jpg", path: "/tmp/A.jpg", bytes: 2048 });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "相册" }));

    fireEvent.click(await screen.findByRole("button", { name: "选择 A.jpg" }));
    fireEvent.click(screen.getByRole("button", { name: "选择 B.jpg" }));
    fireEvent.click(screen.getByRole("button", { name: "取回所选（2）" }));

    expect(await screen.findByText(/取回所选结束：2\/2 个成功/)).toBeInTheDocument();
    const pulls = invokeMock.mock.calls.filter(([cmd]) => cmd === "fetch_gallery_media");
    expect(pulls).toHaveLength(2);
    expect(pulls.map(([, args]) => args)).toMatchObject([
      { serial: "phone", path: "/storage/emulated/0/DCIM/Camera/A.jpg", name: "A.jpg" },
      { serial: "phone", path: "/storage/emulated/0/DCIM/Camera/B.jpg", name: "B.jpg" },
    ]);
  });
});

describe("file management (X10-166)", () => {
  function withPhoneEntries(entries: unknown[], extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_phone_dir") return Promise.resolve(entries);
      if (cmd === "list_device_files") return Promise.resolve([]);
      const custom = extra?.(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openFileManager() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件管理" }));
  }

  it("loads_the_phone_directory_on_entering_without_any_button_press", async () => {
    withPhoneEntries([
      { name: "Download", kind: "dir", size: 0, modified: 1735689600 },
      { name: "发票.pdf", kind: "file", size: 2048, modified: 1735689600 },
    ]);
    await openFileManager();

    expect(await screen.findByText("Download")).toBeInTheDocument();
    expect(screen.getByText("发票.pdf")).toBeInTheDocument();
    // 面包屑常显根入口「内部存储」（X10-209 对齐原型文案，旧实现叫「根目录」）。
    expect(screen.getByRole("button", { name: "内部存储" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "下载" }).length).toBeGreaterThan(0);
    // 自动加载走 adb，且带的是这台设备的 serial 与公共存储根。
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "list_phone_dir");
      expect(call?.[1]).toMatchObject({ serial: "phone", path: "/storage/emulated/0" });
    });
  });

  it("sorts_directories_before_files_in_the_same_directory", async () => {
    withPhoneEntries([
      { name: "zebra.txt", kind: "file", size: 10, modified: 0 },
      { name: "Download", kind: "dir", size: 0, modified: 0 },
    ]);
    await openFileManager();

    const download = await screen.findByText("Download");
    const zebra = screen.getByText("zebra.txt");
    // Download 在 zebra.txt 之前（文件夹恒排前，文件按名在后）。
    expect(download.compareDocumentPosition(zebra) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows_an_honest_empty_state_when_the_directory_is_empty", async () => {
    withPhoneEntries([]);
    await openFileManager();

    expect(await screen.findByText("这个文件夹是空的。")).toBeInTheDocument();
  });

  it("opens_a_directory_and_retries_a_failed_read_with_the_same_path", async () => {
    let attempts = 0;
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      if (cmd === "list_phone_dir") {
        const path = (args as { path?: string }).path;
        if (path?.endsWith("/Download")) return Promise.resolve([]);
        attempts += 1;
        return attempts === 1 ? Promise.reject("目录暂时无法读取") : Promise.resolve([
          { name: "Download", kind: "dir", size: 0, modified: 1735689600 },
        ]);
      }
      return baseInvoke(cmd);
    });
    await openFileManager();

    expect(await screen.findByText("目录读取失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    const download = await screen.findByRole("button", { name: /Download/ });
    fireEvent.click(download);

    await waitFor(() => {
      const calls = invokeMock.mock.calls.filter(([cmd]) => cmd === "list_phone_dir");
      expect(calls[calls.length - 1]?.[1]).toMatchObject({ serial: "phone", path: "/storage/emulated/0/Download" });
    });
    expect(await screen.findByText("这个文件夹是空的。")).toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  it("x10_209_matches_prototype_fileman_filter_bar_and_four_columns", async () => {
    withPhoneEntries([
      { name: "Download", kind: "dir", size: 0, modified: 1735689600 },
      { name: "发票.pdf", kind: "file", size: 2048, modified: 1735689600 },
    ]);
    await openFileManager();
    // 先等真实目录数据渲染出表格，避免拿空态做结构断言。
    expect(await screen.findByText("发票.pdf")).toBeInTheDocument();

    // 原型 filemanPage：filter-bar 单行——面包屑 surface（根入口「内部存储」）+ 搜索框。
    const filterBar = document.querySelector(".filter-bar") as HTMLElement;
    expect(filterBar).toBeInTheDocument();
    const crumbBar = within(filterBar).getByRole("navigation", { name: "当前目录" });
    // 原型根状态：可点根按钮 + muted「/」+ muted 当前目录名纯文本（也是「内部存储」）。
    expect(within(crumbBar).getByRole("button", { name: "内部存储" })).toBeInTheDocument();
    expect(within(crumbBar).getByText("/")).toBeInTheDocument();
    expect(within(crumbBar).getAllByText("内部存储")).toHaveLength(2);
    expect(within(filterBar).getByRole("searchbox", { name: "搜索当前目录" })).toBeInTheDocument();

    // 原型 4 列表头：名称 / 大小 / 修改时间 / 操作（旧实现为 5 列，多出「类型」）。
    const table = document.querySelector(".fm-table-wrap table") as HTMLTableElement;
    expect(table).toHaveClass("table");
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["名称", "大小", "修改时间", "操作"]);
    // 原型大小/时间为裸文本（table 11.5px），不允许 cell-sub 包裹；目录大小列逐字「文件夹」。
    expect(table.querySelector(".cell-sub")).toBeNull();
    expect(within(table).getByText("文件夹")).toBeInTheDocument();

    // 原型逐字脚注：公共目录边界说明。
    expect(
      screen.getByText("仅可访问 Android 允许的公共目录；系统目录和其他应用私有数据不会被读取。"),
    ).toBeInTheDocument();

    // 功能扩展（原型 ops 只有下载/删除）：目录给「打开」、文件给「下载」，并保留「重命名」。
    expect(screen.getAllByRole("button", { name: "重命名" })).toHaveLength(2);

    // X10 扩展归位（原型无此工具行）：新建文件夹 / 上一级 / 列表·宫格切换真实保留。
    const extRow = document.querySelector(".fm-ext-row") as HTMLElement;
    expect(extRow).toBeInTheDocument();
    expect(within(extRow).getByRole("button", { name: "新建文件夹" })).toBeInTheDocument();
    // 初始位于存储根，「上一级」必须禁用。
    expect(within(extRow).getByRole("button", { name: "上一级" })).toBeDisabled();
    expect(within(extRow).getByRole("button", { name: "列表" })).toBeInTheDocument();
    expect(within(extRow).getByRole("button", { name: "宫格" })).toBeInTheDocument();

    // 页头承载原型两个动作，且 DOM 顺序与原型一致：主按钮「上传到当前目录」在前、次级「刷新」在后。
    const pageHead = screen.getByRole("heading", { name: "文件中心" })
      .closest(".assistant-work-head") as HTMLElement;
    expect(within(pageHead).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "页面操作：上传到当前目录",
      "页面操作：刷新",
    ]);
    // 原型刷新按钮为全尺寸 .btn（非 btn-sm）且前置 refresh 图标。
    const refreshBtn = within(pageHead).getByRole("button", { name: "页面操作：刷新" });
    expect(refreshBtn).toHaveClass("btn");
    expect(refreshBtn).not.toHaveClass("btn-sm");
    expect(refreshBtn.querySelector("svg")).not.toBeNull();
  });
});

describe("app management (X10-167)", () => {
  function withApps(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_apps") {
        return Promise.resolve([{ package: "com.example.app", name: "示例应用" }]);
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      const custom = extra?.(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openApps() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "应用管理" }));
  }

  it("exports_an_apk_and_reports_the_save_directory", async () => {
    withApps((cmd) => {
      if (cmd === "export_apk") {
        return Promise.resolve({
          package: "com.example.app",
          dir: "/Users/test/Download/MirrorDock/APK/com.example.app",
          files: [
            { name: "base.apk", path: "/Users/test/Download/MirrorDock/APK/com.example.app/base.apk", bytes: 12345 },
          ],
          total_bytes: 12345,
        });
      }
      return undefined;
    });
    await openApps();

    expect(await screen.findByText("示例应用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导出 APK" }));
    await waitFor(() => {
      expect(screen.getByText(/已导出 示例应用/)).toBeInTheDocument();
    });
    const call = invokeMock.mock.calls.find(([cmd]) => cmd === "export_apk");
    expect(call?.[1]).toMatchObject({ serial: "phone", package: "com.example.app" });
  });

  it("reports_an_honest_error_when_export_fails", async () => {
    withApps((cmd) => {
      if (cmd === "export_apk") {
        return Promise.reject({ code: "apk_export_no_apk", message: "没有找到这个应用的 APK 文件。", recovery: "可能是系统预装或精简安装的应用。" });
      }
      return undefined;
    });
    await openApps();

    await screen.findByText("示例应用");
    fireEvent.click(screen.getByRole("button", { name: "导出 APK" }));
    await waitFor(() => {
      expect(screen.getByText(/没有找到这个应用的 APK/)).toBeInTheDocument();
    });
  });
});

describe("device control (X10-168)", () => {
  function withInfoDevice(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "device_info_snapshot") {
        return Promise.resolve({
          power: { battery_level: 80, charging: true, temperature: 30, storage_total: "107G", storage_free: "55G" },
          display: { brightness: 128, volume: 7 },
          performance: { cpu_percent: 14.5, mem_total_mb: 3906, mem_avail_mb: 1953, temperature: 33 },
          storage: { total: "107G", free: "55G", used: "52G", top_dirs: [] },
        });
      }
      // X10-183：存储分析独立异步命令（du 已从快照移出）。
      if (cmd === "storage_analysis") {
        return Promise.resolve({ total: "107G", free: "55G", used: "52G", top_dirs: [] });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      const custom = extra?.(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openInfo() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "设备信息" }));
  }

  it("loads_info_snapshot_on_entering", async () => {
    withInfoDevice();
    await openInfo();

    expect(await screen.findByRole("heading", { name: "亮度、音量与性能采样" })).toBeInTheDocument();
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "device_info_snapshot");
      expect(call?.[1]).toMatchObject({ serial: "phone" });
    });
    // 性能指标用真实数据渲染（非演示）；顶部概览与详细采样会各显示一次。
    expect((await screen.findAllByText("14.5%")).length).toBeGreaterThan(0);
    expect(screen.getByText("1953 / 3906 MB")).toBeInTheDocument();
  });

  it("brightness_slider_commits_set_device_brightness", async () => {
    withInfoDevice();
    await openInfo();

    const slider = await screen.findByRole("slider", { name: "屏幕亮度" });
    fireEvent.change(slider, { target: { value: "200" } });
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "set_device_brightness");
      expect(call?.[1]).toMatchObject({ serial: "phone", value: 200 });
    });
  });

  it("volume_slider_commits_set_device_volume", async () => {
    withInfoDevice();
    await openInfo();

    const slider = await screen.findByRole("slider", { name: "媒体音量" });
    fireEvent.change(slider, { target: { value: "12" } });
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "set_device_volume");
      expect(call?.[1]).toMatchObject({ serial: "phone", value: 12 });
    });
  });
});

describe("storage & file search (X10-169)", () => {
  function withStorageDevice(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "device_info_snapshot") {
        return Promise.resolve({
          power: { battery_level: 80, charging: true, temperature: 30, storage_total: "107G", storage_free: "55G" },
          display: { brightness: 128, volume: 7 },
          performance: { cpu_percent: 14.5, mem_total_mb: 3906, mem_avail_mb: 1953, temperature: 33 },
          storage: { total: "107G", free: "55G", used: "52G", top_dirs: [] },
        });
      }
      // X10-183：存储分析（df + du 顶层目录）独立异步命令，环形图数据源。
      if (cmd === "storage_analysis") {
        return Promise.resolve({
          total: "107G", free: "55G", used: "52G",
          top_dirs: [
            { name: "Android", bytes: 1288490188, human: "1.2G" },
            { name: "Download", bytes: 361758720, human: "345M" },
          ],
        });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      const custom = extra?.(cmd);
      return custom ?? baseInvoke(cmd);
    });
  }

  async function openInfo() {
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "设备信息" }));
  }

  it("loads_storage_analysis_and_renders_top_dirs", async () => {
    withStorageDevice();
    await openInfo();

    expect(await screen.findByRole("heading", { name: "存储环形图与文件搜索" })).toBeInTheDocument();
    // X10-183：顶层目录占用来自独立 storage_analysis（du 已移出快照）。
    // X10-223：占用条列表已删除，目录名/大小改由环形图图例承载，断言保持有效。
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "storage_analysis");
      expect(call?.[1]).toMatchObject({ serial: "phone" });
    });
    expect((await screen.findAllByText("1.2G")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("345M").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Android").length).toBeGreaterThan(0);
  });

  it("runs_file_search_and_lists_results", async () => {
    withStorageDevice((cmd) => {
      if (cmd === "search_phone_files") {
        return Promise.resolve([
          { path: "/storage/emulated/0/Download/report.pdf", name: "report.pdf", bytes: 0 },
        ]);
      }
      return undefined;
    });
    await openInfo();

    await screen.findByRole("heading", { name: "存储环形图与文件搜索" });
    const input = await screen.findByRole("searchbox", { name: "手机文件搜索" });
    fireEvent.change(input, { target: { value: "report" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "search_phone_files");
      expect(call?.[1]).toMatchObject({ serial: "phone", query: "report" });
    });
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
  });

  it("shows_an_honest_empty_search_result", async () => {
    withStorageDevice((cmd) => {
      if (cmd === "search_phone_files") return Promise.resolve([]);
      return undefined;
    });
    await openInfo();

    await screen.findByRole("heading", { name: "存储环形图与文件搜索" });
    const input = await screen.findByRole("searchbox", { name: "手机文件搜索" });
    fireEvent.change(input, { target: { value: "nothing" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    expect(await screen.findByText("没有找到匹配的文件。")).toBeInTheDocument();
  });
});

describe("recording to gif (X10-170)", () => {
  function withEndedRecording(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
        case "mirror_sessions":
        case "mirror_session":
          return Promise.resolve(
            cmd === "mirror_sessions"
              ? [{ phase: "streaming", serial: "phone", first_frame: "reached", error: null }]
              : { phase: "streaming", serial: "phone", first_frame: "reached", error: null },
          );
        case "entitlement_status":
          return Promise.resolve({ edition: "pro", key_id: "k", expires_at: null });
        case "current_recording":
          return Promise.resolve({
            file_name: "mirrordock-record-x.mp4",
            path: "/v/MirrorDock/mirrordock-record-x.mp4",
            active: false,
          });
        case "list_device_files":
          return Promise.resolve([]);
        default:
          return extra?.(cmd) ?? baseInvoke(cmd);
      }
    });
  }

  it("converts_an_ended_recording_to_gif", async () => {
    withEndedRecording((cmd) => {
      if (cmd === "convert_recording_to_gif") {
        return Promise.resolve({
          file_name: "mirrordock-record-x.gif",
          path: "/v/MirrorDock/mirrordock-record-x.gif",
          bytes: 12345,
        });
      }
      return undefined;
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "录像" }));

    const btn = await screen.findByRole("button", { name: "转为 GIF" });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([cmd]) => cmd === "convert_recording_to_gif");
      expect(call?.[1]).toMatchObject({ input: "/v/MirrorDock/mirrordock-record-x.mp4" });
    });
    expect(await screen.findByText(/已生成 GIF：mirrordock-record-x.gif/)).toBeInTheDocument();
  });

  it("reports_an_honest_error_when_ffmpeg_is_missing", async () => {
    withEndedRecording((cmd) => {
      if (cmd === "convert_recording_to_gif") {
        return Promise.reject({
          code: "gif_ffmpeg_missing",
          message: "本机没有找到 ffmpeg，无法转 GIF。",
          recovery: "请安装 ffmpeg（macOS：brew install ffmpeg）后重试。",
        });
      }
      return undefined;
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "录像" }));

    const btn = await screen.findByRole("button", { name: "转为 GIF" });
    fireEvent.click(btn);
    expect(await screen.findByText(/没有找到 ffmpeg/)).toBeInTheDocument();
  });
});

// X10-174 回归（v0.4.44 白屏修复）：后端某条命令在异常时序下返回 null 时，
// 前端渲染期若直接读 .length / .map / Object.keys 会抛错；App 没有 ErrorBoundary，
// React 渲染期抛错会卸载整树 → 全局按键失效、分类页无法切换（v0.4.43 用户实测）。
// 修复：4 处 invoke 结果加 ?? [] / ?? {} 兜底。这里锁定：命令返回 null 时页面必须
// 保持空态而非白屏，且侧栏导航仍可切换。
describe("null-invoke regression: backend returning null must not blank the app", () => {
  function renderWithNulls(nullCmds: string[]) {
    invokeMock.mockImplementation((cmd: string) => {
      if (nullCmds.includes(cmd)) return Promise.resolve(null);
      return baseInvoke(cmd);
    });
    render(<App />);
  }

  it("get_desktop_prefs returning null keeps the home page alive", async () => {
    renderWithNulls(["get_desktop_prefs"]);
    // buildDesktopPrefDevices 在组件体顶层执行 Object.keys(prefs)，prefs=null 会击穿所有页面。
    expect(await screen.findByRole("heading", { name: "设备中心" })).toBeInTheDocument();
    expect(screen.getByText("在电脑上安心使用手机")).toBeInTheDocument();
  });

  it("mirror_sessions returning null keeps navigation responsive", async () => {
    renderWithNulls(["mirror_sessions"]);
    // sessions.map 在组件体顶层执行，sessions=null 会击穿所有页面。
    expect(await screen.findByRole("heading", { name: "设备中心" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "会话控制" })[0]);
    expect(await screen.findByRole("heading", { name: "会话参数" })).toBeInTheDocument();
  });

  it("companion_paired_devices returning null keeps the connect page alive", async () => {
    renderWithNulls(["companion_paired_devices"]);
    // pairedDevices.length 只在「连接与授权」页读取，切到该页才能触发潜在崩溃。
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    expect(await screen.findByRole("heading", { name: "连接与授权" })).toBeInTheDocument();
  });

  it("list_trusted_wireless_devices returning null keeps the connect page alive", async () => {
    renderWithNulls(["list_trusted_wireless_devices"]);
    // trustedDevices.length 只在「连接与授权」页读取。
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    expect(await screen.findByRole("heading", { name: "连接与授权" })).toBeInTheDocument();
  });

  it("all four commands returning null never blanks navigation across views", async () => {
    renderWithNulls([
      "get_desktop_prefs",
      "mirror_sessions",
      "companion_paired_devices",
      "list_trusted_wireless_devices",
    ]);
    const sidebar = openAllToolsForTest();
    expect(await screen.findByRole("heading", { name: "设备中心" })).toBeInTheDocument();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    expect(await screen.findByRole("heading", { name: "连接与授权" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "会话控制" })[0]);
    expect(await screen.findByRole("heading", { name: "会话参数" })).toBeInTheDocument();
  });
});

// X10-216：跨设备竞态守卫。五条读链路（files/fm/info/storage/power）都用世代号作废
// 旧设备的在途请求——切换设备后，旧请求的晚到成功响应不得覆盖新设备视图，晚到失败
// 响应不得清空新设备数据或冒名报错。用手动可控的 deferred promise 复现「晚到」。
describe("cross-device stale response guards (X10-216)", () => {
  // jsdom 不实现 Element.scrollTo；openView 在重复点击同一导航时会调用它。
  const originalScrollTo = Element.prototype.scrollTo;
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn() as typeof Element.prototype.scrollTo;
  });
  afterEach(() => {
    Element.prototype.scrollTo = originalScrollTo;
  });

  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function twoDevices() {
    return adbCheck({
      devices: [
        testDevice("serial-a", "Pixel A", "ready"),
        testDevice("serial-b", "Pixel B", "ready"),
      ],
    });
  }

  // 设备切换器只在设备中心 Hero 卡下方渲染（devices > 1）；先回到设备中心再点目标设备卡。
  async function switchDevice(label: string) {
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "设备中心" }));
    await waitFor(() => expect(document.querySelector(".device-switcher")).toBeInTheDocument());
    const switcher = document.querySelector(".device-switcher") as HTMLElement;
    fireEvent.click(within(switcher).getByRole("button", { name: new RegExp(label) }));
  }

  function argSerial(args: unknown) {
    return (args as { serial: string }).serial;
  }

  async function waitForCall(cmd: string, serial: string) {
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([c, args]) => c === cmd && argSerial(args) === serial);
      expect(call).toBeTruthy();
    });
  }

  it("file_manager_drops_a_late_directory_response_from_the_previous_device", async () => {
    const dirA = deferred<unknown[]>();
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") return Promise.resolve(twoDevices());
      if (cmd === "list_phone_dir") {
        return argSerial(args) === "serial-a"
          ? dirA.promise
          : Promise.resolve([{ name: "B-项目资料", kind: "dir", size: 0, modified: 1735689600 }]);
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });

    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件管理" }));
    await waitForCall("list_phone_dir", "serial-a");

    await switchDevice("Pixel B");
    fireEvent.click(within(openAllToolsForTest()).getByRole("button", { name: "文件管理" }));
    await waitForCall("list_phone_dir", "serial-b");

    // A 设备的晚到成功响应带着 A 的目录，必须被世代守卫丢弃。
    dirA.resolve([{ name: "A-旧设备文件.pdf", kind: "file", size: 1024, modified: 1735689600 }]);
    expect(await screen.findByText("B-项目资料")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("A-旧设备文件.pdf")).not.toBeInTheDocument());
    expect(screen.queryByText("目录读取失败")).not.toBeInTheDocument();
  });

  it("file_manager_drops_a_late_failure_from_the_previous_device_and_recovers_busy", async () => {
    const dirA = deferred<unknown[]>();
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") return Promise.resolve(twoDevices());
      if (cmd === "list_phone_dir") {
        return argSerial(args) === "serial-a"
          ? dirA.promise
          : Promise.resolve([{ name: "B-项目资料", kind: "dir", size: 0, modified: 1735689600 }]);
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });

    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件管理" }));
    await waitForCall("list_phone_dir", "serial-a");

    await switchDevice("Pixel B");
    fireEvent.click(within(openAllToolsForTest()).getByRole("button", { name: "文件管理" }));
    await waitForCall("list_phone_dir", "serial-b");

    // A 设备的晚到失败不得在 B 设备视图冒名报错，也不得把 busy 卡死。
    dirA.reject(new Error("serial-a 已掉线"));
    expect(await screen.findByText("B-项目资料")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("目录读取失败")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "重新读取" })).not.toBeInTheDocument();
  });

  it("file_transfer_drops_a_late_file_list_from_the_previous_device", async () => {
    const filesA = deferred<string[]>();
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") return Promise.resolve(twoDevices());
      if (cmd === "list_device_files") {
        return argSerial(args) === "serial-a"
          ? filesA.promise
          : Promise.resolve(["B-月度报表.xlsx"]);
      }
      return baseInvoke(cmd);
    });

    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件传输" }));
    await waitForCall("list_device_files", "serial-a");

    await switchDevice("Pixel B");
    fireEvent.click(within(openAllToolsForTest()).getByRole("button", { name: "文件传输" }));
    await waitForCall("list_device_files", "serial-b");

    filesA.resolve(["A-过期清单.txt"]);
    expect(await screen.findByText("B-月度报表.xlsx")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("A-过期清单.txt")).not.toBeInTheDocument());
    expect(screen.queryByText(/无法读取手机上的文件列表/)).not.toBeInTheDocument();
  });

  it("home_hero_keeps_the_new_devices_battery_when_the_previous_power_call_fails_late", async () => {
    const powerA = deferred<unknown>();
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") return Promise.resolve(twoDevices());
      if (cmd === "device_battery_storage") {
        return argSerial(args) === "serial-a"
          ? powerA.promise
          : Promise.resolve({
              battery_level: 42,
              charging: false,
              temperature: 31,
              storage_total: "256G",
              storage_free: "128G",
            });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });

    render(<App />);
    await waitForCall("device_battery_storage", "serial-a");
    await switchDevice("Pixel B");
    await waitForCall("device_battery_storage", "serial-b");

    expect((await screen.findAllByText("42%")).length).toBeGreaterThan(0);
    // A 设备的晚到失败不得把 B 设备 Hero 卡的真实电量打回占位符。
    powerA.reject(new Error("serial-a 离线"));
    await waitFor(() => expect(screen.getAllByText("42%").length).toBeGreaterThan(0));
  });

  it("device_info_drops_late_snapshot_and_storage_failures_from_the_previous_device", async () => {
    const snapA = deferred<unknown>();
    const storageA = deferred<unknown>();
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "check_adb_devices") return Promise.resolve(twoDevices());
      if (cmd === "device_info_snapshot") {
        return argSerial(args) === "serial-a"
          ? snapA.promise
          : Promise.resolve({
              power: { battery_level: 55, charging: false, temperature: 30, storage_total: "128G", storage_free: "60G" },
              display: { brightness: 100, volume: 5 },
              performance: { cpu_percent: 33.3, mem_total_mb: 3906, mem_avail_mb: 1953, temperature: 32 },
              storage: { total: "128G", free: "60G", used: "68G", top_dirs: [] },
            });
      }
      if (cmd === "storage_analysis") {
        return argSerial(args) === "serial-a"
          ? storageA.promise
          : Promise.resolve({ total: "128G", free: "60G", used: "68G", top_dirs: [] });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });

    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "设备信息" }));
    await waitForCall("device_info_snapshot", "serial-a");
    await waitForCall("storage_analysis", "serial-a");

    await switchDevice("Pixel B");
    fireEvent.click(within(openAllToolsForTest()).getByRole("button", { name: "设备信息" }));
    await waitForCall("device_info_snapshot", "serial-b");
    await waitForCall("storage_analysis", "serial-b");

    // 两条 A 设备链路同时晚到失败：B 设备数据保留，且不出现 A 的冒名报错。
    snapA.reject(new Error("A 快照读取失败"));
    storageA.reject(new Error("A 存储分析失败"));
    // CPU 占用会在快照区与性能区各渲染一次。
    expect((await screen.findAllByText("33.3%")).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.queryByText(/无法读取设备信息/)).not.toBeInTheDocument();
      expect(screen.queryByText(/无法读取存储分析/)).not.toBeInTheDocument();
    });
  });
});

// X10-217：应用清单失败态、APK 队列合并去重、失败项重试、定时录制 busy 守卫与 a11y 补全。
describe("batch 3 UX and state-machine fixes (X10-217)", () => {
  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function readyDeviceFixture(extra?: (cmd: string) => Promise<unknown> | undefined) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return extra?.(cmd) ?? baseInvoke(cmd);
    });
  }

  it("apps_load_failure_shows_an_alert_and_manual_retry_recovers", async () => {
    let appsCalls = 0;
    readyDeviceFixture((cmd) => {
      if (cmd === "list_device_apps") {
        appsCalls += 1;
        return appsCalls === 1
          ? Promise.reject({ code: "apps_unavailable", message: "手机读取应用清单超时", recovery: "重新连接后再试" })
          : Promise.resolve([]);
      }
      return undefined;
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "应用管理" }));

    // 失败不得伪装成「设备没有应用」的空态：alert 留痕并给出真实原因与重试入口。
    const alertBox = await screen.findByRole("alert");
    expect(within(alertBox).getByText("应用清单读取失败")).toBeInTheDocument();
    expect(within(alertBox).getByText(/手机读取应用清单超时/)).toBeInTheDocument();
    const retry = within(alertBox).getByRole("button", { name: "重新读取" });

    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    // 重试成功（真空列表）：回到普通空态，错误块不再出现。
    expect(await screen.findByText(/尚未读取应用清单/)).toBeInTheDocument();
    expect(appsCalls).toBe(2);
  });

  it("apk_picker_merges_a_second_selection_instead_of_replacing_the_queue", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    readyDeviceFixture();
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "批量安装" }));
    const dropzone = await screen.findByRole("button", { name: /把 APK 拖到这里，或点击选择/ });

    // 无失败项时「重试失败项」必须禁用，杜绝空跑一轮安装。
    expect(screen.getByRole("button", { name: "重试失败项" })).toBeDisabled();

    vi.mocked(open).mockResolvedValue(["/tmp/a.apk"]);
    fireEvent.click(dropzone);
    expect(await screen.findByText("1 个 APK")).toBeInTheDocument();
    expect(await screen.findByText(/已加入 1 个 APK 到安装队列/)).toBeInTheDocument();

    // 第二次选择含 1 个新包 + 1 个重复包：追加而不是整队覆盖。
    vi.mocked(open).mockResolvedValue(["/tmp/b.apk", "/tmp/a.apk"]);
    fireEvent.click(dropzone);
    const table = await screen.findByRole("table");
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
    expect(screen.getByText("a.apk")).toBeInTheDocument();
    expect(screen.getByText("b.apk")).toBeInTheDocument();
    expect(screen.getByText(/已加入 1 个 APK 到安装队列，1 个重复已跳过/)).toBeInTheDocument();

    // 全重复：队列不变，给出明确反馈而非静默成功。
    vi.mocked(open).mockResolvedValue(["/tmp/a.apk"]);
    fireEvent.click(dropzone);
    expect(await screen.findByText(/都已在安装队列中，未重复添加/)).toBeInTheDocument();
    expect(within(table).getAllByRole("row")).toHaveLength(3);
  });

  it("retry_failed_only_resubmits_failed_apks_and_keeps_successful_entries", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue(["/tmp/a.apk", "/tmp/b.apk"]);
    let installCalls = 0;
    readyDeviceFixture((cmd) => {
      if (cmd === "install_apk_to_device") {
        installCalls += 1;
        return installCalls === 2
          ? Promise.reject({ code: "apk_install_failed", message: "INSTALL_FAILED_VERIFICATION_FAILURE", recovery: "重试" })
          : Promise.resolve({ file_name: "x.apk", bytes: 1024, summary: "安装完成。" });
      }
      return undefined;
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "批量安装" }));
    fireEvent.click(await screen.findByRole("button", { name: /把 APK 拖到这里，或点击选择/ }));
    fireEvent.click(await screen.findByRole("button", { name: "全部安装" }));

    expect(await screen.findByText(/批量安装结束：1 个成功，1 个失败/)).toBeInTheDocument();
    const retryButton = screen.getByRole("button", { name: "重试失败项" });
    expect(retryButton).toBeEnabled();

    fireEvent.click(retryButton);
    expect(await screen.findByText(/失败项重试结束：1 个成功/)).toBeInTheDocument();

    // 首轮 2 次 + 重试 1 次；重试只发 b.apk，成功项 a.apk 不重装。
    const installArgs = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "install_apk_to_device")
      .map(([, args]) => (args as { apkPath: string }).apkPath);
    expect(installCalls).toBe(3);
    expect(installArgs).toEqual(["/tmp/a.apk", "/tmp/b.apk", "/tmp/b.apk"]);
    expect(screen.getAllByText("已安装")).toHaveLength(2);
  });

  async function createPlan() {
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "定时录制" }));
    await screen.findByRole("heading", { name: "工具箱" });
    expect(screen.getByRole("tab", { name: "定时录制" })).toHaveAttribute("aria-selected", "true");
    fireEvent.change(screen.getByRole("textbox", { name: "计划名称" }), { target: { value: "晚间录制" } });
    fireEvent.submit(screen.getByRole("form", { name: "添加录制计划" }));
    const planRow = (await screen.findByText("晚间录制 09:30")).closest("tr") as HTMLElement;
    return planRow;
  }

  it("pro_plan_record_button_shows_starting_state_and_blocks_double_submit", async () => {
    const started = deferred<{ file_name: string; path: string; active: boolean }>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "entitlement_status") {
        return Promise.resolve({ edition: "pro", key_id: "key-1", expires_at: null });
      }
      if (cmd === "start_recording") return started.promise;
      return baseInvoke(cmd);
    });
    render(<App />);
    const planRow = await createPlan();

    const recordButton = within(planRow).getByRole("button", { name: "立即录制" });
    fireEvent.click(recordButton);

    // 在途：文案切「启动中…」并禁用，重复点击不会产生第二条 start_recording。
    const pending = await within(planRow).findByRole("button", { name: "启动中…" });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "start_recording")).toHaveLength(1),
    );

    started.resolve({ file_name: "r.mp4", path: "/tmp/r.mp4", active: true });
    // 返回后按钮恢复「立即录制」；因已有录制进行中，保持禁用并给出 title 说明。
    const settled = await within(planRow).findByRole("button", { name: "立即录制" });
    expect(settled).toBeDisabled();
    expect(settled).toHaveAttribute("title", "已有录制进行中");
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "start_recording")).toHaveLength(1);
  });

  it("free_edition_plan_recording_is_blocked_without_calling_backend", async () => {
    render(<App />);
    const planRow = await createPlan();

    fireEvent.click(within(planRow).getByRole("button", { name: "立即录制" }));
    expect(await screen.findByText(/未执行：录制是专业版功能/)).toBeInTheDocument();
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "start_recording")).toBe(false);
    expect(within(planRow).getByRole("button", { name: "立即录制" })).toBeEnabled();
  });

  it("wireless_pairing_inputs_expose_accessible_names", async () => {
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    // 配对码输入框位于「无线调试」标签页（伴侣配对页是扫码流程，没有这两个输入框）。
    fireEvent.click(await screen.findByRole("button", { name: "无线调试" }));
    expect(await screen.findByRole("textbox", { name: "配对地址与端口" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "6 位配对码" })).toBeInTheDocument();
  });
});

// X10-218：主题化确认对话框替代 window.confirm；命令面板/灯箱的 Esc 与焦点还原。
describe("dialogs and focus management (X10-218)", () => {
  it("cmdk_restores_focus_to_its_trigger_after_escape", async () => {
    render(<App />);
    const trigger = await screen.findByRole("button", { name: "打开命令面板" });
    trigger.focus();
    fireEvent.click(trigger);

    const panel = await screen.findByRole("dialog", { name: "命令面板" });
    const input = within(panel).getByRole("combobox");
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument(),
    );
    expect(trigger).toHaveFocus();
  });

  it("cmdk_opens_with_hotkey_and_escape_returns_focus_to_body", async () => {
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const panel = await screen.findByRole("dialog", { name: "命令面板" });

    // 热键打开前没有具体元素持有焦点（保存的是 body），关闭后不得聚焦到已卸载的输入框。
    fireEvent.keyDown(within(panel).getByRole("combobox"), { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "命令面板" })).not.toBeInTheDocument(),
    );
    expect(document.body).toHaveFocus();
  });

  it("confirm_dialog_cancel_and_escape_abort_deletion_while_confirm_runs_it", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_files") return Promise.resolve(["报告.pdf"]);
      if (cmd === "delete_device_file") return Promise.resolve(undefined);
      return baseInvoke(cmd);
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "文件传输" }));
    const deleteRowButton = await screen.findByRole("button", { name: "删除" });

    // 取消：对话框关闭且后端删除命令一次都不发。
    fireEvent.click(deleteRowButton);
    let dialog = await screen.findByRole("dialog", { name: "删除手机文件" });
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "删除手机文件" })).not.toBeInTheDocument(),
    );
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "delete_device_file")).toHaveLength(0);

    // Esc 同样视为放弃。
    fireEvent.click(deleteRowButton);
    dialog = await screen.findByRole("dialog", { name: "删除手机文件" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "删除手机文件" })).not.toBeInTheDocument(),
    );
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "delete_device_file")).toHaveLength(0);

    // 确认后才真正调用删除，且只调一次。
    fireEvent.click(deleteRowButton);
    dialog = await screen.findByRole("dialog", { name: "删除手机文件" });
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "delete_device_file")).toHaveLength(1),
    );
  });

  it("lightbox_closes_on_escape_and_restores_focus_to_the_gallery_card", async () => {
    class ObserverMock {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("IntersectionObserver", ObserverMock);
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_gallery_media") {
        return Promise.resolve([
          { id: "a", name: "A.jpg", path: "/storage/emulated/0/DCIM/Camera/A.jpg", kind: "image", dateAdded: 1734000000, size: 2048 },
        ]);
      }
      if (cmd === "fetch_gallery_preview") {
        return Promise.resolve({ path: "/tmp/A-preview.jpg" });
      }
      if (cmd === "list_device_files") return Promise.resolve([]);
      return baseInvoke(cmd);
    });
    render(<App />);
    fireEvent.click(await within(openAllToolsForTest()).findByRole("button", { name: "相册" }));

    const thumb = (await waitFor(() => {
      const node = document.querySelector('[data-gallery-preview-path="/storage/emulated/0/DCIM/Camera/A.jpg"]');
      expect(node).toBeTruthy();
      return node;
    })) as HTMLElement;
    // jsdom 的 fireEvent.click 不复现浏览器「点击即聚焦」，显式聚焦模拟真实交互顺序。
    thumb.focus();
    fireEvent.click(thumb);

    const lightbox = await screen.findByRole("dialog", { name: "A.jpg" });
    expect(within(lightbox).getByRole("button", { name: "关闭" })).toHaveFocus();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "A.jpg" })).not.toBeInTheDocument(),
    );
    expect(thumb).toHaveFocus();
  });
});

// X10-219 性能批次：轮询可见性门控、overlay 写 IPC 去重、qrcode 按需加载。
describe("polling gating and lazy qrcode (X10-219)", () => {
  function mockStreamingSession() {
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
        case "mirror_sessions":
        case "mirror_session":
          return Promise.resolve(
            cmd === "mirror_sessions"
              ? [{ phase: "streaming", serial: "phone", first_frame: "reached", error: null }]
              : { phase: "streaming", serial: "phone", first_frame: "reached", error: null },
          );
        default:
          return baseInvoke(cmd);
      }
    });
  }

  it("pin_pad_probe_skips_while_hidden_and_refreshes_immediately_when_visible_again", async () => {
    mockStreamingSession();
    render(<App />);
    const probeCount = () =>
      invokeMock.mock.calls.filter(([cmd]) => cmd === "probe_pin_pad_state").length;
    // 会话进行中 effect 首拍立即探测一次。
    await waitFor(() => expect(probeCount()).toBe(1));

    const setVisibility = (state: DocumentVisibilityState) =>
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
    try {
      setVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      // 切到隐藏只是事件通知，不得触发任何补探。
      expect(probeCount()).toBe(1);

      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      // 重新可见立即补一次，而不是等满 8 秒节奏。
      await waitFor(() => expect(probeCount()).toBe(2));
    } finally {
      // jsdom 的 visibilityState 定义在 Document 原型上：删除自有覆盖，避免污染后续测试。
      Reflect.deleteProperty(document, "visibilityState");
      expect(document.visibilityState).toBe("visible");
    }
  });

  it("companion_pairing_renders_qr_img_through_dynamic_qrcode_import", async () => {
    const offer = {
      version: 1,
      hosts: ["192.168.1.5", "127.0.0.1"],
      port: 45123,
      token: "AB234567CDEF2345",
      fingerprint: "a".repeat(64),
    };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "companion_begin_pairing") return Promise.resolve(offer);
      if (cmd === "companion_pairing_status") {
        return Promise.resolve({ phase: "listening", events: [], offer });
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    await openCompanionConnectMode();
    fireEvent.click(screen.getByRole("button", { name: "开始配对" }));
    const img = await screen.findByRole("img", { name: "伴侣 App 配对二维码" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,qr-mock");
  });

  it("wireless_qr_pairing_renders_qr_img_through_dynamic_qrcode_import", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "begin_qr_pairing") {
        return Promise.resolve({
          payload: "WIFI:MIRRORDOCK",
          service_name: "MirrorDock",
          pairing_code: "123456",
        });
      }
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "连接与授权" }));
    fireEvent.click(await screen.findByRole("button", { name: /^无线调试$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "生成配对二维码" }));
    const img = await screen.findByRole("img", { name: "无线调试配对二维码" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,qr-mock");
  });

  it("overlay_tracking_skips_write_ipc_when_geometry_unchanged_and_resumes_on_change", async () => {
    const boundsA = { x: 0, y: 0, width: 400, height: 800 };
    const boundsB = { x: 12, y: 8, width: 420, height: 840 };
    let geometryCalls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "check_adb_devices":
          return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
        case "mirror_sessions":
        case "mirror_session":
          return Promise.resolve(
            cmd === "mirror_sessions"
              ? [{ phase: "streaming", serial: "phone", first_frame: "reached", error: null }]
              : { phase: "streaming", serial: "phone", first_frame: "reached", error: null },
          );
        case "list_mirror_windows":
          return Promise.resolve([
            { serial: "phone", window_id: 7, owner_pid: 42, title: "phone", bounds: boundsA },
          ]);
        case "open_mirror_overlay":
        case "update_mirror_overlay_bounds":
          return Promise.resolve(null);
        case "get_mirror_window_geometry":
          geometryCalls += 1;
          return Promise.resolve({
            serial: "phone",
            window_id: 7,
            owner_pid: 42,
            title: "phone",
            bounds: geometryCalls <= 2 ? boundsA : boundsB,
          });
        default:
          return baseInvoke(cmd);
      }
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "投屏演示" }));
    const laserButton = await screen.findByRole("button", { name: "激光笔" });
    await waitFor(() => expect(laserButton).toBeEnabled());
    fireEvent.click(laserButton);
    await screen.findByRole("button", { name: "关闭激光笔" });

    const writeCount = () =>
      invokeMock.mock.calls.filter(([cmd]) => cmd === "update_mirror_overlay_bounds").length;
    // 两次 300ms 轮询都返回同一几何：读 IPC 持续（第 2 次已发生），
    // 写 IPC 只允许首轮同步一次。不使用固定 sleep，避免高负载下与下一个 tick 竞态。
    await waitFor(() => expect(geometryCalls).toBeGreaterThanOrEqual(2));
    expect(writeCount()).toBe(1);

    // 第 3 次轮询起 mock 返回 boundsB：几何变化后立即恢复写 IPC 同步 overlay。
    await waitFor(() => expect(writeCount()).toBe(2));
  });
});

// X10-221 重页面减载：相册 / 应用清单首屏渲染窗口收敛 + 手动「加载更多」补齐。
// jsdom 的 IntersectionObserver 构造存在但回调不触发，滚动自动追加在测试里不会发生，
// 因此这里确定性地验证首屏窗口与手动按钮两条契约。
describe("X10-221 长列表首屏窗口化", () => {
  // jsdom 不提供 IntersectionObserver；空构造即可——回调不触发，确定性验证手动加载路径。
  class ObserverMock {
    observe = vi.fn();
    disconnect = vi.fn();
    unobserve = vi.fn();
  }

  it("相册 35 条时首屏只渲染 28 张，点「加载更多」补齐全部", async () => {
    vi.stubGlobal("IntersectionObserver", ObserverMock);
    const media = Array.from({ length: 35 }, (_, index) => ({
      id: `m${index}`,
      name: `p${index}.jpg`,
      path: `/sdcard/DCIM/Camera/p${index}.jpg`,
      kind: "image" as const,
      dateAdded: 1_734_000_000 + index,
      size: 1000 + index,
    }));
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_gallery_media") return Promise.resolve(media);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "相册" }));

    const selectButtons = await screen.findAllByRole("button", { name: /^选择 / });
    expect(selectButtons).toHaveLength(28);
    const loadMore = screen.getByRole("button", { name: "加载更多（还有 7 条）" });
    fireEvent.click(loadMore);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^选择 / })).toHaveLength(35),
    );
    expect(screen.queryByRole("button", { name: /^加载更多/ })).not.toBeInTheDocument();
  });

  it("应用清单 65 个时首屏只渲染 60 行，点「加载更多」补齐全部", async () => {
    vi.stubGlobal("IntersectionObserver", ObserverMock);
    const apps = Array.from({ length: 65 }, (_, index) => ({
      package: `com.example.app${index}`,
      name: `应用${index}`,
    }));
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "check_adb_devices") {
        return Promise.resolve(adbCheck({ devices: [testDevice("phone", "Pixel 8", "ready")] }));
      }
      if (cmd === "list_device_apps") return Promise.resolve(apps);
      return baseInvoke(cmd);
    });
    render(<App />);
    const sidebar = openAllToolsForTest();
    fireEvent.click(within(sidebar).getByRole("button", { name: "应用管理" }));

    const openButtons = await screen.findAllByRole("button", { name: "打开" });
    expect(openButtons).toHaveLength(60);
    const loadMore = screen.getByRole("button", { name: "加载更多（还有 5 项）" });
    fireEvent.click(loadMore);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "打开" })).toHaveLength(65),
    );
    expect(screen.queryByRole("button", { name: /^加载更多/ })).not.toBeInTheDocument();
  });
});

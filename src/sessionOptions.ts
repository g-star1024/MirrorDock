export type VideoCodec = "h264" | "h265" | "av1";

export type SessionOptions = {
  quality: "smooth" | "balanced" | "sharp";
  video_codec: VideoCodec;
  fullscreen: boolean;
  always_on_top: boolean;
  rotation: number;
  keep_awake: boolean;
  record: boolean;
  clipboard_autosync: boolean;
  audio: boolean;
  mic_audio: boolean;
  shortcut_mod: string | null;
  show_touches: boolean;
  keyboard_uhid: boolean;
  read_only: boolean;
  max_fps: number | null;
  desktop_mode: boolean;
  desktop_app: string | null;
  camera_source: boolean;
};

export type DesktopPref = { desktop_mode: boolean; desktop_app: string | null };

/** Compose device-level desktop settings over global mirror options. */
export function composeOptionsWithDesktop(options: SessionOptions, pref: DesktopPref | null): SessionOptions {
  if (!pref) return options;
  return {
    ...options,
    desktop_mode: pref.desktop_mode,
    desktop_app: pref.desktop_mode ? pref.desktop_app : null,
    camera_source: pref.desktop_mode ? false : options.camera_source,
  };
}

export const defaultOptions: SessionOptions = {
  quality: "balanced",
  video_codec: "h264",
  fullscreen: false,
  always_on_top: false,
  rotation: 0,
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
};

/** Read and normalize the same session settings used by the legacy React UI. */
export function readOptions(): SessionOptions {
  try {
    const value = JSON.parse(localStorage.getItem("mirrordock.sessionOptions") ?? "null");
    if (value && ["smooth", "balanced", "sharp"].includes(value.quality) && [0, 90, 180, 270].includes(value.rotation) && typeof value.fullscreen === "boolean" && typeof value.always_on_top === "boolean") {
      return {
        quality: value.quality,
        video_codec: ["h264", "h265", "av1"].includes(value.video_codec) ? value.video_codec : "h264",
        rotation: value.rotation,
        fullscreen: value.fullscreen,
        always_on_top: value.always_on_top,
        keep_awake: typeof value.keep_awake === "boolean" ? value.keep_awake : true,
        record: typeof value.record === "boolean" ? value.record : false,
        clipboard_autosync: typeof value.clipboard_autosync === "boolean" ? value.clipboard_autosync : true,
        audio: typeof value.audio === "boolean" ? value.audio : true,
        mic_audio: typeof value.mic_audio === "boolean" ? value.mic_audio : false,
        shortcut_mod: ["lctrl", "rctrl", "lalt", "ralt", "lsuper", "rsuper"].includes(value.shortcut_mod) ? value.shortcut_mod : null,
        show_touches: typeof value.show_touches === "boolean" ? value.show_touches : false,
        keyboard_uhid: typeof value.keyboard_uhid === "boolean" ? value.keyboard_uhid : true,
        read_only: typeof value.read_only === "boolean" ? value.read_only : false,
        max_fps: [24, 30, 60].includes(value.max_fps) ? value.max_fps : null,
        desktop_mode: typeof value.desktop_mode === "boolean" ? value.desktop_mode : false,
        desktop_app: typeof value.desktop_app === "string" && value.desktop_app.trim() ? value.desktop_app.trim() : null,
        camera_source: typeof value.camera_source === "boolean" ? value.camera_source : false,
      };
    }
  } catch {
    /* Invalid or unavailable local settings use defaults. */
  }
  return defaultOptions;
}

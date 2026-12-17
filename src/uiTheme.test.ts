import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import auroraHtml from "../aurora.html?raw";
import {
  UI_THEME_STORAGE_KEY,
  UI_THEMES,
  applyUiTheme,
  isUiThemeKey,
  readUiTheme,
  themeMeta,
  writeUiTheme,
} from "./uiTheme";

describe("ui theme preference", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = "";
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", "light dark");
  });

  it("falls back to the default theme for missing or unknown values", () => {
    expect(readUiTheme()).toBe("e");
    localStorage.setItem(UI_THEME_STORAGE_KEY, "unknown");
    expect(readUiTheme()).toBe("e");
    expect(isUiThemeKey("d")).toBe(true);
    expect(isUiThemeKey("z")).toBe(false);
  });

  it("round-trips every theme through localStorage", () => {
    for (const theme of UI_THEMES) {
      writeUiTheme(theme.key);
      expect(readUiTheme()).toBe(theme.key);
    }
  });

  it("keeps theme metadata unique and marks only the dark console as dark", () => {
    expect(new Set(UI_THEMES.map((theme) => theme.key)).size).toBe(UI_THEMES.length);
    expect(UI_THEMES.filter((theme) => theme.colorScheme === "dark").map((theme) => theme.key)).toEqual(["b"]);
    expect(themeMeta("d").label).toBe("留白 Paper");
  });

  it("reflects the selected theme on the document root", () => {
    applyUiTheme("b");
    expect(document.documentElement.dataset.theme).toBe("b");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe("dark");
    applyUiTheme("a");
    expect(document.documentElement.dataset.theme).toBe("a");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });
});

const auroraBootstrap = auroraHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

describe("Aurora first-paint theme bootstrap", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.appearance;
    delete document.documentElement.dataset.palette;
    document.documentElement.style.colorScheme = "";
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", "light");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function applyBootstrap(systemDark = false) {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: systemDark && query === "(prefers-color-scheme: dark)",
      media: query,
    })));
    new Function(auroraBootstrap)();
  }

  it("defaults to the system appearance and glass palette without stored preferences", () => {
    applyBootstrap();
    expect(document.documentElement.dataset.appearance).toBe("system");
    expect(document.documentElement.dataset.palette).toBe("e");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe("light");
  });

  it("resolves system appearance from the current OS color scheme", () => {
    localStorage.setItem("md-pc-proto-theme", "system");
    applyBootstrap(true);
    expect(document.documentElement.dataset.appearance).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("keeps the selected palette independent of explicit light and dark appearance", () => {
    localStorage.setItem("md-pc-proto-theme", "dark");
    localStorage.setItem("md-pc-proto-palette", "c");
    applyBootstrap();
    expect(document.documentElement.dataset.palette).toBe("c");
    expect(document.documentElement.dataset.appearance).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");

    localStorage.setItem("md-pc-proto-theme", "light");
    applyBootstrap(true);
    expect(document.documentElement.dataset.palette).toBe("c");
    expect(document.documentElement.dataset.appearance).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("migrates a legacy dark preference without a saved palette to Midnight", () => {
    localStorage.setItem("md-pc-proto-theme", "dark");
    applyBootstrap();
    expect(document.documentElement.dataset.palette).toBe("b");
    expect(document.documentElement.dataset.appearance).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("falls back to system for an unknown appearance value", () => {
    localStorage.setItem("md-pc-proto-theme", "unknown");
    localStorage.setItem("md-pc-proto-palette", "d");
    applyBootstrap(true);
    expect(document.documentElement.dataset.appearance).toBe("system");
    expect(document.documentElement.dataset.palette).toBe("d");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

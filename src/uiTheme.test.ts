import { beforeEach, describe, expect, it } from "vitest";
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
    delete document.documentElement.dataset.palette;
    document.documentElement.style.colorScheme = "";
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", "light");
  });

  function applyBootstrap() {
    new Function(auroraBootstrap)();
  }

  it("defaults to the light glass theme without stored preferences", () => {
    applyBootstrap();
    expect(document.documentElement.dataset.palette).toBe("e");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe("light");
  });

  it("migrates only the legacy dark preference to Midnight", () => {
    localStorage.setItem("md-pc-proto-theme", "dark");
    applyBootstrap();
    expect(document.documentElement.dataset.palette).toBe("b");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("lets the saved palette override a conflicting legacy color scheme", () => {
    localStorage.setItem("md-pc-proto-theme", "dark");
    localStorage.setItem("md-pc-proto-palette", "c");
    applyBootstrap();
    expect(document.documentElement.dataset.palette).toBe("c");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });
});

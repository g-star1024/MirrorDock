import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(process.cwd(), "aurora.html"), "utf8");
const bridge = readFileSync(resolve(process.cwd(), "src/aurora.ts"), "utf8");
const advanced = readFileSync(resolve(process.cwd(), "src/auroraAdvanced.ts"), "utf8");

describe("Aurora navigation boundary", () => {
  it("has no Aurora-to-legacy URL, fallback table, or location redirect", () => {
    const source = `${html}\n${bridge}`;
    expect(source).not.toMatch(/legacy\.html|open-legacy|openLegacy|legacyUrl|legacyActions/);
    expect(bridge).not.toMatch(/location\.(?:href|assign|replace)\s*=/);
    expect(html).not.toMatch(/location\.(?:href|assign|replace)\s*=\s*["'`].*legacy/);
  });

  it("wires wireless QR and companion actions to real commands", () => {
    expect(bridge).toContain('if (action === "begin-adb-qr")');
    expect(bridge).toContain('void beginAdbQrPairing()');
    expect(bridge).toContain('invoke<QrPairingOffer>("begin_qr_pairing")');
    expect(bridge).toContain('invoke("end_qr_pairing"');
    expect(bridge).toContain('if (action === "begin-companion-pair")');
    expect(bridge).toContain('invoke<CompanionOffer>("companion_begin_pairing")');
  });

  it("handles dynamic workspace actions instead of falling back to the prototype", () => {
    for (const action of [
      "feature-status",
      "guide",
      "connection-diagnostic",
      "mirror-device",
      "reveal-output",
      "retry-send",
      "retry-file",
      "launch-app",
      "export-app",
      "uninstall-app",
      "refresh-files",
      "choose-files",
      "install-apk",
      "phone-search",
      "stop-all",
    ]) {
      expect(bridge).toContain(`action === "${action}"`);
    }
    expect(html).toContain("proxy.dispatchEvent(new MouseEvent('click'");
  });

  it("keeps the direct appearance toggle outside the live command bridge", () => {
    expect(html).toContain('data-action="toggle-appearance"');
    expect(html).toContain("function toggleTheme()");
    expect(html).toContain("target===system?'system':target");
    expect(html).toContain("localStorage.removeItem('md-pc-proto-theme')");
    expect(bridge).toMatch(/const native = new Set\(\[[^\]]*"toggle-appearance"/);
  });

  it("limits transient toasts without blocking workspace controls", () => {
    expect(html).toContain('id="toast-region"');
    expect(html).toContain("pointer-events:none");
    expect(html).toContain("while(region.children.length>=3)region.firstElementChild?.remove()");
  });

  it("keeps the migrated advanced workflows mounted in Aurora", () => {
    for (const view of ["files", "gallery", "history", "present", "keymap", "schedule", "replay", "desktop"]) {
      expect(html).toContain(`data-advanced-mount="${view}"`);
    }
    for (const factory of [
      "createFilesFeature",
      "createPresentationFeature",
      "createAutomationFeature",
      "createKeymapFeature",
      "createDesktopFeature",
    ]) {
      expect(advanced).toContain(factory);
    }
    for (const file of [
      "auroraFiles.ts",
      "auroraPresentation.ts",
      "auroraAutomation.ts",
      "auroraKeymap.ts",
      "auroraDesktop.ts",
    ]) {
      const source = readFileSync(resolve(process.cwd(), "src", file), "utf8");
      expect(source).not.toMatch(/legacy\.html|open-legacy|openLegacy|legacyUrl|legacyActions/);
    }
  });
});

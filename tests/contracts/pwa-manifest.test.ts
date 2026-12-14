import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(
  readFileSync(new URL("../../public/manifest.webmanifest", import.meta.url), "utf8"),
) as {
  name?: string;
  short_name?: string;
  start_url?: string;
  display?: string;
  background_color?: string;
  theme_color?: string;
  icons?: { src: string; type?: string; purpose?: string }[];
};
const indexHtml = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const iconSvg = readFileSync(new URL("../../public/icons/icon.svg", import.meta.url), "utf8");

describe("PWA manifest (Fase 08, cap. 20.1 FASE 08 e cap. 12.11)", () => {
  it("declares the official identity, standalone display and navy theme", () => {
    expect(manifest.name).toBe("A.I.O.N.");
    expect(manifest.short_name).toBe("A.I.O.N.");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    // Official visual direction (cap. 9): deep navy background, blue accents.
    expect(manifest.background_color).toBe("#060d1f");
    expect(manifest.theme_color).toBe("#060d1f");
  });

  it("ships at least one icon and the icon uses the official palette", () => {
    expect(manifest.icons?.length).toBeGreaterThanOrEqual(1);
    expect(manifest.icons?.[0]?.src).toBe("/icons/icon.svg");
    expect(iconSvg).toContain("#060d1f");
    expect(iconSvg).toContain("#38bdf8");
  });

  it("index.html links the manifest and the theme color", () => {
    expect(indexHtml).toContain('rel="manifest"');
    expect(indexHtml).toContain('href="/manifest.webmanifest"');
    expect(indexHtml).toContain('name="theme-color"');
    expect(indexHtml).toContain("#060d1f");
  });
});

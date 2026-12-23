import { describe, expect, it } from "vitest";
import { APP_CSS, brandMark, contrast, FAVICON_SVG, PALETTES, TEXT_PAIRS, UI_PAIRS } from "../src/index.ts";

describe("M9b design tokens", () => {
  it("contrast() matches known WCAG values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
    expect(contrast("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
  });

  for (const theme of ["light", "dark"] as const) {
    it(`M9b-1: every text pair reaches 4.5:1 in ${theme}`, () => {
      const p = PALETTES[theme];
      const low = TEXT_PAIRS.map(([t, b]) => ({ pair: `${t} on ${b}`, ratio: contrast(p[t], p[b]) })).filter(
        (x) => x.ratio < 4.5,
      );
      expect(low).toEqual([]);
    });

    it(`M9b-1: every component border and the focus ring reach 3:1 in ${theme}`, () => {
      const p = PALETTES[theme];
      const low = UI_PAIRS.map(([t, b]) => ({ pair: `${t} on ${b}`, ratio: contrast(p[t], p[b]) })).filter(
        (x) => x.ratio < 3,
      );
      expect(low).toEqual([]);
    });
  }
});

describe("M17 the look", () => {
  it("M17-2: orange, the colour of what is yours to do now, is used by the primary button only", () => {
    // Rules that read the token; the :root blocks only define it.
    const rules = [...APP_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => /var\(--primary/.test(m[2] as string));
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) expect((r[1] as string).trim()).toMatch(/^\.btn\.primary/);
  });

  it("M17-3: the page and the favicon draw the same mark, hidden from screen readers in the page", () => {
    const page = brandMark().__html;
    const drawing = (svg: string) => svg.slice(svg.indexOf(">") + 1);
    expect(drawing(page)).toBe(drawing(FAVICON_SVG));
    expect(page).toContain('aria-hidden="true"');
  });
});

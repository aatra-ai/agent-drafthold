// The design tokens (M9b D2). One palette per theme; every pair the stylesheet puts text on is listed in
// TEXT_PAIRS and every component border in UI_PAIRS, and a unit test holds them to WCAG 2.2 contrast.

/** The colour tokens of one theme. Names are roles, not colours. */
export interface Palette {
  /** Page background. */
  readonly bg: string;
  /** Raised panels and cards. */
  readonly surface: string;
  /** Inset areas inside a panel (code, field values). */
  readonly sunken: string;
  /** Decorative dividers (not component boundaries). */
  readonly divider: string;
  /** Component boundaries: inputs, buttons, chips (≥ 3:1). */
  readonly border: string;
  readonly text: string;
  readonly muted: string;
  /** Ink: links and what is chosen (the current tab, a picked option). Never a call to act. */
  readonly accent: string;
  readonly accentHover: string;
  /** Text on an accent fill. */
  readonly onAccent: string;
  readonly accentSoft: string;
  /** Orange means one thing, what is yours to do now: a view's one filled button. Never a status or a word. */
  readonly primary: string;
  readonly primaryHover: string;
  readonly onPrimary: string;
  /** What an agent wrote. */
  readonly agent: string;
  readonly agentSoft: string;
  readonly success: string;
  readonly successSoft: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly danger: string;
  readonly dangerHover: string;
  readonly dangerSoft: string;
  readonly onDanger: string;
  readonly info: string;
  readonly infoSoft: string;
  readonly focus: string;
}

/** The light and dark palettes: paper and graphite, the values of Aatra's own products (M17 D1). */
export const PALETTES: Readonly<Record<"light" | "dark", Palette>> = {
  light: {
    bg: "#f4f1ea",
    surface: "#ffffff",
    sunken: "#efebe4",
    divider: "#e5e1d8",
    border: "#8c867b",
    text: "#1f1d1a",
    muted: "#625e57",
    accent: "#1f1d1a",
    accentHover: "#4a4640",
    onAccent: "#ffffff",
    accentSoft: "#efebe4",
    primary: "#ff7a1a",
    primaryHover: "#ff8c3a",
    onPrimary: "#14120f",
    agent: "#5b3fd9",
    agentSoft: "#f1eefe",
    success: "#1e5b32",
    successSoft: "#eef6f0",
    warning: "#7a4300",
    warningSoft: "#fdf1de",
    danger: "#9a1c14",
    dangerHover: "#7c150f",
    dangerSoft: "#fdedec",
    onDanger: "#ffffff",
    info: "#1d4ed8",
    infoSoft: "#e8effd",
    focus: "#b34a00",
  },
  dark: {
    bg: "#1c1b19",
    surface: "#22201d",
    sunken: "#2f2c28",
    divider: "#38342e",
    border: "#857f73",
    text: "#efe9dc",
    muted: "#c3bcae",
    accent: "#efe9dc",
    accentHover: "#c9c2b6",
    onAccent: "#1f1d1a",
    accentSoft: "#2f2c28",
    primary: "#ff7a1a",
    primaryHover: "#ff8c3a",
    onPrimary: "#14120f",
    agent: "#b3a3ff",
    agentSoft: "#251c3d",
    success: "#6fd08f",
    successSoft: "#14291b",
    warning: "#f5bd4f",
    warningSoft: "#2e2410",
    danger: "#ff8a7a",
    dangerHover: "#ffa598",
    dangerSoft: "#3a1714",
    onDanger: "#1f0e10",
    info: "#8ab4ff",
    infoSoft: "#14233d",
    focus: "#ff9a4d",
  },
};

type Key = keyof Palette;

/** Text colour on background colour pairs the stylesheet uses; each must reach 4.5:1. */
export const TEXT_PAIRS: ReadonlyArray<readonly [Key, Key]> = [
  ...(["text", "muted", "accent"] as const).flatMap((t) =>
    (["bg", "surface", "sunken"] as const).map((b) => [t, b] as const),
  ),
  ["accentHover", "surface"],
  ["onAccent", "accent"],
  ["onAccent", "accentHover"],
  ["onPrimary", "primary"],
  ["onPrimary", "primaryHover"],
  ["agent", "agentSoft"],
  ["text", "agentSoft"],
  ["muted", "agentSoft"],
  ["onDanger", "danger"],
  ["onDanger", "dangerHover"],
  ["accent", "accentSoft"],
  ["text", "accentSoft"],
  ["muted", "accentSoft"],
  ["accentHover", "bg"],
  ...(["success", "warning", "danger", "info"] as const).flatMap((t) =>
    (["bg", "surface", `${t}Soft` as Key] as const).map((b) => [t, b] as const),
  ),
  ["text", "successSoft"],
  ["text", "warningSoft"],
  ["text", "dangerSoft"],
  ["text", "infoSoft"],
];

/** Component boundaries and the focus ring against what they sit on; each must reach 3:1 (WCAG 1.4.11). */
export const UI_PAIRS: ReadonlyArray<readonly [Key, Key]> = [
  ["border", "bg"],
  ["border", "surface"],
  ["border", "sunken"],
  ["focus", "bg"],
  ["focus", "surface"],
  ["accent", "surface"],
  ["danger", "surface"],
];

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = Number.parseInt(m[1] as string, 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG 2.2 contrast ratio of two #rrggbb colours (1 to 21). */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** The custom properties of one palette, for the stylesheet. */
export function cssVars(p: Palette): string {
  return Object.entries(p)
    .map(([k, v]) => `--${kebab(k)}:${v}`)
    .join(";");
}

// Builds drafthold.com into site/dist. Plain Node, no dependencies beyond this repository.
//   node site/build.ts            build
//   node site/build.ts --serve    build, then serve it on http://localhost:4173
// Every address and flag is in site/site.json. The guides are in docs/, and the site links to them on GitHub.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { cssVars, PALETTES } from "../packages/shared-ui/src/design/tokens.ts";
import { brandMark, FAVICON_SVG } from "../packages/ui/src/brand.ts";

const SITE = import.meta.dirname;
const DIST = join(SITE, "dist");
const read = (path: string) => readFileSync(join(SITE, path), "utf8");

// The Aatra logo, from the brand files: the letters take the text colour, the wing never changes.
const AATRA_LETTERS =
  "M0 58 22.93 0H30.26L53.16 58H42.67L26.66 14.08L10.53 58ZM14.31 45.88 17.29 37.28H35.9L39.04 45.88ZM68.07 58 91 0H98.33L121.23 58H110.74L94.73 14.08L78.6 58ZM82.38 45.88 85.36 37.28H103.97L107.11 45.88ZM147.55 58V8.6H129.08V0H175.68V8.6H157.29V58ZM196.13 58V0H214.67Q221.6 0 225.91 2.02Q230.22 4.04 232.27 7.79Q234.31 11.53 234.31 16.64Q234.31 24.38 229.89 28.68Q225.46 32.99 217.22 33.6Q215.54 33.65 213.63 33.65Q211.71 33.65 210.21 33.65H205.75V58ZM227.96 58 213.23 32.54 223.08 31.35 239.06 58ZM205.75 25.1H213.69Q216.82 25.1 219.28 24.35Q221.75 23.6 223.22 21.79Q224.69 19.97 224.69 16.76Q224.69 13.5 223.22 11.74Q221.75 9.99 219.26 9.3Q216.77 8.6 213.69 8.6H205.75ZM256.13 58 279.07 0H286.39L309.29 58H298.8L282.79 14.08L266.67 58ZM270.44 45.88 273.42 37.28H292.03L295.18 45.88Z";
const AATRA_WING = "M0.5 99.6C89.9 84.4 252.6 77 335 67.6C261.3 87.4 130.8 109.6 0.5 99.6Z";
const AATRA_SYMBOL = `<svg class="defs" aria-hidden="true" width="0" height="0"><defs><linearGradient id="aatra-g" gradientUnits="userSpaceOnUse" x1="0.5" y1="0" x2="335" y2="0"><stop offset="0" stop-color="#CA171D"/><stop offset="1" stop-color="#F2B03D"/></linearGradient><path id="wing" d="${AATRA_WING}" fill="url(#aatra-g)"/><symbol id="aatra" viewBox="0 -1 336 105"><path fill="currentColor" d="${AATRA_LETTERS}"/><path d="${AATRA_WING}" fill="url(#aatra-g)"/></symbol></defs></svg>`;
const AATRA_LOGO = '<svg class="aatra" role="img" aria-label="Aatra" viewBox="0 -1 336 105"><use href="#aatra"/></svg>';

interface SiteConfig {
  readonly siteUrl: string;
  readonly demoUrl: string;
  readonly githubUrl: string;
  readonly aatraUrl: string;
  /** While false, nothing links to the demo. */
  readonly demoIsLive: boolean;
}

/** Every generated text file of the site, by its path. `over` replaces settings of site.json (tests). */
export function render(over: Partial<SiteConfig> = {}): Record<string, string> {
  const site = { ...(JSON.parse(read("site.json")) as SiteConfig), ...over };
  const values: Record<string, string> = {
    siteUrl: site.siteUrl,
    demoUrl: site.demoUrl,
    githubUrl: site.githubUrl,
    aatraUrl: site.aatraUrl,
    mark: brandMark().__html,
    aatraSymbol: AATRA_SYMBOL,
    aatraLogo: AATRA_LOGO,
    lightBg: PALETTES.light.bg,
    darkBg: PALETTES.dark.bg,
    lightVars: cssVars(PALETTES.light),
    darkVars: cssVars(PALETTES.dark),
  };
  // {{#flag}}...{{/flag}} is kept when the flag is on, {{^flag}}...{{/flag}} when it is off.
  const flags: Record<string, boolean> = { demo: site.demoIsLive };
  const choose = (text: string): string =>
    text.replace(/\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (whole, sign: string, name: string, body: string) => {
      const on = flags[name];
      if (on === undefined) throw new Error(`Unknown flag ${whole.slice(0, 40)}`);
      return on === (sign === "#") ? body : "";
    });
  const fill = (text: string) =>
    choose(text).replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
      const v = values[key];
      if (v === undefined) throw new Error(`Unknown placeholder ${whole}`);
      return v;
    });
  return {
    "index.html": fill(read("src/index.html")),
    "404.html": fill(read("src/404.html")),
    "style.css": fill(read("src/style.css")),
    "hero.js": read("src/hero.js"),
    "favicon.svg": FAVICON_SVG,
    "robots.txt": "User-agent: *\nAllow: /\n",
  };
}

function build() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  for (const [path, text] of Object.entries(render())) writeFileSync(join(DIST, path), text);
  for (const dir of ["img", "fonts"]) cpSync(join(SITE, "src", dir), join(DIST, dir), { recursive: true });
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

if (import.meta.main) {
  build();
  console.log(`Built ${DIST}`);
  if (process.argv.includes("--serve")) {
    createServer((req, res) => {
      const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname));
      const file = join(DIST, path === "/" ? "index.html" : path);
      const found = extname(file) !== "" && existsSync(file);
      res.writeHead(found ? 200 : 404, { "content-type": TYPES[found ? extname(file) : ".html"] ?? "text/plain" });
      res.end(readFileSync(found ? file : join(DIST, "404.html")));
    }).listen(4173, "127.0.0.1", () => console.log("Preview: http://localhost:4173"));
  }
}

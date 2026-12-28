// Draws the pictures on the site from the product's own page templates (packages/ui) with sample data, so they
// show the interface that ships. Run it again when the approval pages change:
//   CHROMIUM=/path/to/chrome-headless-shell node site/shots.ts
// Needs `cwebp` on the PATH. The results are committed in site/src/img.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cssVars, PALETTES } from "../packages/shared-ui/src/design/tokens.ts";
import { APP_CSS, APP_JS, brandMark, type DraftView, draftPage, schemaFields } from "../packages/ui/src/index.ts";

const CHROMIUM = process.env.CHROMIUM;
if (!CHROMIUM) throw new Error("Set CHROMIUM to a chrome-headless-shell or Chrome binary");
const OUT = join(import.meta.dirname, "src/img");
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const ID = "d_7Hq2Lx9mBv4TzR8cKf3WnY";

const args = {
  to: "sam@example.com",
  subject: "Your refund for order 1042",
  body: "Hi Sam,\n\nSorry the lamp arrived damaged. We have refunded the full amount. It should reach your account within five working days.\n\nBest regards,\nThe support team",
};
const schema = {
  type: "object",
  properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
  required: ["to", "subject", "body"],
};

function view(theme: "light" | "dark"): DraftView {
  return {
    chrome: { approverId: "you", tenantId: "demo", csrf: "", theme, counts: { decide: 2, reconcile: 0 } },
    now,
    draft: {
      draftId: ID,
      status: "pending",
      tool: "mail__send_email",
      agentId: "claude",
      userId: null,
      runId: "r_4mZs8Qw1TnVb6XkR2dYpLc",
      ruleId: "default",
      sideEffectClass: "external-communication",
      revision: 1,
      createdAt: ago(12),
      decideBy: ago(12 - 24 * 60),
    },
    upstreamId: "mail",
    annotations: { openWorldHint: true },
    riskSource: "gate",
    toolDescription: "Send an email from the support address.",
    toolChanged: false,
    revisions: [
      {
        revision: 1,
        authorType: "agent",
        authorId: "claude",
        argsHash: "3f9c1a7be2".repeat(6),
        createdAt: ago(12),
        args,
      },
    ],
    comments: [],
    timeline: [
      {
        seq: 1,
        at: ago(12),
        event: "draft.created",
        actorType: "agent",
        actorId: "claude",
        draftId: ID,
        payload: { decision: { rule_id: "default" } },
      },
    ],
    fields: schemaFields(schema, args),
    decidable: true,
    editable: true,
    decisionId: "sample",
  };
}

const dir = mkdtempSync(join(tmpdir(), "drafthold-shots-"));

function shoot(html: string, png: string, width: number, height: number, scale: number) {
  const page = join(dir, "page.html");
  writeFileSync(page, html);
  execFileSync(
    CHROMIUM as string,
    [
      "--headless",
      "--hide-scrollbars",
      `--force-device-scale-factor=${scale}`,
      `--window-size=${width},${height}`,
      `--screenshot=${png}`,
      `file://${page}`,
    ],
    { stdio: "ignore" },
  );
}

function shot(name: string, html: string, width: number, height: number) {
  const png = join(dir, `${name}.png`);
  shoot(html, png, width, height, 2);
  execFileSync("cwebp", ["-quiet", "-q", "88", "-m", "6", png, "-o", join(OUT, `${name}.webp`)]);
}

/** The page as the gate serves it, with its stylesheet and script inlined because there is no server here. */
function inlined(v: DraftView): string {
  return draftPage(v)
    .__html.replace(/<link rel="icon"[^>]*>/, "")
    .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${APP_CSS}</style>`)
    .replace(/<script type="module" src="[^"]*"><\/script>/, () => `<script type="module">${APP_JS}</script>`);
}

try {
  for (const theme of ["light", "dark"] as const) {
    shot(`draft-${theme}`, inlined(view(theme)), 1200, 760);
    shot(`draft-phone-${theme}`, inlined(view(theme)), 420, 1190);
  }
  // The card other sites show for a link to this one. PNG, because not every site reads WebP.
  const card = `<!doctype html><meta charset="utf-8"><style>:root{${cssVars(PALETTES.light)}}
body{margin:0;width:1200px;height:630px;box-sizing:border-box;padding:72px 80px;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,sans-serif;display:flex;flex-direction:column;justify-content:space-between}
.b{display:flex;align-items:center;gap:20px;font-size:40px;font-weight:700}.b svg{width:64px;height:64px}
h1{font-size:82px;line-height:1.05;letter-spacing:-.035em;margin:0;font-weight:680}p{font-size:30px;margin:0;color:var(--muted)}</style>
<div class="b">${brandMark().__html}Drafthold</div><h1>Let the agent work.<br>Approve what it changes.</h1><p>Open source. Proudly built by Aatra for the community.</p>`;
  shoot(card, join(OUT, "card.png"), 1200, 630, 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// M9: the approval UI routes (docs/modules/M09-ui.md), rebuilt in M9b (docs/modules/M9b-ui-rebuild.md).
// Approver sessions (signed cookie), CSRF on every POST, strict security headers, and pages rendered by
// @drafthold/ui. Decisions go through M8's `decide`; reconcile actions through M11's `humanReconcile`.

import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { type DraftId, type GateConfig, GateError, hashJson, isDraftId, type Keyring } from "@drafthold/core";
import type { CompiledPolicy } from "@drafthold/policy";
import {
  APP_CSS,
  APP_JS,
  type AttemptView,
  auditPage,
  type Chrome,
  changedToolsPage,
  connectionsPage,
  connectLeavePage,
  connectReturnPage,
  type DraftSummary,
  draftPage,
  type EventView,
  errorPage,
  FAVICON_SVG,
  type Html,
  INBOX_TABS,
  type InboxRow,
  inboxPage,
  loginPage,
  parseFields,
  type ReconcileItem,
  reconcilePage,
  schemaFields,
  summaryOf,
  type Theme,
} from "@drafthold/ui";
import type { Tracer } from "@opentelemetry/api";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Pool, PoolClient } from "pg";
import type { Approver, ApproverAuthenticator } from "../api/auth.ts";
import { createApproverAuthenticator } from "../api/auth.ts";
import { approvalRefusal, connectionShown, decide, tracedDecision } from "../api/decide.ts";
import { draftDetail, draftSummary } from "../api/views.ts";
import { AUDIT_EVENTS, verifyChain } from "../audit/chain.ts";
import { confirmTool, heldTools } from "../catalog/store.ts";
import type { Connections } from "../connections/index.ts";
import { getDraft, getRevisionArgs } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { latestResult } from "../executor/steps.ts";
import { humanReconcile } from "../reconcile/steps.ts";
import { DRAFT_STATUSES } from "../state/machine.ts";
import type { GateMetrics } from "../telemetry/metrics.ts";

/** What the UI routes need. */
export interface UiDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly policy: CompiledPolicy;
  /** M14: decision spans and metrics (defaults: the global tracer, no metrics). */
  readonly tracer?: Tracer;
  readonly metrics?: GateMetrics;
  readonly approvers?: ApproverAuthenticator;
  /** Overrides the clock for session expiry and relative times (tests). */
  readonly now?: () => number;
  /** Called after an approval commits (M10: enqueues the draft). */
  readonly onApproved?: (tenantId: string, draftId: DraftId) => void;
  /** M20: the upstreams' OAuth sign-ins. */
  readonly connections: Connections;
  /** Called after an approver connected an upstream. */
  readonly onConnected?: (tenantId: string, upstreamId: string) => void;
  /** Called after a human retry commits (M11). */
  readonly onRetry?: (tenantId: string, draftId: DraftId, n: number) => void;
}

const COOKIE = "dh_session";
const THEME_COOKIE = "dh_theme";
const SESSION_SECONDS = 8 * 3600;
const PAGE_SIZE = 50;
const SECURITY_HEADERS: Record<string, string> = {
  // M9b D1: one same-origin script (no inline script, no eval); fetch only to this origin (the state endpoint).
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on our own form posts (D4 check).
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
};

/** Fixed status messages after a decision (D9); nothing from the request is echoed. */
const MESSAGES: Record<string, { kind: "ok" | "err"; text: string }> = {
  approve: { kind: "ok", text: "Approved. It will be sent to the tool now." },
  reject: { kind: "ok", text: "Rejected. It will not run." },
  request_changes: { kind: "ok", text: "Changes requested. The agent can send a new revision." },
  replay: { kind: "ok", text: "That decision was already recorded." },
  stale_revision: {
    kind: "err",
    text: "The agent sent a newer revision while you were reviewing. Review it, then decide.",
  },
  connection_changed: {
    kind: "err",
    text: "The tool's server was connected again or disconnected since. Review the draft again, then decide.",
  },
  not_decidable: { kind: "err", text: "This draft can no longer take that decision." },
  invalid_arguments: {
    kind: "err",
    text: "The edited arguments do not match the tool's schema. Check the fields and try again.",
  },
  invalid_field: { kind: "err", text: "A field could not be read. Check numbers, yes or no values, and JSON." },
  not_allowed: { kind: "err", text: "The gate's policy does not allow these arguments." },
  separation_of_duties: {
    kind: "err",
    text: "You cannot approve this draft: another person must (separation of duties).",
  },
  unsupported_approval: { kind: "err", text: "This draft needs an approval this gate cannot apply yet." },
  tool_changed: { kind: "err", text: "The tool changed since this draft was made." },
  tool_unavailable: { kind: "err", text: "The draft's tool is not available now." },
  expired: { kind: "err", text: "The decision window has closed." },
  edit_not_allowed: { kind: "err", text: "Arguments can be edited only while the draft needs a decision." },
  decision_id_conflict: { kind: "err", text: "That form was already used for a different decision. Reload the page." },
  invalid_request: {
    kind: "err",
    text: "The form was incomplete or a field was not valid. A reconcile action needs a reason, and an evidence link must be a full http(s) URL.",
  },
  reconciled_mark_succeeded: { kind: "ok", text: "Recorded: it ran." },
  reconciled_mark_failed: { kind: "ok", text: "Recorded: it did not run." },
  reconciled_retry: { kind: "ok", text: "Sent again with the same idempotency key." },
  reconciled_abandon: { kind: "ok", text: "Abandoned. It is no longer tracked." },
  not_reconcilable: { kind: "err", text: "The draft is no longer waiting for reconciliation." },
};
const EDIT_ERRORS = new Set(["invalid_arguments", "invalid_field", "not_allowed"]);
const DECIDABLE = ["pending", "approval_lapsed", "blocked_tool_changed"];
const TOOL_EXPR = "(upstream_id || '__' || tool)";
const SEARCH = `($Q::text IS NULL OR id ILIKE $Q OR ${TOOL_EXPR} ILIKE $Q OR agent_id ILIKE $Q
  OR coalesce(user_id, '') ILIKE $Q OR coalesce(run_id, '') ILIKE $Q)`;

const b64 = (b: Buffer) => b.toString("base64url");

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * A same-site `/ui` path to return to after sign-in or a theme change (M9b D11, invariant 6). Anything that is
 * not plainly a path under `/ui` on this origin (another host, `//host`, a backslash, a scheme) gives `/ui`.
 */
export function safeNext(p: unknown): string {
  if (typeof p !== "string" || !p.startsWith("/ui") || p.includes("\\") || p.startsWith("//")) return "/ui";
  try {
    const u = new URL(p, "http://gate.invalid");
    if (u.origin !== "http://gate.invalid" || !(u.pathname === "/ui" || u.pathname.startsWith("/ui/"))) return "/ui";
    return `${u.pathname}${u.search}`;
  } catch {
    return "/ui";
  }
}

/** Mounts `/ui` on the gate app (M9, M9b). */
export function mountUi(app: Hono, deps: UiDeps): void {
  const { config } = deps;
  const auth = deps.approvers ?? createApproverAuthenticator(config);
  const now = deps.now ?? (() => Date.now());
  const key = Buffer.from(
    hkdfSync("sha256", deps.keyring.primary.key, new Uint8Array(0), "agent-drafthold/ui-session", 32),
  );
  const sign = (s: string) => b64(createHmac("sha256", key).update(s).digest());
  const publicOrigin = new URL(config.server.public_url).origin;
  const secure = publicOrigin.startsWith("https:");

  const makeSession = (a: Approver) => {
    const body = b64(
      Buffer.from(JSON.stringify({ t: a.tenantId, a: a.approverId, exp: Math.floor(now() / 1000) + SESSION_SECONDS })),
    );
    return `${body}.${sign(`session:${body}`)}`;
  };
  /** The session's approver, if the cookie is signed, unexpired and the approver is still configured (D3). */
  const readSession = (c: Context): { approver: Approver; csrf: string } | null => {
    const v = getCookie(c, COOKIE);
    if (!v) return null;
    const [body, mac] = v.split(".");
    if (!body || !mac || !eq(mac, sign(`session:${body}`))) return null;
    let p: { t?: unknown; a?: unknown; exp?: unknown };
    try {
      p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (typeof p.exp !== "number" || p.exp * 1000 <= now()) return null;
    const cfg = config.approvers.find((x) => x.tenant === p.t && x.id === p.a);
    if (!cfg) return null;
    return {
      approver: { tenantId: cfg.tenant, approverId: cfg.id, userId: cfg.user_id ?? null },
      csrf: sign(`csrf:${v}`),
    };
  };
  const themeOf = (c: Context): Theme => {
    const t = getCookie(c, THEME_COOKIE);
    return t === "light" || t === "dark" ? t : "system";
  };
  const page = (c: Context, h: Html, status = 200) => c.html(h.__html, status as 200);
  const originOk = (c: Context) => {
    const o = c.req.header("origin");
    return o === undefined || o === publicOrigin;
  };
  const forbidden = (c: Context, text: string) =>
    page(c, errorPage({ chrome: null, theme: themeOf(c), title: "Forbidden", text }), 403);

  app.use("/ui/*", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
  });
  app.use("/ui", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
  });

  app.get("/ui/static/app.css", (c) => c.body(APP_CSS, 200, { "Content-Type": "text/css; charset=utf-8" }));
  app.get("/ui/static/app.js", (c) => c.body(APP_JS, 200, { "Content-Type": "text/javascript; charset=utf-8" }));
  app.get("/ui/static/favicon.svg", (c) => c.body(FAVICON_SVG, 200, { "Content-Type": "image/svg+xml" }));

  app.get("/ui/login", (c) => {
    const next = c.req.query("next");
    return page(
      c,
      loginPage({
        theme: themeOf(c),
        ...(next ? { next: safeNext(next) } : {}),
        ...(c.req.query("out") === "1" ? { notice: "You are signed out." } : {}),
      }),
    );
  });
  app.post("/ui/login", async (c) => {
    if (!originOk(c)) return forbidden(c, "Cross-site request refused.");
    const form = await c.req.parseBody();
    const token = typeof form.token === "string" ? form.token.trim() : "";
    const next = safeNext(form.next);
    let a: Approver;
    try {
      a = auth.authenticate(new Headers({ authorization: `Bearer ${token}` }));
    } catch {
      return page(
        c,
        loginPage({
          theme: themeOf(c),
          error: "That is not a valid approver token.",
          ...(next !== "/ui" ? { next } : {}),
        }),
        401,
      );
    }
    setCookie(c, COOKIE, makeSession(a), {
      httpOnly: true,
      sameSite: "Strict",
      secure,
      path: "/ui",
      maxAge: SESSION_SECONDS,
    });
    return c.redirect(next, 303);
  });

  // Everything below needs a session; POSTs also need the CSRF token and a same-origin Origin (D4).
  const guard = async (c: Context, next: () => Promise<void>) => {
    const s = readSession(c);
    if (!s) {
      // The live-status endpoint answers JSON, so the script can tell the session ended (review M9b).
      if (c.req.method === "GET" && /^\/ui\/d\/[^/]+\/state$/.test(c.req.path)) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      const here = new URL(c.req.url);
      const back = c.req.method === "GET" ? safeNext(`${here.pathname}${here.search}`) : "/ui";
      return c.redirect(back === "/ui" ? "/ui/login" : `/ui/login?next=${encodeURIComponent(back)}`, 303);
    }
    if (c.req.method === "POST") {
      const form = await c.req.parseBody();
      const csrf = typeof form.csrf === "string" ? form.csrf : "";
      if (!originOk(c) || !eq(csrf, s.csrf)) {
        return forbidden(c, "The form is out of date or came from another site. Reload the page and try again.");
      }
      c.set("form" as never, form as never);
    }
    c.set("session" as never, s as never);
    await next();
  };
  const session = (c: Context) => c.get("session" as never) as { approver: Approver; csrf: string };

  /** The shell's data: who, theme, path for the theme switch, and the nav counts (tenant only). */
  const chromeOf = async (c: Context, tx: PoolClient): Promise<Chrome> => {
    const s = session(c);
    const r = await tx.query<{ decide: string; reconcile: string }>(
      `SELECT count(*) FILTER (WHERE status = ANY($2::text[])) AS decide, count(*) FILTER (WHERE status = 'unknown') AS reconcile
         FROM drafts WHERE tenant_id = $1`,
      [s.approver.tenantId, DECIDABLE],
    );
    const here = new URL(c.req.url);
    const signsIn = config.upstreams.some((u) => u.tenant === s.approver.tenantId && u.auth.mode === "oauth");
    const held = await tx.query<{ n: string }>(
      "SELECT count(*) AS n FROM tools WHERE tenant_id = $1 AND status = 'quarantined' AND listed AND upstream_id = ANY($2::text[])",
      [s.approver.tenantId, config.upstreams.filter((u) => u.tenant === s.approver.tenantId).map((u) => u.id)],
    );
    const lost = signsIn
      ? await tx.query<{ n: string }>(
          "SELECT count(*) AS n FROM upstream_connections WHERE tenant_id = $1 AND status = 'reconnect_required' AND upstream_id = ANY($2::text[])",
          [
            s.approver.tenantId,
            config.upstreams.flatMap((u) =>
              u.tenant === s.approver.tenantId && u.auth.mode === "oauth" ? [u.id] : [],
            ),
          ],
        )
      : null;
    return {
      connections: signsIn,
      approverId: s.approver.approverId,
      tenantId: s.approver.tenantId,
      csrf: s.csrf,
      theme: themeOf(c),
      // The theme switch returns here, without the one-time decision message (review M9b).
      path: safeNext(`${here.pathname}${withoutMessage(here.searchParams)}`),
      counts: {
        decide: Number(r.rows[0]?.decide ?? 0),
        reconcile: Number(r.rows[0]?.reconcile ?? 0),
        reconnect: Number(lost?.rows[0]?.n ?? 0),
        held: Number(held.rows[0]?.n ?? 0),
      },
    };
  };
  const notFound = async (c: Context) => {
    const a = session(c).approver;
    const chrome = await withTenantTx(deps.db, a.tenantId, (tx) => chromeOf(c, tx));
    return page(
      c,
      errorPage({
        chrome,
        title: "Draft not found",
        text: "There is no draft with that id in your tenant. It may belong to another tenant, or the link may be mistyped.",
      }),
      404,
    );
  };

  app.post("/ui/logout", guard, (c) => {
    deleteCookie(c, COOKIE, { path: "/ui" });
    return c.redirect("/ui/login?out=1", 303);
  });

  app.post("/ui/theme", guard, (c) => {
    const form = c.get("form" as never) as Record<string, string | File>;
    const t = form.theme;
    if (t === "light" || t === "dark") {
      setCookie(c, THEME_COOKIE, t, { httpOnly: true, sameSite: "Lax", secure, path: "/ui", maxAge: 365 * 86_400 });
    } else {
      deleteCookie(c, THEME_COOKIE, { path: "/ui" });
    }
    return c.redirect(safeNext(form.back), 303);
  });

  app.get("/ui", guard, async (c) => {
    const a = session(c).approver;
    const q = (k: string) => {
      const v = c.req.query(k)?.trim();
      return v ? v.slice(0, 200) : undefined;
    };
    const raw = q("status") ?? "decide";
    const tabDef = INBOX_TABS.find((t) => t.key === raw);
    // A tab key, or (for links and older bookmarks) one draft status; anything else is the decision tab.
    const isStatus = !tabDef && (DRAFT_STATUSES as readonly string[]).includes(raw);
    const tab = tabDef || isStatus ? raw : "decide";
    const statuses = tabDef ? tabDef.statuses : isStatus ? [raw] : (INBOX_TABS[0]?.statuses ?? null);
    const filters = {
      ...(q("agent") ? { agent: q("agent") as string } : {}),
      ...(q("tool") ? { tool: q("tool") as string } : {}),
      ...(q("q") ? { q: q("q") as string } : {}),
    };
    const byDue = tab === "decide";
    const after = q("after");
    const cursor = decodeCursor(after);
    const like = filters.q ? `%${filters.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const data = await withTenantTx(deps.db, a.tenantId, async (tx) => {
      const params: unknown[] = [a.tenantId, statuses, filters.agent ?? null, filters.tool ?? null, like];
      const where = [
        "tenant_id = $1",
        "($2::text[] IS NULL OR status = ANY($2::text[]))",
        "($3::text IS NULL OR agent_id = $3)",
        `($4::text IS NULL OR ${TOOL_EXPR} = $4)`,
        SEARCH.replaceAll("$Q", "$5"),
      ];
      // Keyset paging (M9b D6): by due date for decisions (soonest first), else newest first.
      const key = byDue ? "coalesce(decide_by, 'infinity'::timestamptz)" : "created_at";
      // The cursor key is read as text at full (microsecond) precision: a JS Date keeps milliseconds only,
      // and a truncated key would skip rows on the next page (review M9b).
      const keyText = `CASE WHEN isfinite(${key}) THEN to_char(${key} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE 'infinity' END`;
      if (cursor) {
        params.push(cursor.k, cursor.id);
        where.push(`(${key}, id) ${byDue ? ">" : "<"} ($6::timestamptz, $7::text)`);
      }
      const r = await tx.query<{ id: string; k: string }>(
        `SELECT id, ${keyText} AS k FROM drafts WHERE ${where.join(" AND ")}
          ORDER BY ${key} ${byDue ? "ASC" : "DESC"}, id ${byDue ? "ASC" : "DESC"} LIMIT ${PAGE_SIZE + 1}`,
        params,
      );
      const rows: InboxRow[] = [];
      for (const { id } of r.rows.slice(0, PAGE_SIZE)) {
        const d = isDraftId(id) ? await getDraft(tx, a.tenantId, id) : null;
        if (!d) continue;
        // A row whose args cannot be read (a retired key, a damaged envelope) shows no summary rather than
        // failing the whole inbox (review M9b); its own page reports the problem.
        let summary: string | null = null;
        try {
          summary = summaryOf(await getRevisionArgs(tx, deps.keyring, a.tenantId, d.id, d.currentRevision));
        } catch {
          summary = null;
        }
        rows.push({ ...toSummary(draftSummary(d)), summary });
      }
      const last = r.rows.length > PAGE_SIZE ? r.rows[PAGE_SIZE - 1] : undefined;
      const counts = await tx.query<{ status: string; n: string }>(
        `SELECT status, count(*) AS n FROM drafts WHERE tenant_id = $1 AND ($2::text IS NULL OR agent_id = $2)
            AND ($3::text IS NULL OR ${TOOL_EXPR} = $3) AND ${SEARCH.replaceAll("$Q", "$4")} GROUP BY status`,
        [a.tenantId, filters.agent ?? null, filters.tool ?? null, like],
      );
      const byStatus = new Map(counts.rows.map((x) => [x.status, Number(x.n)]));
      const tabCounts: Record<string, number> = {};
      for (const t of INBOX_TABS)
        tabCounts[t.key] = t.statuses
          ? t.statuses.reduce((s, x) => s + (byStatus.get(x) ?? 0), 0)
          : [...byStatus.values()].reduce((s, x) => s + x, 0);
      // Filter options from configuration and the tool catalog, not a scan of every draft (review M9b).
      const tools = await tx.query<{ t: string }>(
        "SELECT upstream_id || '__' || name AS t FROM tools WHERE tenant_id = $1 ORDER BY 1 LIMIT 500",
        [a.tenantId],
      );
      return {
        rows,
        tabCounts,
        next: last ? encodeCursor(last.k, last.id) : null,
        options: {
          agents: config.agents
            .filter((x) => x.tenant === a.tenantId)
            .map((x) => x.id)
            .sort(),
          tools: tools.rows.map((x) => x.t),
        },
        chrome: await chromeOf(c, tx),
      };
    });
    return page(
      c,
      inboxPage({
        chrome: data.chrome,
        now: new Date(now()),
        tab,
        counts: data.tabCounts,
        drafts: data.rows,
        filters,
        options: data.options,
        nextCursor: data.next,
        cursor: cursor ? (after ?? null) : null,
      }),
    );
  });

  app.get("/ui/d/:id", guard, async (c) => {
    const a = session(c).approver;
    const id = c.req.param("id");
    if (!isDraftId(id)) return notFound(c);
    const data = await withTenantTx(deps.db, a.tenantId, async (tx) => {
      const d = await draftDetail(tx, deps, a.tenantId, id as DraftId);
      if (!d) return null;
      const t = await tx.query<AuditRow>(
        "SELECT chain_seq, at, event, actor_type, actor_id, draft_id, payload FROM audit_events WHERE tenant_id = $1 AND draft_id = $2 ORDER BY chain_seq",
        [a.tenantId, id],
      );
      const why = await tx.query<{ revision_no: number; rationale: string | null }>(
        "SELECT revision_no, rationale FROM draft_revisions WHERE tenant_id = $1 AND draft_id = $2",
        [a.tenantId, id],
      );
      const att = await tx.query<{
        n: number;
        status: string;
        started_at: Date;
        finished_at: Date | null;
        executed_as: string | null;
      }>(
        "SELECT n, status, started_at, finished_at, executed_as FROM attempts WHERE tenant_id = $1 AND draft_id = $2 ORDER BY n",
        [a.tenantId, id],
      );
      const ran = att.rows.length ? await latestResult(tx, deps.keyring, a.tenantId, id as DraftId) : null;
      const nextDraft = await tx.query<{ id: string }>(
        `SELECT id FROM drafts WHERE tenant_id = $1 AND status = ANY($2::text[]) AND id <> $3
          ORDER BY coalesce(decide_by, 'infinity'::timestamptz), id LIMIT 1`,
        [a.tenantId, DECIDABLE, id],
      );
      return {
        d,
        connection: await connectionShown(tx, a.tenantId, String(d.tool).split("__")[0] ?? ""),
        timeline: t.rows.map(toEvent),
        rationale: new Map(why.rows.map((x) => [x.revision_no, x.rationale])),
        attempts: att.rows.map(
          (x): AttemptView => ({
            n: x.n,
            status: x.status,
            startedAt: x.started_at.toISOString(),
            finishedAt: x.finished_at?.toISOString() ?? null,
            executedAs: x.executed_as,
          }),
        ),
        ran,
        nextDraft: nextDraft.rows[0]?.id ?? null,
        chrome: await chromeOf(c, tx),
      };
    });
    if (!data) return notFound(c);
    const d = data.d as Record<string, unknown> & {
      revisions: Array<Record<string, unknown>>;
      comments: Array<Record<string, unknown>>;
      tool_definition: { inputSchema?: unknown; annotations?: Record<string, unknown>; description?: string } | null;
    };
    const current = (d.revisions.at(-1)?.args ?? {}) as Record<string, unknown>;
    const m = c.req.query("m");
    const message = m && Object.hasOwn(MESSAGES, m) ? MESSAGES[m] : undefined;
    return page(
      c,
      draftPage({
        chrome: data.chrome,
        now: new Date(now()),
        draft: toSummary(d),
        upstreamId: String(d.tool).split("__")[0] ?? "",
        annotations: d.tool_definition?.annotations ?? {},
        riskSource: riskSource(deps.config, a.tenantId, String(d.tool), String(d.side_effect_class)),
        toolDescription: typeof d.tool_definition?.description === "string" ? d.tool_definition.description : null,
        toolChanged: d.tool_changed === true,
        revisions: d.revisions.map((r) => ({
          revision: Number(r.revision),
          authorType: String(r.author_type),
          authorId: String(r.author_id),
          argsHash: String(r.args_hash),
          createdAt: String(r.created_at),
          args: r.args,
          rationale: data.rationale.get(Number(r.revision)) ?? null,
        })),
        comments: d.comments.map((x) => ({
          revision: Number(x.revision),
          authorType: String(x.author_type),
          authorId: String(x.author_id),
          body: String(x.body),
          createdAt: String(x.created_at),
        })),
        timeline: data.timeline,
        fields: schemaFields(d.tool_definition?.inputSchema ?? {}, current),
        decidable: DECIDABLE.includes(String(d.status)),
        editable: d.status === "pending",
        reconcilable: d.status === "unknown",
        // A fresh id per rendered page: submitting one page twice is one decision (D9).
        decisionId: `ui-${b64(randomBytes(12))}`,
        connection: data.connection,
        ...(message ? { message } : {}),
        openEdit: m !== undefined && EDIT_ERRORS.has(m),
        outcome: { attempts: data.attempts, result: data.ran?.result ?? null, error: data.ran?.error ?? null },
        nextDraft: data.nextDraft,
      }),
    );
  });

  // Live status for the script (M9b D13): the draft's status and revision, nothing else.
  app.get("/ui/d/:id/state", guard, async (c) => {
    const a = session(c).approver;
    const id = c.req.param("id");
    if (!isDraftId(id)) return c.json({ error: "not_found" }, 404);
    const d = await withTenantTx(deps.db, a.tenantId, (tx) => getDraft(tx, a.tenantId, id));
    if (!d) return c.json({ error: "not_found" }, 404);
    return c.json({ status: d.status, revision: d.currentRevision });
  });

  app.post("/ui/d/:id/decision", guard, async (c) => {
    const a = session(c).approver;
    const id = c.req.param("id");
    if (!isDraftId(id)) return notFound(c);
    const form = c.get("form" as never) as Record<string, string | File>;
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
    const decision = str("decision");
    const back = (m: string) => c.redirect(`/ui/d/${encodeURIComponent(id)}?m=${encodeURIComponent(m)}`, 303);
    const body: Record<string, unknown> = {
      decision,
      revision: Number(str("revision")),
      decision_id: str("decision_id"),
    };
    if (decision === "approve" && str("connection")) body.connection = Number(str("connection"));
    if (str("reason").trim()) body.reason = str("reason").trim();
    if (str("comment").trim()) body.comment = str("comment").trim();
    const r = await withTenantTx(deps.db, a.tenantId, async (tx) => {
      if (decision === "approve" && str("mode") === "edit") {
        // The form's fields are rebuilt from the current definition and revision, then parsed (D7).
        const d = await draftDetail(tx, deps, a.tenantId, id as DraftId);
        if (!d) return { status: 404, body: { error: "not_found" } };
        const revs = d.revisions as Array<{ args: unknown }>;
        const def = d.tool_definition as { inputSchema?: unknown } | null;
        const fields = schemaFields(def?.inputSchema ?? {}, (revs.at(-1)?.args ?? {}) as Record<string, unknown>);
        const values: Record<string, string> = {};
        for (const f of fields) values[f.name] = str(`arg:${f.name}`);
        const parsed = parseFields(fields, values);
        if (!parsed.ok) return { status: 422, body: { error: "invalid_field" } };
        // Only a real change is an edit; an unchanged form approves the revision as shown (review M9).
        if (hashJson(parsed.args) !== hashJson(revs.at(-1)?.args ?? {})) body.args_final = parsed.args;
      }
      return decide(tx, deps, a, id, body);
    });
    if (r.status === 404) return notFound(c);
    if (r.status === 200 && decision === "approve" && r.body.replay === false)
      deps.onApproved?.(a.tenantId, id as DraftId);
    if (r.status === 200) return back(r.body.replay === true ? "replay" : decision);
    return back(typeof r.body.error === "string" ? r.body.error : "invalid_request");
  });

  app.post("/ui/d/:id/reconcile", guard, async (c) => {
    const a = session(c).approver;
    const id = c.req.param("id");
    if (!isDraftId(id)) return notFound(c);
    const form = c.get("form" as never) as Record<string, string | File>;
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string).trim() : "");
    const body: Record<string, unknown> = {
      action: str("action"),
      reason: str("reason"),
      decision_id: str("decision_id"),
    };
    if (str("evidence_url")) body.evidence_url = str("evidence_url");
    const r = await withTenantTx(deps.db, a.tenantId, (tx) =>
      tracedDecision(tx, deps, a, id, `reconcile:${String((body as { action?: unknown }).action ?? "")}`, () =>
        humanReconcile(tx, `approver:${a.approverId}`, a, id, body, (cc, d) => approvalRefusal(cc, deps, a, d)),
      ),
    );
    if (r.status === 404) return notFound(c);
    if (r.retry) deps.onRetry?.(a.tenantId, id as DraftId, r.retry.attempt);
    const m =
      r.status === 200
        ? r.body.replay === true
          ? "replay"
          : `reconciled_${str("action")}`
        : String(r.body.error ?? "invalid_request");
    return c.redirect(`/ui/d/${encodeURIComponent(id)}?m=${encodeURIComponent(m)}`, 303);
  });

  app.get("/ui/audit", guard, async (c) => {
    const a = session(c).approver;
    const q = (k: string) => c.req.query(k)?.trim() || undefined;
    const draftQ = q("draft");
    const filter = draftQ && isDraftId(draftQ) ? draftQ : null;
    // A filter that is not a draft id matches nothing, rather than silently showing every event (review M9).
    const badFilter = draftQ !== undefined && filter === null;
    const eventQ = q("event");
    const event = eventQ && (AUDIT_EVENTS as readonly string[]).includes(eventQ) ? eventQ : null;
    const badEvent = eventQ !== undefined && event === null;
    const actor = q("actor")?.slice(0, 200) ?? null;
    const beforeRaw = Number(q("before"));
    const before = Number.isSafeInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : null;
    const data = await withTenantTx(deps.db, a.tenantId, async (tx) => {
      const r = await tx.query<AuditRow>(
        `SELECT chain_seq, at, event, actor_type, actor_id, draft_id, payload FROM audit_events
          WHERE tenant_id = $1 AND ($2::text IS NULL OR draft_id = $2) AND NOT $3
            AND ($4::text IS NULL OR event = $4) AND NOT $5 AND ($6::text IS NULL OR actor_id = $6)
            AND ($7::bigint IS NULL OR chain_seq < $7)
          ORDER BY chain_seq DESC LIMIT ${PAGE_SIZE + 1}`,
        [a.tenantId, filter, badFilter, event, badEvent, actor, before],
      );
      const v = await verifyChain(tx, a.tenantId);
      return { rows: r.rows, verify: v, chrome: await chromeOf(c, tx) };
    });
    const events = data.rows.slice(0, PAGE_SIZE).map(toEvent);
    const v = data.verify;
    return page(
      c,
      auditPage({
        chrome: data.chrome,
        now: new Date(now()),
        events,
        filters: {
          ...(draftQ ? { draft: draftQ } : {}),
          ...(eventQ ? { event: eventQ } : {}),
          ...(actor ? { actor } : {}),
        },
        eventNames: [...AUDIT_EVENTS],
        verify: v.ok
          ? { ok: true, checked: v.count }
          : { ok: false, checked: v.brokenAt, detail: `event ${v.brokenAt}: ${v.reason}` },
        nextBefore: data.rows.length > PAGE_SIZE ? (events.at(-1)?.seq ?? null) : null,
        paged: before !== null,
      }),
    );
  });

  app.get("/ui/reconcile", guard, async (c) => {
    const a = session(c).approver;
    const data = await withTenantTx(deps.db, a.tenantId, async (tx) => {
      const r = await tx.query<{
        id: string;
        attempts: string;
        since: Date | null;
        probe_outcome: string | null;
        probe_at: Date | null;
      }>(
        `SELECT d.id,
                (SELECT count(*) FROM attempts x WHERE x.tenant_id = d.tenant_id AND x.draft_id = d.id) AS attempts,
                (SELECT max(coalesce(x.finished_at, x.started_at)) FROM attempts x
                  WHERE x.tenant_id = d.tenant_id AND x.draft_id = d.id) AS since,
                p.outcome AS probe_outcome, p.at AS probe_at
           FROM drafts d
           LEFT JOIN LATERAL (SELECT outcome, at FROM reconciliations rc
                               WHERE rc.tenant_id = d.tenant_id AND rc.draft_id = d.id AND rc.method = 'probe'
                               ORDER BY rc.at DESC, rc.id DESC LIMIT 1) p ON true
          WHERE d.tenant_id = $1 AND d.status = 'unknown' ORDER BY d.created_at LIMIT 200`,
        [a.tenantId],
      );
      const items: ReconcileItem[] = [];
      for (const x of r.rows) {
        // Summary columns only: no decryption or catalog read per row (code review M9).
        const d = isDraftId(x.id) ? await getDraft(tx, a.tenantId, x.id) : null;
        if (!d) continue;
        items.push({
          draft: toSummary(draftSummary(d)),
          attempts: Number(x.attempts),
          since: x.since?.toISOString() ?? null,
          lastProbe: x.probe_outcome && x.probe_at ? { outcome: x.probe_outcome, at: x.probe_at.toISOString() } : null,
        });
      }
      return { items, chrome: await chromeOf(c, tx) };
    });
    return page(c, reconcilePage({ chrome: data.chrome, now: new Date(now()), items: data.items }));
  });

  // Tools held back because their server changed them.
  const showTools = async (c: Context, message?: { kind: "ok" | "err"; text: string }, status = 200) => {
    const a = session(c).approver;
    const data = await withTenantTx(deps.db, a.tenantId, async (tx) => ({
      items: await heldTools(tx, a.tenantId, config),
      chrome: await chromeOf(c, tx),
    }));
    return page(
      c,
      changedToolsPage({ chrome: { ...data.chrome, path: "/ui/tools" }, items: data.items, message }),
      status,
    );
  };
  app.get("/ui/tools", guard, (c) =>
    showTools(
      c,
      c.req.query("m") === "accepted" ? { kind: "ok", text: "Accepted. Agents can use the tool again." } : undefined,
    ),
  );
  app.post("/ui/tools/accept", guard, async (c) => {
    const a = session(c).approver;
    const form = c.get("form" as never) as Record<string, string | File>;
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
    try {
      await withTenantTx(deps.db, a.tenantId, (tx) =>
        confirmTool(tx, {
          tenantId: a.tenantId,
          upstreamId: str("upstream"),
          toolName: str("tool"),
          fingerprint: str("fingerprint"),
          actorId: a.approverId,
        }),
      );
    } catch (e) {
      if (!(e instanceof GateError && e.code === "conflict")) throw e;
      return showTools(
        c,
        { kind: "err", text: "The tool changed again or was already accepted. Review it as it is now." },
        409,
      );
    }
    return c.redirect("/ui/tools?m=accepted", 303);
  });

  // M20: the Connections page. Only an approver's session gets here; there is no tool or API for it (D4).
  const showConnections = async (c: Context, message?: { kind: "ok" | "err"; text: string }, status = 200) => {
    const a = session(c).approver;
    const items = await deps.connections.list(a.tenantId);
    const chrome = await withTenantTx(deps.db, a.tenantId, (tx) => chromeOf(c, tx));
    return page(
      c,
      connectionsPage({ chrome: { ...chrome, path: "/ui/connections" }, now: new Date(now()), items, message }),
      status,
    );
  };
  const CONNECTION_NOTES: Record<string, string> = {
    connected: "Connected. Its tools appear within a few seconds.",
    disconnected: "Disconnected. Its tools no longer run.",
  };
  /** Runs one step; the gate's own messages are shown, any other error is not (D5). */
  const attempt = async (c: Context, fn: () => Promise<Response>): Promise<Response> => {
    try {
      return await fn();
    } catch (e) {
      const text = e instanceof GateError && e.expose ? `${e.message}.` : "That did not work. Try again later.";
      return showConnections(c, { kind: "err", text }, 400);
    }
  };
  app.get("/ui/connections", guard, (c) => {
    const note = CONNECTION_NOTES[c.req.query("m") ?? ""];
    return showConnections(c, note ? { kind: "ok", text: note } : undefined);
  });
  app.post("/ui/connections/:id/connect", guard, (c) =>
    attempt(c, async () => {
      const a = session(c).approver;
      const id = c.req.param("id") ?? "";
      const url = await deps.connections.start(a.tenantId, id, a.approverId);
      const chrome = await withTenantTx(deps.db, a.tenantId, (tx) => chromeOf(c, tx));
      const up = config.upstreams.find((u) => u.tenant === a.tenantId && u.id === id);
      return page(
        c,
        connectLeavePage({
          chrome: { ...chrome, path: "/ui/connections" },
          upstreamId: id,
          host: url.host,
          url: url.href,
          scopes: up?.auth.mode === "oauth" ? up.auth.scopes : [],
        }),
      );
    }),
  );
  app.post("/ui/connections/:id/disconnect", guard, (c) =>
    attempt(c, async () => {
      const a = session(c).approver;
      await deps.connections.disconnect(a.tenantId, c.req.param("id") ?? "", a.approverId);
      return c.redirect("/ui/connections?m=disconnected", 303);
    }),
  );
  app.get(
    "/ui/connections/callback",
    async (c, next) => {
      // The session cookie is SameSite=Strict, so it is not sent when another site brings the browser here. One
      // step from our own page sends it (D10). The address is rebuilt from the three values it needs.
      if (readSession(c) || c.req.query("step") === "2") return next();
      const q = new URLSearchParams({ step: "2" });
      for (const k of ["state", "code", "iss", "error"]) {
        const v = c.req.query(k);
        if (v !== undefined) q.set(k, v.slice(0, 4096));
      }
      const href = `/ui/connections/callback?${q}`;
      c.header("Refresh", `0;url=${href}`);
      return page(c, connectReturnPage({ theme: themeOf(c), href }));
    },
    guard,
    (c) =>
      attempt(c, async () => {
        const a = session(c).approver;
        const iss = c.req.query("iss");
        const upstreamId = await deps.connections.finish(a.tenantId, a.approverId, {
          state: c.req.query("state") ?? "",
          code: c.req.query("error") === undefined ? (c.req.query("code") ?? null) : null,
          ...(iss !== undefined ? { iss } : {}),
        });
        deps.onConnected?.(a.tenantId, upstreamId);
        return c.redirect("/ui/connections?m=connected", 303);
      }),
  );
}

type AuditRow = {
  chain_seq: string;
  at: Date;
  event: string;
  actor_type: string;
  actor_id: string;
  draft_id?: string | null;
  payload: unknown;
};

function encodeCursor(k: string, id: string): string {
  return Buffer.from(JSON.stringify([k, id])).toString("base64url");
}

function withoutMessage(q: URLSearchParams): string {
  const p = new URLSearchParams(q);
  p.delete("m");
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** A pager cursor from the query, or null when it is missing or not one this page made. */
function decodeCursor(v: string | undefined): { k: string; id: string } | null {
  if (!v) return null;
  try {
    const x = JSON.parse(Buffer.from(v, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(x) || x.length !== 2) return null;
    const [k, id] = x as [unknown, unknown];
    if (typeof k !== "string" || typeof id !== "string" || !isDraftId(id)) return null;
    if (k !== "infinity" && Number.isNaN(Date.parse(k))) return null;
    return { k, id };
  } catch {
    return null;
  }
}

function toSummary(d: Record<string, unknown>): DraftSummary {
  const s = (k: string) => (d[k] === null || d[k] === undefined ? null : String(d[k]));
  return {
    draftId: String(d.draft_id),
    status: String(d.status),
    tool: String(d.tool),
    agentId: String(d.agent_id),
    userId: s("user_id"),
    runId: s("run_id"),
    ruleId: s("rule_id"),
    sideEffectClass: String(d.side_effect_class),
    revision: Number(d.revision),
    createdAt: String(d.created_at),
    decideBy: s("decide_by"),
  };
}

function toEvent(r: AuditRow): EventView {
  return {
    seq: Number(r.chain_seq),
    at: r.at.toISOString(),
    event: r.event,
    actorType: r.actor_type,
    actorId: r.actor_id,
    draftId: r.draft_id ?? null,
    payload: r.payload,
  };
}

/**
 * Who set the risk a draft was held with (#12). The draft stores the class but not its source, so it is read
 * from the config: null when the config sets another class now, as the draft may be older than that setting.
 */
function riskSource(config: GateConfig, tenantId: string, tool: string, heldAs: string): "operator" | "gate" | null {
  const at = tool.indexOf("__");
  const up = config.upstreams.find((u) => u.tenant === tenantId && u.id === tool.slice(0, at));
  const set = up?.tools[tool.slice(at + 2)]?.side_effect_class;
  if (set === undefined) return "gate";
  return set === heldAs ? "operator" : null;
}

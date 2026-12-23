// M8: the decision API (docs/modules/M08-decisions.md). Approvers only; no agent credential is accepted here.

import { type DraftId, type GateConfig, GateError, isDraftId, type Keyring } from "@drafthold/core";
import type { CompiledPolicy } from "@drafthold/policy";
import { errorPage } from "@drafthold/ui";
import type { Tracer } from "@opentelemetry/api";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Pool } from "pg";
import { type DraftRow, getDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { deliveryLog } from "../notify/index.ts";
import { humanReconcile } from "../reconcile/steps.ts";
import { DRAFT_STATUSES, type DraftStatus } from "../state/machine.ts";
import type { GateMetrics } from "../telemetry/metrics.ts";
import { type Approver, type ApproverAuthenticator, createApproverAuthenticator } from "./auth.ts";
import { approvalRefusal, decide, tracedDecision } from "./decide.ts";
import { draftDetail, draftSummary } from "./views.ts";

export {
  type Approver,
  type ApproverAuthenticator,
  createApproverAuthenticator,
  generateApproverToken,
} from "./auth.ts";
export { type DecideDeps, type DecideResult, decide } from "./decide.ts";
export { draftDetail, draftSummary } from "./views.ts";

/** What the API routes need. */
export interface ApiDeps {
  readonly db: Pool;
  readonly config: GateConfig;
  readonly keyring: Keyring;
  readonly policy: CompiledPolicy;
  /** M14: decision spans and metrics (defaults: the global tracer, no metrics). */
  readonly tracer?: Tracer;
  readonly metrics?: GateMetrics;
  /** Defaults to one built from `config.approvers`. */
  readonly approvers?: ApproverAuthenticator;
  /** Called after an approval commits (M10: enqueues the draft). Never awaited by the response. */
  readonly onApproved?: (tenantId: string, draftId: DraftId) => void;
  /** Called after a human retry commits (M11: starts attempt n). */
  readonly onRetry?: (tenantId: string, draftId: DraftId, n: number) => void;
}

/** Mounts `/api/drafts` on the gate app (M8 D2). */
export function mountApi(app: Hono, deps: ApiDeps): void {
  const auth = deps.approvers ?? createApproverAuthenticator(deps.config);
  // Hono sends a handler's error here, not to middleware. Never a stack, SQL or token in a response, and
  // nothing of the error itself is logged (it may hold database detail) (M6 D13; invariant review M8-3).
  app.onError((_e, c) =>
    c.req.path.startsWith("/api/")
      ? c.json({ error: "internal", message: "The request could not be completed." }, 500)
      : c.req.path === "/ui" || c.req.path.startsWith("/ui/")
        ? // M9b D12: the UI gets a page with a next step; nothing from the error reaches it.
          c.html(
            errorPage({
              chrome: null,
              title: "Something went wrong",
              text: "This page could not be loaded. Try again in a moment; if it keeps happening, tell your operator.",
              action: { href: "/ui", label: "Back to the inbox" },
            }).__html,
            500,
          )
        : c.text("Internal error", 500),
  );
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: "too_large", message: "The body is too large." }, 413),
    }),
  );
  const fail = (c: Context, status: 400 | 401 | 404 | 415 | 500, error: string, message: string) =>
    c.json({ error, message }, status);

  // Every /api route needs an approver credential.
  app.use("/api/*", async (c, next) => {
    try {
      c.set("approver" as never, auth.authenticate(c.req.raw.headers) as never);
    } catch {
      return c.json({ error: "unauthenticated", message: "An approver credential is required." }, 401, {
        "WWW-Authenticate": 'Bearer realm="agent-drafthold-approvers"',
      });
    }
    await next();
  });
  const who = (c: Context) => c.get("approver" as never) as Approver;

  app.get("/api/drafts", async (c) => {
    const a = who(c);
    const status = c.req.query("status");
    const limitRaw = Number(c.req.query("limit") ?? 50);
    if (status !== undefined && !(DRAFT_STATUSES as readonly string[]).includes(status)) {
      return fail(c, 400, "invalid_request", "Unknown status.");
    }
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 50;
    const rows = await withTenantTx(deps.db, a.tenantId, (tx) =>
      tx
        .query<{ id: string }>(
          `SELECT id FROM drafts WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
          ORDER BY created_at DESC, id DESC LIMIT $3`,
          [a.tenantId, (status as DraftStatus | undefined) ?? null, limit],
        )
        .then(async (r) => {
          const out: DraftRow[] = [];
          for (const { id } of r.rows) {
            const d = isDraftId(id) ? await getDraft(tx, a.tenantId, id) : null;
            if (d) out.push(d);
          }
          return out;
        }),
    );
    return c.json({ drafts: rows.map(draftSummary) });
  });

  app.get("/api/drafts/:id", async (c) => {
    const a = who(c);
    const id = c.req.param("id");
    if (!isDraftId(id)) return fail(c, 404, "not_found", "No such draft.");
    const out = await withTenantTx(deps.db, a.tenantId, (tx) => draftDetail(tx, deps, a.tenantId, id));
    return out ? c.json(out) : fail(c, 404, "not_found", "No such draft.");
  });

  app.post("/api/drafts/:id/decision", async (c) => {
    const a = who(c);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return fail(c, 415, "unsupported_media_type", "Send the decision as application/json.");
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "invalid_request", "The body is not valid JSON.");
    }
    const r = await withTenantTx(deps.db, a.tenantId, (tx) => decide(tx, deps, a, c.req.param("id"), body)).catch(
      (e: unknown) => {
        // A decision id reused under a race the row lock did not cover (another draft) is a conflict.
        if (e instanceof GateError && e.code === "conflict" && /decision id/i.test(e.message)) {
          return {
            status: 409,
            body: { error: "decision_id_conflict", message: "That decision id was already used." },
          };
        }
        throw e;
      },
    );
    const ok = r.body as Record<string, unknown>;
    if (r.status === 200 && ok.decision === "approve" && ok.replay === false) {
      deps.onApproved?.(a.tenantId, c.req.param("id") as DraftId);
    }
    return c.json(r.body, r.status as 200);
  });

  // M11 D6: a person resolves an unknown draft. Same credential, tenant scope and exactly-once rules as decisions.
  app.post("/api/drafts/:id/reconcile", async (c) => {
    const a = who(c);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return fail(c, 415, "unsupported_media_type", "Send the action as application/json.");
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "invalid_request", "The body is not valid JSON.");
    }
    const id = c.req.param("id");
    const r = await withTenantTx(deps.db, a.tenantId, (tx) =>
      tracedDecision(tx, deps, a, id, `reconcile:${String((body as { action?: unknown }).action ?? "")}`, () =>
        humanReconcile(tx, `approver:${a.approverId}`, a, id, body, (cc, d) => approvalRefusal(cc, deps, a, d)),
      ),
    );
    if (r.retry) deps.onRetry?.(a.tenantId, id as DraftId, r.retry.attempt);
    return c.json(r.body, r.status as 200);
  });

  // M12 D8: the delivery log, without bodies or secrets.
  app.get("/api/notifications", async (c) => {
    const a = who(c);
    const status = c.req.query("status");
    if (status !== undefined && !["pending", "delivered", "failed"].includes(status)) {
      return fail(c, 400, "invalid_request", "Unknown status.");
    }
    const limitRaw = Number(c.req.query("limit") ?? 50);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 50;
    const rows = await withTenantTx(deps.db, a.tenantId, (tx) =>
      deliveryLog(tx, a.tenantId, { ...(status ? { status } : {}), limit }),
    );
    return c.json({ notifications: rows });
  });
}

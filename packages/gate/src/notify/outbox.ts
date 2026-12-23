// The notification outbox (M12 D1 to D8): collected from the audit chain, delivered with signing and backoff.
import { randomBytes } from "node:crypto";
import type { GateConfig, Json } from "@drafthold/core";
import nodemailer from "nodemailer";
import type { Pool, PoolClient } from "pg";
import { type DraftRow, getDraft } from "../db/repos.ts";
import { withTenantTx } from "../db/tx.ts";
import { backoffSeconds, ENVELOPE_VERSION, reminderDue, sign } from "./sign.ts";

/** Where a notification goes (D2). */
export type Target = "approver_webhook" | "approver_email" | "callback";

/** Notices to approvers about a connection, not a draft (M20 D8). */
const CONNECTION_EVENT = "connection.reconnect_required";
const APPROVER_EVENTS = new Set(["draft.created"]);
const CALLBACK_EVENTS = new Set([
  "draft.changes_requested",
  "draft.approved",
  "draft.rejected",
  "draft.expired",
  "draft.lapsed",
  "exec.succeeded",
  "exec.failed",
  "exec.unknown",
  "reconcile.resolved",
  "reconcile.abandoned",
]);

/** Sends one email (injected in tests; nodemailer over the configured SMTP URL otherwise). */
export interface Mailer {
  send(m: { from: string; to: string[]; subject: string; text: string; smtpUrl: string }): Promise<void>;
}

const transports = new Map<string, ReturnType<typeof nodemailer.createTransport>>();
/** The default mailer: one nodemailer transport per SMTP URL. */
export const smtpMailer: Mailer = {
  async send(m) {
    let t = transports.get(m.smtpUrl);
    if (!t) {
      // Bounded like a webhook try (review M12): connect, greeting and idle socket each time out.
      const sep = m.smtpUrl.includes("?") ? "&" : "?";
      t = nodemailer.createTransport(
        `${m.smtpUrl}${sep}connectionTimeout=10000&greetingTimeout=10000&socketTimeout=15000`,
      );
      transports.set(m.smtpUrl, t);
    }
    await t.sendMail({ from: m.from, to: m.to, subject: m.subject, text: m.text });
  },
};

/** The v1 envelope (D4): ids and status only, never args, results, comments or reasons. */
export function envelope(e: {
  readonly id: string;
  readonly event: string;
  readonly occurredAt: Date;
  readonly tenantId: string;
  readonly draft: DraftRow;
  readonly publicUrl: string;
  /** The draft's status and revision at the event (review M12), not when the outbox was collected. */
  readonly at?: { readonly status: string; readonly revision: number };
}): Record<string, Json> {
  const d = e.draft;
  return {
    version: ENVELOPE_VERSION,
    id: e.id,
    event: e.event,
    occurred_at: e.occurredAt.toISOString(),
    tenant_id: e.tenantId,
    draft: {
      id: d.id,
      status: e.at?.status ?? d.status,
      tool: `${d.upstreamId}__${d.tool}`,
      revision: e.at?.revision ?? d.currentRevision,
      agent_id: d.agentId,
      run_id: d.runId,
      url: `${e.publicUrl.replace(/\/+$/, "")}/ui/d/${d.id}`,
    },
  };
}

const newId = () => `n_${randomBytes(16).toString("base64url")}`;

/** The status a draft has right after each notified event (review M12: the envelope describes the event). */
const STATUS_AFTER: Record<string, string> = {
  "draft.created": "pending",
  "draft.changes_requested": "changes_requested",
  "draft.approved": "approved",
  "draft.rejected": "rejected",
  "draft.expired": "expired",
  "draft.lapsed": "approval_lapsed",
  "exec.succeeded": "succeeded",
  "exec.failed": "failed",
  "exec.unknown": "unknown",
  "reconcile.abandoned": "abandoned",
  reminder_50: "pending",
  reminder_90: "pending",
};

function stateAt(
  event: string,
  payload: Record<string, unknown> | null,
  d: DraftRow,
): { status: string; revision: number } {
  const to = typeof payload?.to === "string" ? payload.to : undefined;
  const revision =
    typeof payload?.revision === "number" ? payload.revision : event === "draft.created" ? 1 : d.currentRevision;
  return { status: STATUS_AFTER[event] ?? to ?? d.status, revision };
}

function targetsFor(config: GateConfig, tenantId: string, event: string, d: DraftRow): Target[] {
  const n = config.notify.find((x) => x.tenant === tenantId);
  const out: Target[] = [];
  if (APPROVER_EVENTS.has(event) || event.startsWith("reminder_")) {
    if (n?.approver_webhook) out.push("approver_webhook");
    if (n?.approver_email) out.push("approver_email");
  }
  if (
    CALLBACK_EVENTS.has(event) &&
    config.agents.some((a) => a.tenant === tenantId && a.id === d.agentId && a.callback)
  ) {
    out.push("callback");
  }
  return out;
}

async function insert(
  c: PoolClient,
  config: GateConfig,
  tenantId: string,
  d: DraftRow,
  kind: string,
  target: Target,
  auditSeq: number | null,
  occurredAt: Date,
  at: { status: string; revision: number },
): Promise<number> {
  const id = newId();
  const env = envelope({ id, event: kind, occurredAt, tenantId, draft: d, publicUrl: config.server.public_url, at });
  const r = await c.query(
    `INSERT INTO notifications (id, tenant_id, draft_id, audit_seq, kind, target, envelope)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING`,
    [id, tenantId, d.id, auditSeq, kind, target, JSON.stringify(env)],
  );
  return r.rowCount ?? 0;
}

/** One notice per configured approver target that an upstream must be connected again (M20 D8). */
async function insertConnection(
  c: PoolClient,
  config: GateConfig,
  tenantId: string,
  upstreamId: string,
  auditSeq: number,
  occurredAt: Date,
): Promise<number> {
  const n = config.notify.find((x) => x.tenant === tenantId);
  const targets: Target[] = [
    ...(n?.approver_webhook ? (["approver_webhook"] as const) : []),
    ...(n?.approver_email ? (["approver_email"] as const) : []),
  ];
  let made = 0;
  for (const target of targets) {
    const id = newId();
    const env = {
      version: ENVELOPE_VERSION,
      id,
      event: CONNECTION_EVENT,
      occurred_at: occurredAt.toISOString(),
      tenant_id: tenantId,
      connection: {
        upstream_id: upstreamId,
        status: "reconnect_required",
        url: `${config.server.public_url.replace(/\/+$/, "")}/ui/connections`,
      },
    };
    const r = await c.query(
      `INSERT INTO notifications (id, tenant_id, audit_seq, kind, target, envelope) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [id, tenantId, auditSeq, CONNECTION_EVENT, target, JSON.stringify(env)],
    );
    made += r.rowCount ?? 0;
  }
  return made;
}

/**
 * Collects new notifications for a tenant (D1, D7): every mapped audit event after the tenant's cursor becomes
 * one row per configured target, the cursor moves past every event read, and pending drafts past 50% and 90% of
 * their window get their reminders. One transaction; unique keys make a re-run create nothing. Returns rows made.
 */
export async function collect(db: Pool, config: GateConfig, tenantId: string): Promise<number> {
  return withTenantTx(db, tenantId, async (c) => {
    // First use starts at the end of the chain, so enabling notifications does not replay history (review M12).
    await c.query(
      `INSERT INTO notify_cursor (tenant_id, last_seq)
       SELECT $1::text, coalesce(max(chain_seq), 0) FROM audit_events WHERE tenant_id = $1::text
       ON CONFLICT DO NOTHING`,
      [tenantId],
    );
    const cur = await c.query<{ last_seq: string }>(
      "SELECT last_seq FROM notify_cursor WHERE tenant_id = $1 FOR UPDATE",
      [tenantId],
    );
    const last = Number(cur.rows[0]?.last_seq ?? 0);
    const evs = await c.query<{
      chain_seq: string;
      event: string;
      draft_id: string | null;
      at: Date;
      payload: Record<string, unknown> | null;
    }>(
      "SELECT chain_seq, event, draft_id, at, payload FROM audit_events WHERE tenant_id = $1 AND chain_seq > $2 ORDER BY chain_seq LIMIT 500",
      [tenantId, last],
    );
    let made = 0;
    let seen = last;
    for (const e of evs.rows) {
      seen = Number(e.chain_seq);
      if (e.event === CONNECTION_EVENT) {
        made += await insertConnection(c, config, tenantId, String(e.payload?.upstream_id ?? ""), seen, e.at);
        continue;
      }
      if (!e.draft_id || !(APPROVER_EVENTS.has(e.event) || CALLBACK_EVENTS.has(e.event))) continue;
      const d = await getDraft(c, tenantId, e.draft_id as DraftRow["id"]);
      if (!d) continue;
      for (const t of targetsFor(config, tenantId, e.event, d)) {
        made += await insert(c, config, tenantId, d, e.event, t, seen, e.at, stateAt(e.event, e.payload, d));
      }
    }
    await c.query("UPDATE notify_cursor SET last_seq = $2 WHERE tenant_id = $1", [tenantId, seen]);

    // Reminders (D7), judged by the database clock.
    const now = (await c.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]?.now as Date;
    const pend = await c.query<{ id: string }>(
      `SELECT id FROM drafts WHERE tenant_id = $1 AND status = 'pending' AND decide_by IS NOT NULL
          AND clock_timestamp() >= created_at + (decide_by - created_at) / 2
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.tenant_id = drafts.tenant_id AND n.draft_id = drafts.id
                          AND n.kind = 'reminder_90')
        ORDER BY created_at LIMIT 500`,
      [tenantId],
    );
    for (const { id } of pend.rows) {
      const d = (await getDraft(c, tenantId, id as DraftRow["id"])) as DraftRow;
      for (const kind of reminderDue(d.createdAt, d.decideBy as Date, now)) {
        for (const t of targetsFor(config, tenantId, kind, d)) {
          made += await insert(c, config, tenantId, d, kind, t, null, now, stateAt(kind, null, d));
        }
      }
    }
    return made;
  });
}

/** What delivery needs; `fetch`, `mailer` and `now` are injectable for tests. */
export interface DeliverDeps {
  readonly fetch?: typeof fetch;
  readonly mailer?: Mailer;
  readonly now?: () => Date;
}

type Row = {
  id: string;
  draft_id: string | null;
  kind: string;
  target: Target;
  attempts: number;
  envelope: Record<string, Json>;
};

async function send(
  config: GateConfig,
  tenantId: string,
  r: Row,
  deps: DeliverDeps,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const n = config.notify.find((x) => x.tenant === tenantId);
  const body = JSON.stringify(r.envelope);
  const nowS = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  let hook: { url: string; secret: string } | undefined;
  if (r.target === "approver_email") {
    const mail = n?.approver_email;
    if (!mail) return { ok: false, error: "target_removed" };
    if (r.kind === CONNECTION_EVENT) {
      const x = r.envelope.connection as Record<string, Json>;
      await (deps.mailer ?? smtpMailer).send({
        smtpUrl: mail.smtp_url,
        from: mail.from,
        to: mail.to,
        subject: `[agent-drafthold] Connect again: ${String(x.upstream_id)}`,
        text: `The gate's sign-in to ${String(x.upstream_id)} has ended, so its calls do not run.\n\nConnect it again: ${String(x.url)}\n`,
      });
      return { ok: true };
    }
    const d = r.envelope.draft as Record<string, Json>;
    await (deps.mailer ?? smtpMailer).send({
      smtpUrl: mail.smtp_url,
      from: mail.from,
      to: mail.to,
      subject: `[agent-drafthold] ${r.kind === "draft.created" ? "Draft waiting for approval" : "Reminder: draft waiting"}: ${String(d.tool)}`,
      text: `A draft needs a decision.\n\nDraft: ${String(d.id)}\nTool: ${String(d.tool)}\nAgent: ${String(d.agent_id)}\n\nReview it: ${String(d.url)}\n`,
    });
    return { ok: true };
  }
  if (r.target === "approver_webhook") hook = n?.approver_webhook;
  else {
    const agentId = (r.envelope.draft as Record<string, Json>).agent_id;
    hook = config.agents.find((a) => a.tenant === tenantId && a.id === agentId)?.callback;
  }
  if (!hook) return { ok: false, error: "target_removed" };
  const res = await (deps.fetch ?? fetch)(hook.url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      "drafthold-signature": sign(hook.secret, body, nowS),
      "drafthold-event": r.kind,
      "drafthold-delivery": r.id,
    },
    body,
  });
  await res.body?.cancel().catch(() => {});
  return res.status >= 200 && res.status < 300
    ? { ok: true, status: res.status }
    : { ok: false, status: res.status, error: "http_status" };
}

/** A lease longer than one worst-case send (10 s webhook, about 35 s SMTP), so no row is sent twice. */
const LEASE_SECONDS = 120;

/**
 * Sends a tenant's due notifications (D6), one row at a time: each is leased under `FOR UPDATE SKIP LOCKED`
 * for longer than a send can take, sent with no transaction open, and its result written only if the row is
 * still the one this worker leased (pending, same attempt count), so two workers never both send or both
 * record one row (review M12). Stops after `budgetMs` (default 20 s) so a slow receiver cannot hold the loop.
 * Returns rows delivered.
 */
export async function deliverDue(
  db: Pool,
  config: GateConfig,
  tenantId: string,
  deps: DeliverDeps = {},
  budgetMs = 20_000,
): Promise<number> {
  const at = () => deps.now?.() ?? new Date();
  const started = Date.now();
  let delivered = 0;
  while (Date.now() - started < budgetMs) {
    const claimed = await withTenantTx(db, tenantId, (c) =>
      c.query<Row>(
        `UPDATE notifications SET next_at = $2::timestamptz + make_interval(secs => $3)
          WHERE id = (SELECT id FROM notifications WHERE tenant_id = $1 AND status = 'pending' AND next_at <= $2
                      ORDER BY next_at LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING id, draft_id, kind, target, attempts, envelope`,
        [tenantId, at(), LEASE_SECONDS],
      ),
    );
    const r = claimed.rows[0];
    if (!r) break;
    let out: { ok: boolean; status?: number; error?: string };
    try {
      out = await send(config, tenantId, r, deps);
    } catch (e) {
      out = { ok: false, error: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "send_error" };
    }
    const tries = r.attempts + 1;
    // A target that left the config will not come back by waiting: fail it now.
    const wait = out.ok || out.error === "target_removed" ? null : backoffSeconds(tries);
    await withTenantTx(db, tenantId, (c) =>
      c.query(
        `UPDATE notifications SET attempts = $2, last_status = $3, last_error = $4,
            status = CASE WHEN $5 THEN 'delivered' WHEN $6::int IS NULL THEN 'failed' ELSE 'pending' END,
            delivered_at = CASE WHEN $5 THEN $7::timestamptz END,
            next_at = CASE WHEN $6::int IS NULL THEN next_at ELSE $7::timestamptz + make_interval(secs => $6) END
          WHERE id = $1 AND status = 'pending' AND attempts = $8`,
        [r.id, tries, out.status ?? null, out.ok ? null : (out.error ?? "send_error"), out.ok, wait, at(), r.attempts],
      ),
    );
    if (out.ok) delivered++;
  }
  return delivered;
}

/** Recent delivery-log rows of a tenant (D8): no bodies or secrets. */
export async function deliveryLog(
  c: PoolClient,
  tenantId: string,
  o: { readonly status?: string; readonly limit: number },
): Promise<Array<Record<string, unknown>>> {
  const r = await c.query(
    `SELECT id, draft_id, kind, target, status, attempts, last_status, last_error, next_at, created_at, delivered_at
       FROM notifications WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC LIMIT $3`,
    [tenantId, o.status ?? null, o.limit],
  );
  return r.rows;
}

// Read models shared by the JSON API (M8) and the UI (M9), so both show the same draft the same way.
import type { DraftId, GateConfig, Keyring } from "@drafthold/core";
import type { PoolClient } from "pg";
import { listCatalog } from "../catalog/store.ts";
import { type DraftRow, getDraft, getRevisionArgs, listComments } from "../db/repos.ts";

/** A draft as listed (M8 D2). */
export function draftSummary(d: DraftRow): Record<string, unknown> {
  return {
    draft_id: d.id,
    status: d.status,
    tool: `${d.upstreamId}__${d.tool}`,
    agent_id: d.agentId,
    user_id: d.userId,
    run_id: d.runId,
    revision: d.currentRevision,
    rule_id: d.ruleId,
    side_effect_class: d.sideEffectClass,
    created_at: d.createdAt.toISOString(),
    decide_by: d.decideBy?.toISOString() ?? null,
    decided_by: d.decidedBy,
  };
}

/**
 * One draft with every revision (args decrypted), its comments and the current catalog definition, or null
 * when the tenant has no such draft. Run inside a tenant transaction for `tenantId`.
 */
export async function draftDetail(
  tx: PoolClient,
  deps: { readonly config: GateConfig; readonly keyring: Keyring },
  tenantId: string,
  id: DraftId,
): Promise<Record<string, unknown> | null> {
  const d = await getDraft(tx, tenantId, id);
  if (!d) return null;
  const revs = await tx.query<{
    revision_no: number;
    author_type: string;
    author_id: string;
    args_hash: string;
    created_at: Date;
  }>(
    `SELECT revision_no, author_type, author_id, args_hash, created_at FROM draft_revisions
          WHERE tenant_id = $1 AND draft_id = $2 ORDER BY revision_no`,
    [tenantId, id],
  );
  const revisions = [];
  for (const r of revs.rows) {
    revisions.push({
      revision: r.revision_no,
      author_type: r.author_type,
      author_id: r.author_id,
      args_hash: r.args_hash,
      created_at: r.created_at.toISOString(),
      args: await getRevisionArgs(tx, deps.keyring, tenantId, id, r.revision_no),
    });
  }
  const comments = [];
  for (let n = 1; n <= d.currentRevision; n++) {
    for (const m of await listComments(tx, { tenantId: tenantId, draftId: id, revisionNo: n })) {
      comments.push({
        revision: m.revisionNo,
        author_type: m.authorType,
        author_id: m.authorId,
        body: m.body,
        created_at: m.createdAt.toISOString(),
      });
    }
  }
  const tool = (await listCatalog(tx, tenantId, deps.config)).find(
    (t) => t.upstreamId === d.upstreamId && t.toolName === d.tool,
  );
  return {
    ...draftSummary(d),
    tool_fingerprint: d.toolFingerprint,
    approved_revision: d.approvedRevision,
    revisions,
    comments,
    tool_definition: tool?.definition ?? null,
    tool_status: tool ? tool.status : "missing",
    tool_changed: tool ? tool.fingerprint !== d.toolFingerprint : true,
  };
}

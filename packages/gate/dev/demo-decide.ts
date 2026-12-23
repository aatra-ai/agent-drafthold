// `pnpm demo:decide [draft_id] [approve|reject|changes] [comment]`: decides drafts on a running `pnpm demo`
// through the decision API, as the demo approver. With no arguments it lists the pending drafts.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { url, approverToken } = JSON.parse(readFileSync(resolve(import.meta.dirname, "../.demo/connect.json"), "utf8"));
const api = url.replace(/\/mcp$/, "/api");
const headers = { authorization: `Bearer ${approverToken}`, "content-type": "application/json" };
const [id, verb = "approve", ...rest] = process.argv.slice(2);

if (!id) {
  const r = await fetch(`${api}/drafts?status=pending`, { headers });
  const { drafts } = (await r.json()) as { drafts: Array<Record<string, string>> };
  if (drafts.length === 0) console.log("No pending drafts.");
  for (const d of drafts)
    console.log(`${d.draft_id}  ${String(d.tool).padEnd(24)} rule=${d.rule_id}  created ${d.created_at}`);
  process.exit(0);
}

const detail = (await (await fetch(`${api}/drafts/${id}`, { headers })).json()) as Record<string, unknown>;
if (detail.error) {
  console.log(detail);
  process.exit(1);
}
const revisions = detail.revisions as Array<{ revision: number; args: unknown }>;
console.log(`${id}  ${detail.tool}  status=${detail.status}  revision=${detail.revision}`);
console.log(`  args: ${JSON.stringify(revisions.at(-1)?.args)}`);
const decision = verb === "changes" ? "request_changes" : verb;
const body = {
  decision,
  revision: detail.revision,
  decision_id: `demo-${randomBytes(6).toString("hex")}`,
  ...(decision === "request_changes" ? { comment: rest.join(" ") || "Please change this." } : {}),
};
const r = await fetch(`${api}/drafts/${id}/decision`, { method: "POST", headers, body: JSON.stringify(body) });
console.log(`  -> ${r.status} ${JSON.stringify(await r.json())}`);
if (decision === "approve")
  console.log("  The executor runs it now; the gate terminal shows EXEC STARTED and EXEC SUCCEEDED.");

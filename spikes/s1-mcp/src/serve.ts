// Long-running gate for client tests. Auto-approves each draft after AUTO_APPROVE_MS (spike only).
import { startUpstream, callLog } from "./upstream.ts";
import { startGate, drafts, log } from "./gate.ts";
const upstream = startUpstream(4101);
const gate = await startGate(4102, upstream.url);
const ms = Number(process.env.AUTO_APPROVE_MS ?? 15000);
const seen = new Set<string>();
setInterval(async () => {
  for (const d of drafts.values()) {
    if (d.status !== "pending" || seen.has(d.id)) continue;
    seen.add(d.id);
    setTimeout(() => fetch(`${gate.base}/ui/${d.id}/approve`, { method: "POST" }).then(() => console.log(`approved ${d.id} (tier=${d.tier})`)), ms);
  }
}, 250);
let n = 0;
setInterval(() => { while (n < log.length) console.log(new Date().toISOString().slice(11, 19), log[n++]); }, 200);
console.log(`gate at ${gate.url}; upstream at ${upstream.url}; auto-approve after ${ms} ms`);
process.on("SIGTERM", () => { console.log(`upstream create_issue calls: ${callLog.filter((x) => x.tool === "create_issue").length}`); process.exit(0); });

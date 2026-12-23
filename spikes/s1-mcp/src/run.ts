// S1 check: modern client, legacy client, raw Tasks requests. Prints PASS/FAIL lines.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startUpstream, callLog } from "./upstream.ts";
import { startGate, drafts, log } from "./gate.ts";

const results: string[] = [];
const check = (name: string, ok: boolean, detail = "") => { results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`); };

const upstream = startUpstream(4101);
const gate = await startGate(4102, upstream.url);

async function asClient(label: string, opts: any) {
  const c = new Client({ name: `spike-${label}`, version: "0.0.0" }, opts);
  await c.connect(new StreamableHTTPClientTransport(new URL(gate.url)));
  const tools = (await c.listTools()).tools.map((t) => t.name);
  check(`${label}: tools/list merged`, tools.includes("up.list_issues") && tools.includes("gate.draft_status"), tools.join(","));
  const before = callLog.length;
  const r: any = await c.callTool({ name: "up.list_issues", arguments: { repo: "a/b" } });
  check(`${label}: read passes through`, callLog.length === before + 1 && /2 open issues/.test(r.content?.[0]?.text), r.content?.[0]?.text);
  const w: any = await c.callTool({ name: "up.create_issue", arguments: { repo: "a/b", title: `from ${label}` } });
  const id = w.structuredContent?.draft_id;
  check(`${label}: write becomes text-tier draft, upstream untouched`, !!id && callLog.length === before + 1 && w.structuredContent.retry_allowed === false, w.content?.[0]?.text?.slice(0, 80));
  const ap = await fetch(`${gate.base}/ui/${id}/approve`, { method: "POST" });
  check(`${label}: approve executes once`, ap.ok && callLog.filter((x) => x.tool === "create_issue").length >= 1);
  const s: any = await c.callTool({ name: "gate.draft_status", arguments: { draft_id: id } });
  check(`${label}: draft_status returns upstream result`, s.structuredContent?.status === "succeeded" && /Created issue/.test(JSON.stringify(s.structuredContent.result)), s.content?.[0]?.text?.slice(0, 80));
  await c.close();
}

try { await asClient("modern", { versionNegotiation: { mode: "auto" } }); } catch (e: any) { check("modern client", false, e.message); }
try { await asClient("legacy", {}); } catch (e: any) { check("legacy client", false, e.message); }

// Raw 2026-07-28 request declaring the Tasks extension.
const env = (caps: any) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "raw-tasks", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": caps,
});
let rid = 100;
async function raw(method: string, params: any, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(gate.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
  });
  const text = await res.text();
  const m = text.match(/^data: (.*)$/m);
  try { return { status: res.status, body: JSON.parse(m ? m[1] : text) }; } catch { return { status: res.status, body: text }; }
}
const caps = { extensions: { "io.modelcontextprotocol/tasks": {} } };
const created = await raw("tools/call", { name: "up.create_issue", arguments: { repo: "a/b", title: "via tasks" }, _meta: env(caps) }, { "mcp-name": "up.create_issue" });
const tr = created.body?.result;
check("tasks: tools/call returns resultType=task, status=working", tr?.resultType === "task" && tr?.status === "working" && !!tr?.taskId, JSON.stringify(created.body).slice(0, 300));
if (tr?.taskId) {
  const g1 = await raw("tasks/get", { taskId: tr.taskId, _meta: env(caps) }, { "mcp-name": tr.taskId });
  check("tasks: tasks/get while pending -> working", g1.body?.result?.status === "working", JSON.stringify(g1.body).slice(0, 200));
  await fetch(`${gate.base}/ui/${tr.taskId}/approve`, { method: "POST" });
  const g2 = await raw("tasks/get", { taskId: tr.taskId, _meta: env(caps) }, { "mcp-name": tr.taskId });
  check("tasks: tasks/get after approve -> completed with result", g2.body?.result?.status === "completed" && /via tasks/.test(JSON.stringify(g2.body?.result?.result)), JSON.stringify(g2.body).slice(0, 250));
}
const noTasks = await raw("tools/call", { name: "up.create_issue", arguments: { repo: "a/b", title: "no tasks cap" }, _meta: env({}) }, { "mcp-name": "up.create_issue" });
check("raw modern without tasks cap -> text tier", !!noTasks.body?.result?.structuredContent?.draft_id, JSON.stringify(noTasks.body).slice(0, 200));

console.log(results.join("\n"));
console.log("--- gate log\n" + log.join("\n"));
console.log(`--- upstream create_issue calls: ${callLog.filter((x) => x.tool === "create_issue").length}, drafts: ${drafts.size}`);
await gate.close(); await upstream.close();
process.exit(results.some((r) => r.startsWith("FAIL")) ? 1 : 0);

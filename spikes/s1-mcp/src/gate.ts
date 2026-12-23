// Spike gate: low-level Server proxying an upstream, drafting writes, three reply tiers.
import { Server, createMcpHandler, CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { z } from "zod";

const TASKS_EXT = "io.modelcontextprotocol/tasks";
type Draft = {
  id: string; tool: string; args: Record<string, unknown>; status: "pending" | "succeeded" | "rejected";
  createdAt: string; updatedAt: string; result?: any; tier: string;
};
export const drafts = new Map<string, Draft>();
export const log: string[] = [];

const b62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const newId = () => "d_" + Array.from(randomBytes(22), (b) => b62[b % 62]).join("");

export async function startGate(port: number, upstreamUrl: string) {
  const up = new Client({ name: "drafthold-spike-upstream-client", version: "0.0.0" }, { versionNegotiation: { mode: "auto" } } as any);
  await up.connect(new StreamableHTTPClientTransport(new URL(upstreamUrl)));
  const upTools = (await up.listTools()).tools;
  const base = `http://127.0.0.1:${port}`;

  const statusTool = {
    name: "gate.draft_status",
    description: "Check a draft created by the approval gate. Returns the upstream result once it has executed.",
    inputSchema: { type: "object", properties: { draft_id: { type: "string" } }, required: ["draft_id"] },
    annotations: { readOnlyHint: true },
  };

  const taskView = (d: Draft) => {
    const t: any = {
      taskId: d.id,
      status: d.status === "pending" ? "working" : "completed",
      createdAt: d.createdAt, lastUpdatedAt: d.updatedAt, ttlMs: 72 * 3600_000, pollIntervalMs: 2000,
    };
    if (d.status === "pending") t.statusMessage = `Awaiting human approval: ${base}/ui/${d.id}`;
    if (d.status === "succeeded") t.result = d.result;
    if (d.status === "rejected") t.result = { content: [{ type: "text", text: `Draft ${d.id} was rejected by a human. It was NOT executed.` }], isError: true };
    return t;
  };

  const factory = (ctx: { era: string }) => {
    const s = new Server(
      { name: "drafthold-spike", version: "0.0.0" },
      { capabilities: { tools: {}, extensions: { [TASKS_EXT]: {} } } } as any,
    );
    s.setRequestHandler("tools/list", async () => ({
      tools: [...upTools.map((t) => ({ ...t, name: `up.${t.name}` })), statusTool] as any,
    }));
    s.setRequestHandler("tools/call", async (req, c) => {
      const caps: any = (c.mcpReq.envelope as any)?.[CLIENT_CAPABILITIES_META_KEY];
      log.push(`tools/call ${req.params.name} era=${ctx.era} tasksCap=${!!caps?.extensions?.[TASKS_EXT]}`);
      if (req.params.name === "gate.draft_status") {
        const d = drafts.get(String((req.params.arguments as any)?.draft_id));
        if (!d) return { content: [{ type: "text", text: "Unknown draft id" }], isError: true };
        return {
          content: [{ type: "text", text: d.status === "succeeded" ? `Executed. Result: ${JSON.stringify(d.result.content)}` : `Draft ${d.id} is ${d.status}. NOT executed yet.` }],
          structuredContent: { draft_id: d.id, status: d.status, result: d.result ?? null },
        };
      }
      const name = req.params.name.replace(/^up\./, "");
      const tool = upTools.find((t) => t.name === name);
      if (!tool) return { content: [{ type: "text", text: `Unknown tool ${req.params.name}` }], isError: true };
      if (tool.annotations?.readOnlyHint) return (await up.callTool({ name, arguments: req.params.arguments })) as any;

      const now = new Date().toISOString();
      const d: Draft = { id: newId(), tool: name, args: (req.params.arguments ?? {}) as any, status: "pending", createdAt: now, updatedAt: now, tier: "" };
      drafts.set(d.id, d);
      if (caps?.extensions?.[TASKS_EXT]) {
        d.tier = "tasks";
        return { resultType: "task", ...taskView(d) } as any;
      }
      d.tier = "text";
      const url = `${base}/ui/${d.id}`;
      return {
        content: [{ type: "text", text: `Draft ${d.id} created. This action has NOT been executed. A human must approve it: ${url} . Check with gate.draft_status {"draft_id":"${d.id}"}. Do not retry this call.` }],
        structuredContent: { draft_id: d.id, status: "pending_approval", retry_allowed: false, approval_url: url, tool: req.params.name },
      };
    });
    const TaskParams = z.looseObject({ taskId: z.string() });
    s.setRequestHandler("tasks/get", { params: TaskParams }, async (p) => {
      log.push(`tasks/get ${p.taskId}`);
      const d = drafts.get(p.taskId);
      if (!d) throw new Error("unknown task");
      return taskView(d);
    });
    s.setRequestHandler("tasks/cancel", { params: TaskParams }, async (p) => {
      log.push(`tasks/cancel ${p.taskId}`);
      const d = drafts.get(p.taskId);
      if (d?.status === "pending") { d.status = "rejected"; d.updatedAt = new Date().toISOString(); }
      return d ? taskView(d) : {};
    });
    return s;
  };

  const mcp = createMcpHandler(factory as any, { legacy: "stateless", onerror: (e) => log.push(`onerror ${e.message}`) });
  const app = new Hono();
  app.all("/mcp", (c) => mcp.fetch(c.req.raw));
  app.get("/ui/:id", (c) => c.json(drafts.get(c.req.param("id")) ?? null));
  // Spike only: approve/reject without auth.
  app.post("/ui/:id/:decision", async (c) => {
    const d = drafts.get(c.req.param("id"));
    if (!d || d.status !== "pending") return c.json({ error: "not pending" }, 409);
    if (c.req.param("decision") === "approve") {
      d.result = await up.callTool({ name: d.tool, arguments: d.args });
      d.status = "succeeded";
    } else d.status = "rejected";
    d.updatedAt = new Date().toISOString();
    return c.json(d);
  });
  const srv = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
  return { url: `${base}/mcp`, base, close: async () => { await up.close(); await new Promise<void>((r) => srv.close(() => r())); } };
}

// Fake upstream MCP server: one read tool, one write tool, and a call log.
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { serve } from "@hono/node-server";
import { z } from "zod";

export const callLog: { tool: string; args: unknown; at: number }[] = [];

function factory() {
  const s = new McpServer({ name: "fake-upstream", version: "0.0.0" });
  s.registerTool(
    "list_issues",
    { description: "List issues in a repo", inputSchema: z.object({ repo: z.string() }), annotations: { readOnlyHint: true } },
    async ({ repo }) => {
      callLog.push({ tool: "list_issues", args: { repo }, at: Date.now() });
      return { content: [{ type: "text", text: `2 open issues in ${repo}` }], structuredContent: { count: 2 } };
    },
  );
  s.registerTool(
    "create_issue",
    {
      description: "Create an issue",
      inputSchema: z.object({ repo: z.string(), title: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ repo, title }) => {
      callLog.push({ tool: "create_issue", args: { repo, title }, at: Date.now() });
      return { content: [{ type: "text", text: `Created issue #42 "${title}" in ${repo}` }], structuredContent: { number: 42 } };
    },
  );
  return s;
}

export function startUpstream(port: number) {
  const handler = createMcpHandler(factory);
  const srv = serve({ fetch: (req: Request) => handler.fetch(req), port, hostname: "127.0.0.1" });
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

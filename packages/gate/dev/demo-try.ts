// `pnpm demo:try`: a scripted tour against a running `pnpm demo`. Connects as the demo agent with a real MCP
// client, lists the tools and makes one call of each kind, printing what the agent sees.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const { url, token } = JSON.parse(readFileSync(resolve(import.meta.dirname, "../.demo/connect.json"), "utf8"));
const run = `tour-${randomBytes(3).toString("hex")}`;
const client = new Client({ name: "demo-tour", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
await client.connect(
  new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}`, "drafthold-run-id": run } },
  }),
);

const { tools } = await client.listTools();
console.log(`\x1b[1mtools/list\x1b[0m (${tools.length}): ${tools.map((t) => t.name).join(", ")}\n`);

type Step = [string, string, Record<string, unknown> | ((last: Record<string, unknown>) => Record<string, unknown>)];
const steps: Step[] = [
  ["A read on a trusted upstream passes", "tracker__list_issues", {}],
  ["A destructive call is denied by an operator rule", "tracker__delete_repo", { confirm: true }],
  [
    "Invalid arguments are refused with a correctable error, and nothing is stored",
    "tracker__create_issue",
    { body: "no title" },
  ],
  [
    "A write with no rule falls to the default: a draft, NOT executed",
    "tracker__create_issue",
    { title: "From the tour" },
  ],
  ["The agent checks its draft", "gate_draft_status", (last) => ({ draft_id: last.draft_id })],
  [
    "Reading a web page passes, and taints the agent for the taint window (1 h)",
    "tracker__fetch_page",
    { url: "https://example.com" },
  ],
  [
    "An email after that is drafted by the taint rule",
    "tracker__send_email",
    { to: "team@example.com", subject: "Status" },
  ],
  [
    "The agent withdraws the email draft",
    "gate_withdraw_draft",
    (last) => ({ draft_id: last.draft_id, reason: "tour" }),
  ],
  ["The agent lists its drafts", "gate_list_my_drafts", { limit: 5 }],
];
let last: Record<string, unknown> = {};
for (const [what, name, args] of steps) {
  const r = await client.callTool({ name, arguments: typeof args === "function" ? args(last) : args });
  if (r.structuredContent && typeof r.structuredContent === "object")
    last = r.structuredContent as Record<string, unknown>;
  const text = (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ");
  const extra = name === "gate_list_my_drafts" ? `\n  ${JSON.stringify(r.structuredContent)}` : "";
  console.log(
    `\x1b[1m${what}\x1b[0m\n  ${name} -> ${r.isError ? "\x1b[31merror\x1b[0m" : "\x1b[32mok\x1b[0m"}: ${text}${extra}\n`,
  );
}
await client.close();
console.log(`Run id: ${run}. The gate terminal shows the audited decisions.`);

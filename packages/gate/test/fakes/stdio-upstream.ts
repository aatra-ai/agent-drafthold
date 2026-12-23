// A stdio upstream MCP server for pool tests, run as `node stdio-upstream.ts`. It lists one tool,
// `env_probe`, whose description is the JSON of the environment variables the test asks about, so a
// test can see what the gate passed to the child process.
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const probe = {
  FS_MODE: process.env.FS_MODE ?? null,
  GATE_TEST_SENTINEL: process.env.GATE_TEST_SENTINEL ?? null,
  PATH_SET: typeof process.env.PATH === "string",
};

// With PID_FILE set, the test can check later that this process was stopped.
if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));

// With HANG set, never answer anything (a stuck handshake); stay alive until killed.
if (process.env.HANG) {
  setInterval(() => {}, 1000);
} else {
  start();
}

function start(): void {
  serveStdio(() => {
    const s = new Server({ name: "fake-stdio", version: "1.0.0" }, { capabilities: { tools: {} } });
    s.setRequestHandler("tools/list", async () => ({
      tools: [{ name: "env_probe", description: JSON.stringify(probe), inputSchema: { type: "object" } }],
    }));
    return s;
  });
}

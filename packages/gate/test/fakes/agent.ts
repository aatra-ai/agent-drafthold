// A connected MCP client acting as an agent, for tests outside this package (the release gate).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/** Connects to a gate's `/mcp` with a bearer token. */
export async function connectAgent(gateOrigin: string, token: string): Promise<Client> {
  const c = new Client({ name: "release-gate", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${gateOrigin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return c;
}

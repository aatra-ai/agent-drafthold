// The release this process runs, read once from the package: the CLI, telemetry, and the name the gate gives
// itself to MCP clients and upstreams all report the same one.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function read(): string {
  try {
    const p = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")) as {
      version?: string;
    };
    return p.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION = read();

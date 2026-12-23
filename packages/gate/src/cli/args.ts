// Argument parsing for `drafthold` (M15 D1): `node:util` parseArgs, strict, no new dependency.
import { parseArgs } from "node:util";

/** A parsed command. */
export type Command =
  | { readonly cmd: "serve" | "worker" | "all" | "start"; readonly config?: string }
  | { readonly cmd: "migrate"; readonly config?: string; readonly databaseUrl?: string; readonly status: boolean }
  | { readonly cmd: "tenant-add"; readonly config?: string; readonly id: string; readonly name?: string }
  | { readonly cmd: "tenant-list"; readonly config?: string }
  | { readonly cmd: "token"; readonly kind: "agent" | "approver" }
  | { readonly cmd: "config-check"; readonly config?: string }
  | { readonly cmd: "audit-export"; readonly config?: string; readonly tenant: string; readonly out?: string }
  | { readonly cmd: "audit-verify"; readonly config?: string; readonly tenant?: string; readonly file?: string }
  | {
      readonly cmd: "snapshot";
      readonly config?: string;
      readonly tenant: string;
      readonly upstream?: string;
      readonly out?: string;
    }
  | { readonly cmd: "diff"; readonly config?: string; readonly tenant: string; readonly snapshot: string }
  | { readonly cmd: "restart"; readonly config?: string; readonly tenant: string; readonly draftId: string }
  | { readonly cmd: "demo-upstream"; readonly port: number; readonly host: string }
  | { readonly cmd: "help" }
  | { readonly cmd: "version" };

/** A usage error: the message says what is wrong; the exit code is 2. */
export interface UsageError {
  readonly usage: string;
}

/** The help text. */
export const HELP = `drafthold: a gate that holds an agent's risky MCP calls for a person to approve.

Usage: drafthold <command> [options]

Run the gate
  serve                    MCP, the approval UI and the API (no executor)
  worker                   the executor, sweeps, reconciler and notifications (no HTTP)
  all                      serve and worker in one process (local and small setups)
  start                    the role named by "roles" in the config

Set up
  migrate [--status]       apply database migrations (as the database owner)
  tenant add <id> [--name <name>]
  tenant list              the config's tenants, and whether each exists in the database
  token agent|approver     print a new token once, with the hash for the config
  config check             validate the config; prints error paths, never values

Check
  audit export --tenant <t> [--out <file>]     JSONL with the chain proof
  audit verify --tenant <t> | --file <file>    check the live chain or an export
  snapshot --tenant <t> [--upstream <u>] [--out <file>]
  diff --tenant <t> --snapshot <file>          exit 1 if the live tools differ
  restart <draft-id> --tenant <t>              re-run an approved draft that never dispatched

Other
  demo-upstream [--port 8091] [--host 127.0.0.1]   a demo MCP server (an issue tracker) for trying the gate
  help, version

Options
  --config <file>   default: $DRAFTHOLD_CONFIG, then ./drafthold.yaml
`;

const COMMON = { config: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

function parse<T extends Record<string, { type: "string" | "boolean"; short?: string }>>(
  args: readonly string[],
  options: T,
  positionals = 0,
): { values: Record<string, string | boolean | undefined>; positionals: string[] } | UsageError {
  try {
    const r = parseArgs({ args: [...args], options: { ...COMMON, ...options }, allowPositionals: true, strict: true });
    if (r.positionals.length > positionals) return { usage: `Unexpected argument: ${r.positionals[positionals]}` };
    return { values: r.values as Record<string, string | boolean | undefined>, positionals: r.positionals };
  } catch (e) {
    return { usage: (e as Error).message.split("\n")[0] ?? "Invalid arguments" };
  }
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const opt = <K extends string>(k: K, v: string | undefined): { [P in K]?: string } =>
  (v === undefined ? {} : { [k]: v }) as { [P in K]?: string };

/** Parses `drafthold` arguments (without the node and script paths). */
export function parseCli(argv: readonly string[]): Command | UsageError {
  const [first, second, ...rest] = argv;
  if (!first || first === "help" || first === "--help" || first === "-h") return { cmd: "help" };
  if (first === "version" || first === "--version") return { cmd: "version" };
  // --help anywhere shows help and runs nothing (review M15: "migrate --help" must not migrate).
  if (argv.includes("--help") || argv.includes("-h")) return { cmd: "help" };
  const need = (what: string): UsageError => ({ usage: `Missing ${what}` });

  switch (first) {
    case "serve":
    case "worker":
    case "all":
    case "start": {
      const p = parse(argv.slice(1), {});
      if ("usage" in p) return p;
      return { cmd: first, ...opt("config", str(p.values.config)) };
    }
    case "migrate": {
      const p = parse(argv.slice(1), { status: { type: "boolean" }, "database-url": { type: "string" } });
      if ("usage" in p) return p;
      return {
        cmd: "migrate",
        status: p.values.status === true,
        ...opt("config", str(p.values.config)),
        ...opt("databaseUrl", str(p.values["database-url"])),
      };
    }
    case "tenant": {
      if (second === "add") {
        const p = parse(rest, { name: { type: "string" } }, 1);
        if ("usage" in p) return p;
        const id = p.positionals[0];
        if (!id) return need("tenant id: drafthold tenant add <id>");
        return { cmd: "tenant-add", id, ...opt("name", str(p.values.name)), ...opt("config", str(p.values.config)) };
      }
      if (second === "list") {
        const p = parse(rest, {});
        if ("usage" in p) return p;
        return { cmd: "tenant-list", ...opt("config", str(p.values.config)) };
      }
      return { usage: "Use: drafthold tenant add <id> | drafthold tenant list" };
    }
    case "token": {
      if (second !== "agent" && second !== "approver")
        return { usage: "Use: drafthold token agent | drafthold token approver" };
      const p = parse(rest, {});
      if ("usage" in p) return p;
      return { cmd: "token", kind: second };
    }
    case "config": {
      if (second !== "check") return { usage: "Use: drafthold config check [--config <file>]" };
      const p = parse(rest, {});
      if ("usage" in p) return p;
      return { cmd: "config-check", ...opt("config", str(p.values.config)) };
    }
    case "audit": {
      const p = parse(rest, { tenant: { type: "string" }, out: { type: "string" }, file: { type: "string" } });
      if ("usage" in p) return p;
      const tenant = str(p.values.tenant);
      if (second === "export") {
        if (!tenant) return need("--tenant <id>");
        return {
          cmd: "audit-export",
          tenant,
          ...opt("out", str(p.values.out)),
          ...opt("config", str(p.values.config)),
        };
      }
      if (second === "verify") {
        const file = str(p.values.file);
        if (!tenant && !file) return need("--tenant <id> or --file <export>");
        if (tenant && file) return { usage: "Use --tenant or --file, not both" };
        return {
          cmd: "audit-verify",
          ...opt("tenant", tenant),
          ...opt("file", file),
          ...opt("config", str(p.values.config)),
        };
      }
      return { usage: "Use: drafthold audit export | drafthold audit verify" };
    }
    case "snapshot": {
      const p = parse(argv.slice(1), {
        tenant: { type: "string" },
        upstream: { type: "string" },
        out: { type: "string" },
      });
      if ("usage" in p) return p;
      const tenant = str(p.values.tenant);
      if (!tenant) return need("--tenant <id>");
      return {
        cmd: "snapshot",
        tenant,
        ...opt("upstream", str(p.values.upstream)),
        ...opt("out", str(p.values.out)),
        ...opt("config", str(p.values.config)),
      };
    }
    case "diff": {
      const p = parse(argv.slice(1), { tenant: { type: "string" }, snapshot: { type: "string" } });
      if ("usage" in p) return p;
      const tenant = str(p.values.tenant);
      const snapshot = str(p.values.snapshot);
      if (!tenant) return need("--tenant <id>");
      if (!snapshot) return need("--snapshot <file>");
      return { cmd: "diff", tenant, snapshot, ...opt("config", str(p.values.config)) };
    }
    case "restart": {
      const p = parse(argv.slice(1), { tenant: { type: "string" } }, 1);
      if ("usage" in p) return p;
      const draftId = p.positionals[0];
      const tenant = str(p.values.tenant);
      if (!draftId) return need("draft id: drafthold restart <draft-id> --tenant <id>");
      if (!tenant) return need("--tenant <id>");
      return { cmd: "restart", draftId, tenant, ...opt("config", str(p.values.config)) };
    }
    case "demo-upstream": {
      const p = parse(argv.slice(1), { port: { type: "string" }, host: { type: "string" } });
      if ("usage" in p) return p;
      const port = Number(str(p.values.port) ?? "8091");
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return { usage: "--port must be 1 to 65535" };
      return { cmd: "demo-upstream", port, host: str(p.values.host) ?? "127.0.0.1" };
    }
    default:
      return { usage: `Unknown command: ${first}. Run "drafthold help".` };
  }
}

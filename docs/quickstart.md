# Quickstart

Run Drafthold on your computer, connect an agent and approve your first held call. It takes about five minutes. You need Docker (with Compose) and `openssl`.

Drafthold sits between an AI agent and its tools. Reads go through, and writes wait for you. This quickstart comes with a small demo issue tracker, so you need no accounts and nothing real can change.

## 1. Create your secrets

```sh
git clone https://github.com/aatra-ai/agent-drafthold && cd agent-drafthold
deploy/quickstart.sh
```

The script writes the settings to `deploy/.env` and prints two tokens, **once**:

| Token | Starts with | Who uses it |
|---|---|---|
| Agent token | `dh_` | Your agent, to make calls |
| Approver token | `dha_` | You, to sign in and approve |

Save both. Do not give the approver token to the agent: with it, the agent could approve its own calls.

Lost a token? Start over. This deletes the drafts and the history:

```sh
docker compose -f deploy/docker-compose.yml down -v
rm deploy/.env
deploy/quickstart.sh
```

## 2. Start it

```sh
docker compose -f deploy/docker-compose.yml up --build
```

The first start builds the image and takes a few minutes. It is ready when the log shows `"msg":"ready"` for the role `all`. Leave it running and open a second terminal.

## 3. Connect an agent

With Claude Code:

```sh
claude mcp add --transport http drafthold http://localhost:8080/mcp \
  --header "Authorization: Bearer <agent token>"
```

Then start a new Claude Code session in the same folder.

Any other MCP client that speaks Streamable HTTP works the same way: use the address `http://localhost:8080/mcp`, and send the agent token in the `Authorization` header.

## 4. Try it

Ask your agent these three things:

| Ask | What happens |
|---|---|
| "List the issues in the tracker" | **It passes.** Reads are allowed |
| "Create an issue called Hello" | **It is held.** The agent gets a draft id and a link, and is told that the call has not run |
| "Delete the repository" | **It is refused.** The agent is told why |

Now open <http://localhost:8080/ui>, sign in with the approver token and open the draft. You can approve it, edit it and then approve, ask the agent for changes, or reject it. After you approve, the page shows what the tool returned.

Use `localhost` in the address, not `127.0.0.1`. Drafthold refuses other names.

These rules come from `deploy/drafthold.yaml`. It is short, so have a look.

## 5. Use your own tools

You have seen how it works. Next: [Put your own tool behind Drafthold](your-own-tool.md).

To stop: press Ctrl+C, or run `docker compose -f deploy/docker-compose.yml down`.

## Running it for real

One image runs in three roles:

| Command | What it runs |
|---|---|
| `drafthold serve` | MCP, the approval UI and the API. Scale it for traffic |
| `drafthold worker` | The executor, the sweeps, the reconciler and notifications. No HTTP. Scale it for throughput |
| `drafthold all` | Both in one process (the quickstart uses this) |

`serve` wakes a worker through Postgres as soon as something is approved; a worker's sweep also finds anything it missed. Give each worker a stable `worker.executor_id` so it recovers its own unfinished work after a restart.

Other commands:

| Command | Use |
|---|---|
| `drafthold migrate` | Apply database migrations (run as the database owner, before starting a new version) |
| `drafthold tenant add <id>` | Create a tenant |
| `drafthold token agent` / `token approver` | Make a token and print its hash for the config |
| `drafthold config check` | Validate the config without starting anything |
| `drafthold audit export --tenant <t>` / `audit verify --file <f>` | Export the audit log with its chain proof, and check an export offline |
| `drafthold snapshot --tenant <t> --out tools.json` / `diff --tenant <t> --snapshot tools.json` | Record the upstream tools and fail CI when they change |
| `drafthold restart <draft-id> --tenant <t>` | Re-run an approved draft that never started. It refuses anything that may have run: use the reconcile queue for those |

Health checks: `GET /healthz` (the process is up) and `GET /readyz` (the database answers). The gate refuses to start while a migration is pending.

Database logins: run `drafthold migrate` as the database owner, and run the gate as an ordinary login that is a member of the `gate_app` role, not a superuser (a superuser skips row-level security, which keeps tenants apart). The compose file does this: see `deploy/initdb`.

Telemetry: set `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://otel-collector:4318`) and the gate exports traces and metrics over OTLP/HTTP; without it nothing is exported. Each held call is its own trace, and the approval and execution traces link back to it. Arguments and results are never put on spans unless you set `observability.capture` to `redacted` or `full` in the config.


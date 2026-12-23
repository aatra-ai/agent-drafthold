# Put your own tool behind Drafthold

This guide takes a tool your agent uses today and puts Drafthold in front of it. You do not need to know Drafthold first. It takes about 20 minutes.

- [What Drafthold is for](#what-drafthold-is-for)
- [Before you start](#before-you-start)
- [Step 1: choose what to hold](#step-1-choose-what-to-hold)
- [Step 2: add your tool](#step-2-add-your-tool)
- [Step 3: write the policy](#step-3-write-the-policy)
- [Step 4: connect Claude Code](#step-4-connect-claude-code)
- [Step 5: make it the only route](#step-5-make-it-the-only-route)
- [Step 6: check that it works](#step-6-check-that-it-works)
- [Tools that need an OAuth sign-in](#tools-that-need-an-oauth-sign-in)
- [Get told about new drafts](#get-told-about-new-drafts)
- [Common problems](#common-problems)
- [Recipes](#recipes)

## What Drafthold is for

Agents use tools through **MCP servers**. An MCP server is a small program that offers a list of tools, such as `list_issues` or `send_email`.

Normally the agent talks to the MCP server directly, and every call runs at once. With Drafthold in between, each call is checked against your rules first:

```
agent  ->  Drafthold  ->  your MCP server
             |
             +-- pass:   runs now
             +-- hold:   becomes a draft and waits for you
             +-- refuse: never runs, and the agent is told why
```

Use it when an agent should do real work in a system where a mistake is hard to undo: sending messages, changing records, moving money, editing production.

You do not need it for tools that only read, or for work you can easily undo.

Three words used below:

| Word | Meaning |
|---|---|
| **Upstream** | An MCP server behind Drafthold |
| **Policy** | Your list of rules: which calls pass, which are held, which are refused |
| **Draft** | A held call. It has not run |

## Before you start

Follow the [Quickstart](quickstart.md) once, so that Drafthold runs on your computer with its demo issue tracker. Keep the two tokens it prints.

The commands below use two Compose files: the one in the repository, and a small one of your own called `deploy/my-tools.yml`. Create yours now:

```yaml
# deploy/my-tools.yml
services:
  gate: {}
```

Then tell Docker to use both, from the repository's folder:

```sh
export COMPOSE_FILE=deploy/docker-compose.yml:deploy/my-tools.yml
```

This lasts until you close the terminal. In a new terminal, run it again.

## Step 1: choose what to hold

List the tools your MCP server has. Its documentation has a list, or ask your agent "which tools do you have from this server?". Put each tool in one of three groups:

| Ask yourself | If yes | Action in the policy |
|---|---|---|
| Does it only read, and may the agent see everything it returns? | Let it pass | `auto` |
| Does it change, send, create or pay for something? | Hold it | `draft` |
| Would I never approve it from an agent? | Refuse it | `deny` |

If you are not sure, hold it. That is also what happens to a call no rule covers.

Do not hold reads without a reason. If people have to approve everything, they stop reading what they approve.

## Step 2: add your tool

Add the server to the `upstreams` list in `deploy/drafthold.yaml`. There are two kinds of server.

Two fields matter for both:

- **`id`** is a short name you choose. It becomes the start of every tool name: `send_email` on the upstream `mail` becomes `mail__send_email`. **Do not reuse an id for a different server.** See [Common problems](#my-tools-disappeared-after-i-changed-the-upstream).
- **`trust`** says whether Drafthold may believe what the server says about its own tools, such as "this tool only reads". Use `trusted` for a server you run or whose maker you trust. Leave it out, or use `untrusted`, for the rest. If you change it to `trusted` later, you accept each of its tools again.

### A server on the web (HTTP)

Use this when your MCP server has a web address.

1. Put its access token in `deploy/.env`. This file is not committed to git.

   ```sh
   echo 'TRACKER_TOKEN=paste-the-token-here' >> deploy/.env
   ```

2. Pass it to Drafthold in `deploy/my-tools.yml`. Both services read the config, so both need it.

   ```yaml
   # deploy/my-tools.yml
   services:
     tenant:
       environment: { TRACKER_TOKEN: "${TRACKER_TOKEN:?add it to deploy/.env}" }
     gate:
       environment: { TRACKER_TOKEN: "${TRACKER_TOKEN:?add it to deploy/.env}" }
   ```

3. Add the server to `upstreams` in `deploy/drafthold.yaml`:

   ```yaml
   upstreams:
     - id: issues
       tenant: demo
       transport: http
       url: https://tracker.example.com/mcp
       auth: { mode: service_token, token: "${TRACKER_TOKEN}" }
       trust: trusted
   ```

Drafthold sends the token as `Authorization: Bearer <token>`. If the server needs no token, use `auth: { mode: none }` and skip steps 1 and 2.

**Is the server running on your own computer?** Inside Docker, `localhost` means the container. Use `http://host.docker.internal:<port>/mcp` on Docker Desktop. This works only with `auth: { mode: none }`: Drafthold does not send a token over plain `http` to another host.

### A server that runs as a program (stdio)

Use this when you normally start your MCP server with a command such as `npx some-server`. Drafthold starts it for you, inside its own container.

The container has Node.js but not `npm` or `npx`, so install the server into a folder first. This example uses the filesystem server from the MCP project, which needs no account:

```sh
mkdir -p deploy/servers deploy/shared
docker run --rm -v "$PWD/deploy/servers:/servers" -w /servers node:24-alpine \
  npm install @modelcontextprotocol/server-filesystem@2.4.1
```

Give Drafthold both folders in `deploy/my-tools.yml`:

```yaml
# deploy/my-tools.yml
services:
  gate:
    volumes:
      - ./servers:/servers:ro
      - ./shared:/shared
```

Add the server to `upstreams` in `deploy/drafthold.yaml`:

```yaml
upstreams:
  - id: files
    tenant: demo
    transport: stdio
    command: node
    args: [/servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js, /shared]
    auth: { mode: none }
    trust: trusted
```

If your server needs a key, add it with `env`, for example `env: { API_KEY: "${MY_API_KEY}" }`, and pass `MY_API_KEY` to both services as in the HTTP steps. The server gets only the variables you list there, plus a few basic ones such as `PATH`.

Servers that need Python or another language do not run in this image. Run them as an HTTP server, or [run Drafthold without Docker](how-to-run.md#6-running-for-real).

## Step 3: write the policy

Rules go under `policies` in the same file. Drafthold reads them from top to bottom, and **the first rule that matches decides**. So put `deny` rules first, then the calls that pass. You do not need a rule for calls to hold.

This is a complete `deploy/drafthold.yaml` for the filesystem example. It replaces the demo tracker:

```yaml
server:
  public_url: ${PUBLIC_URL}
  listen: 0.0.0.0:8080
database_url: ${DATABASE_URL}
worker:
  executor_id: gate-1

agents:
  - { id: claude, tenant: demo, auth: { kind: bearer, token_hash: "${AGENT_TOKEN_HASH}" } }
approvers:
  - { id: you, tenant: demo, name: You, auth: { kind: bearer, token_hash: "${APPROVER_TOKEN_HASH}" } }

upstreams:
  - id: files
    tenant: demo
    transport: stdio
    command: node
    args: [/servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js, /shared]
    auth: { mode: none }
    trust: trusted

policies:
  - id: no-moves
    match: { tool: files__move_file }
    action: deny
    reason: Agents may not move or rename files
  - id: reads-pass
    match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
    action: auto
  # Everything else, such as writing a file, is held for you.
```

Every condition inside one `match` must be true. The most useful ones:

| Condition | Matches |
|---|---|
| `tool: files__write_file` | One tool. `*` stands for any text: `files__delete_*` |
| `upstream: files` | Every tool on one server |
| `annotations: { readOnlyHint: true }` | Tools the server marks as read-only. For `auto`, this works only on a `trusted` server |
| `args: amount > 500` | The value of an argument. Also `==`, `!=`, `<`, `in` and `matches` |

If your server does not mark its read-only tools, name them:

```yaml
policies:
  - id: file-reads-pass
    match: { tool: files__read_* }
    action: auto
```

If a rule tests an argument the call does not have, Drafthold takes the careful side. A `deny` rule refuses the call, and an `auto` rule does not let it pass.

Now check the file. Nothing starts, and mistakes are shown with their place in the file:

```sh
docker compose run --rm --no-deps gate config check
```

Start Drafthold with the new config. Use the same command after every change to the config, to `deploy/.env` or to `deploy/my-tools.yml`:

```sh
docker compose up -d --force-recreate gate
```

Check that it could reach your server. If this prints a line with `upstream listing failed`, see [Common problems](#my-tool-is-missing):

```sh
docker compose logs gate | grep -i upstream
```

## Step 4: connect Claude Code

Use the **agent token** from the quickstart, never the approver token:

```sh
claude mcp add --transport http --scope user drafthold http://localhost:8080/mcp \
  --header "Authorization: Bearer <agent token>"
```

`--scope user` makes it available in all your projects. Without it, only the current folder has it.

If you already added it during the quickstart, you are done. New tools appear when you start a new Claude Code session.

Any other MCP client works the same way, if it speaks Streamable HTTP and can send a header. Use the same address and header.

Optional: Drafthold comes with a short skill that teaches Claude what a draft is and how to answer your comments. To install it:

```sh
mkdir -p ~/.claude/skills
cp -r packages/gate/skills/agent-drafthold ~/.claude/skills/
```

## Step 5: make it the only route

This is the step that protects you. Drafthold sees only the calls that go through it. If the agent still has the old connection, it can use that one, and nothing is held.

1. **Remove the direct connection.** List what Claude Code has, then remove the entry for your tool:

   ```sh
   claude mcp list
   claude mcp remove <name>
   ```

   Look in the project's `.mcp.json` file too, and in the connectors of your claude.ai account.

2. **Remove other ways in.** Can the agent run a command-line tool that is signed in to the same system? Is there an API key in its environment or in a file it can read? Remove them, or use an account without that access.

3. **Keep Drafthold's own secrets away from the agent.** The agent must not be able to read the approver token or `deploy/.env`, which holds your tools' tokens. An agent that can run commands as you, on the same computer, can read your files and control Docker. That is fine for trying things out. For real use, run Drafthold on another machine or under another user account. See [How to run](how-to-run.md#6-running-for-real).

4. **Limit the token you gave Drafthold.** Give it only the access the agent's work needs. Then a wrong rule can do less harm.

In the filesystem example the agent still has its own file tools, so that example shows how Drafthold works but does not protect the folder.

## Step 6: check that it works

Start a new agent session and try one call of each kind:

| Ask the agent to | You should see |
|---|---|
| "Use drafthold to list the files in /shared" | The list. It ran at once |
| "Use drafthold to write hello to /shared/hello.txt" | A draft id, and that the call has **not** run. `deploy/shared` is still empty |
| "Use drafthold to rename /shared/hello.txt" | A refusal with your reason |

Then open <http://localhost:8080/ui> and sign in with the approver token. Open the draft and choose:

- **Approve**: the call is sent as shown.
- **Edit, then approve**: you correct the values first.
- **Request changes**: the agent gets your comment and can send a new version.
- **Reject**: it never runs.

Approve it. The page shows what the tool returned, and `deploy/shared/hello.txt` now exists.

Last, ask the agent to do a write **without** mentioning Drafthold. If it runs at once, there is still another route. Go back to step 5.

## Tools that need an OAuth sign-in

Some hosted MCP servers, such as those of accounting or CRM services, let you in only through a sign-in page (OAuth). An approver signs in once, and Drafthold keeps the sign-in fresh. The agent never sees it.

This needs v0.2.0 or newer.

1. Add the server with `mode: oauth`, and name the access you want in `scopes`. The service's documentation lists its scopes. Ask for as little as the agent's work needs:

   ```yaml
   upstreams:
     - id: books
       tenant: demo
       transport: http
       url: https://books.example.com/mcp
       trust: trusted
       auth: { mode: oauth, scopes: [invoices.read, invoices.create] }

   policies:
     - id: no-deletes
       match: { tool: books__delete_* }
       action: deny
       reason: Agents may not delete records
     - id: reads-pass
       match: { annotations: { readOnlyHint: true }, upstream_trust: trusted }
       action: auto
     # Everything else, such as creating an invoice, is held for you.
   ```

2. Restart Drafthold, open <http://localhost:8080/ui/connections> and press **Connect** next to `books`.
3. Drafthold shows the address you are about to sign in at. Check it, continue, and sign in with the account the agent's calls should use.
4. You come back to the Connections page, which now says **Connected**. Start a new agent session to see the tools.

**If the service asks you to register an app first,** register one there. Use this as its redirect address, with your own `public_url` in front: `http://localhost:8080/ui/connections/callback`. Then add what the service gives you, with the secret passed to both services as in the HTTP steps:

```yaml
upstreams:
  - id: books
    tenant: demo
    transport: http
    url: https://books.example.com/mcp
    trust: trusted
    auth:
      mode: oauth
      scopes: [invoices.read, invoices.create]
      client: { id: my-app-id, secret: "${BOOKS_CLIENT_SECRET}" }
```

Good to know:

- **All agents of a tenant share the sign-in.** Every approved call runs as the account that was used to connect.
- **Connecting again cancels approvals that have not run yet,** because you approved them for the earlier account. Drafts still waiting for you stay.
- **When a sign-in ends,** for example because someone withdrew the access, calls do not run, the page says **Connect again**, and you get a message if you have set one up below.
- **Disconnect** deletes Drafthold's copy of the sign-in. To withdraw the access itself, use the settings of the account you signed in with.

## Get told about new drafts

You can have an email sent when a call is held. Add this to `deploy/drafthold.yaml`, and pass `SMTP_URL` to both services as in the HTTP steps:

```yaml
notify:
  - tenant: demo
    approver_email:
      smtp_url: ${SMTP_URL}
      from: drafthold@example.com
      to: [you@example.com]
```

`approver_webhook: { url: ..., secret: ... }` sends a signed web request instead. The secret must have at least 32 characters.

A draft waits 72 hours for a decision, then expires and never runs. To change that:

```yaml
drafts:
  decide_by_seconds: 86400 # one day
```

## Common problems

### I cannot connect a server that needs a sign-in

- **"does not let the gate register itself":** register an app with the service and add `client`, as described [above](#tools-that-need-an-oauth-sign-in).
- **The service says the redirect address is wrong:** it must be exactly your `public_url` followed by `/ui/connections/callback`.
- **"This sign-in has expired or was already used":** a sign-in must be finished within 10 minutes, by the approver who started it. Press Connect again.
- **The sign-in page says the app or client is unknown:** the service has forgotten Drafthold's registration. Press Disconnect, then Connect.
- **"is not a public address":** the server's sign-in page is on a private network. If that is right for your setup, add `allow_private_network: true` next to `scopes`.

### My tool is missing

Run `docker compose logs gate | grep -i upstream`. If it says `upstream listing failed`, Drafthold could not reach the server:

- **HTTP:** check the address and the token. For a server on your own computer, use `host.docker.internal`, not `localhost`.
- **stdio:** Drafthold does not show the program's own error messages. Run it by hand to see them. For the example: `docker compose run --rm --no-deps --entrypoint node gate /servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js /shared`. If it waits without an error, it works. Press Ctrl+C.

If the log is clean, start a new agent session. Clients often read the list of tools only once.

### My tools disappeared after I changed the upstream

When a tool's definition changes, or you point an id at a different server, or you change `trust` to `trusted`, Drafthold hides the affected tools and refuses their calls. This stops a changed tool from using rules you wrote for the old one.

Open **Changed tools** at <http://localhost:8080/ui/tools>. It shows what is different since the tool was last accepted. Press **Accept** if you agree with it, and agents can use the tool again. The menu shows this page only when something waits there.

### Everything is held, even reads

The server probably does not mark its tools as read-only, or its `trust` is not `trusted`. Add a rule that names the read tools, as in step 3.

### `config check` says a variable is not set

A `${NAME}` in the config has no value. Add it to `deploy/.env` **and** to both services in `deploy/my-tools.yml`.

### `environment substitution is not allowed in policies`

Write the value itself in the rule. Rules are stored in the audit log, so they may not contain variables.

### `Invalid Host`, or the sign-in page refuses me

Use `http://localhost:8080`, not `http://127.0.0.1:8080`.

### The agent says 401 or cannot connect

The agent token is wrong, or you used the approver token. Agent tokens start with `dh_`, approver tokens with `dha_`. If you lost them, see the [Quickstart](quickstart.md#1-create-your-secrets).

### A draft says "Outcome unknown"

The call was sent, but the answer was lost. It may have run. Check in the tool itself, then record what you found on the draft's page. Drafthold does not send it again unless you say so, or unless you set up an automatic check for that tool.

More answers are in [How to run, troubleshooting](how-to-run.md#10-troubleshooting).

## Recipes

Each recipe has a complete config you can copy:

- [Issue tracker and code host](recipes/issue-tracker.md)
- [Email or chat](recipes/email.md)
- [Invoicing and refunds](recipes/invoicing.md)
- [Database or admin tool](recipes/database.md)

For every setting, see the [configuration reference](how-to-run.md#7-configuration-reference-short).

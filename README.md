<p align="center"><img src="docs/images/logo.svg" width="72" alt="Drafthold logo: a letter D held by a wing"></p>

<h1 align="center">Drafthold</h1>

<p align="center"><b>Let your AI agent work. You approve what it changes.</b><br>
An open-source, self-hosted gate between an AI agent and its tools. Reads go through. Writes wait until a person approves them.</p>

<p align="center">
  <a href="https://drafthold.com">Website</a> ·
  <a href="docs/quickstart.md">Quickstart</a> ·
  <a href="docs/your-own-tool.md">Use your own tools</a> ·
  <a href="docs/README.md">All guides</a> ·
  <a href="https://github.com/aatra-ai/agent-drafthold/releases">Releases</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/src/img/draft-dark.webp">
    <img src="site/src/img/draft-light.webp" width="860" alt="The approval page: an email the agent wants to send, with the buttons Approve, Edit then approve, Request changes and Reject">
  </picture>
</p>

## What it does

Agents reach tools such as your issue tracker, email or billing system over MCP (the Model Context Protocol). Point the agent at Drafthold instead, and Drafthold talks to the tool:

| The agent wants to | What Drafthold does |
|---|---|
| List issues | Passes the call to the tool and returns the answer |
| Send an email | Holds it as a **draft**. The agent gets a draft id and carries on. You approve, edit, ask for changes or reject |
| Delete a repository | Refuses, and tells the agent why |

You write those rules in one YAML file. A call that no rule covers is held.

An approved call is sent to the tool **at most once**. If Drafthold cannot tell whether a call went through, for example after a crash, it says so and asks you. It does not send it again blindly.

## Try it in five minutes

You need Docker (with Compose) and `openssl`. The example comes with its own small issue tracker, so you need no accounts.

```sh
git clone https://github.com/aatra-ai/agent-drafthold && cd agent-drafthold
deploy/quickstart.sh                                    # prints two tokens, once
docker compose -f deploy/docker-compose.yml up --build  # starts everything
```

Give the **agent token** to your agent:

```sh
claude mcp add --transport http drafthold http://localhost:8080/mcp \
  --header "Authorization: Bearer <agent token>"
```

Ask it to create an issue. Then open <http://localhost:8080/ui>, sign in with the **approver token** and approve the draft.

## Guides

| You want to | Read |
|---|---|
| Follow the steps above with more explanation | [Quickstart](docs/quickstart.md) |
| Use it with your own tools | [Put your own tool behind Drafthold](docs/your-own-tool.md) |
| Copy the rules for a real case | [Email](docs/recipes/email.md), [invoicing](docs/recipes/invoicing.md), [issues and code](docs/recipes/issue-tracker.md), [database](docs/recipes/database.md) |
| Open it from your phone or share it with a team | [Run it on your own domain](docs/own-domain.md) |
| Run it in production, or look something up | [How to run](docs/how-to-run.md) |

## What it does not do

- **It only protects tools that go through it.** If the agent has another way to the same tool, such as a second connector, a command-line client or an API key, Drafthold does not see those calls.
- **It does not keep your tokens for you.** Keep the approver token away from the agent. An agent that has it can approve its own calls.
- **One approver decides.** You cannot yet require two people for one action.
- **It does not judge content.** Rules match tool names, tool properties and argument values. No AI model decides anything.
- **One sign-in per tool server.** Agents share the account an approver connected. It cannot yet act as each user.

## Help and contributing

- Something is wrong, or you miss something: [open an issue](https://github.com/aatra-ai/agent-drafthold/issues/new/choose).
- You found a security problem: please [report it privately](SECURITY.md).
- You want to change the code: read [CONTRIBUTING.md](CONTRIBUTING.md).

Drafthold is an early release. Start with something small, and tell us what breaks.

---

<p align="center">Proudly built by <a href="https://aatra.ai"><b>Aatra</b></a> for the community · <a href="LICENSE">MIT license</a></p>

# Run it on your own domain

The [quickstart](quickstart.md) runs on `localhost`. To approve from your phone, or to share Drafthold with a team, put it on a server with its own name and HTTPS.

You need a server with Docker, and a domain name that points to it. The examples use `gate.example.com`.

## 1. Set the public address

After `deploy/quickstart.sh`, change this line in `deploy/.env`:

```sh
PUBLIC_URL=https://gate.example.com
```

Drafthold uses this address in approval links, and it refuses requests for any other name. Then start it:

```sh
docker compose -f deploy/docker-compose.yml up --build -d
```

Drafthold listens only on the server itself (`127.0.0.1:8080`). The web server in the next step is what people reach.

## 2. Put a web server in front

[Caddy](https://caddyserver.com) gets the HTTPS certificate by itself. This is the whole `Caddyfile`:

```
gate.example.com {
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
```

With another web server, check these three points:

| Point | Why |
|---|---|
| Pass the `Host` header unchanged | Drafthold answers `Invalid Host` otherwise. Caddy does this by default; in nginx add `proxy_set_header Host $host;` |
| Do not buffer responses | Answers to the agent can be streamed. In nginx: `proxy_buffering off;` |
| Pass the whole site, not only `/mcp` and `/ui` | Agents that sign in with OAuth look for `/.well-known/oauth-protected-resource/mcp` at the top of the domain (RFC 9728) |

## 3. Connect and check

- Open `https://gate.example.com/readyz`. It answers when the gate and its database are up.
- Open `https://gate.example.com/ui` on your phone and sign in with the approver token.
- Connect the agent to `https://gate.example.com/mcp` with the agent token.

## Before you use it for real work

- Run the agent on a different machine than Drafthold, so it cannot read the approver token.
- Back up the Postgres database. It holds the drafts and the audit log.
- Keep `deploy/.env` private, and keep a copy of `GATE_ENCRYPTION_KEY`. Without it the stored drafts cannot be read.

More on roles, logins and upgrades: [How to run](how-to-run.md#6-running-for-real).

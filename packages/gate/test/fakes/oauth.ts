// An in-process OAuth sign-in server for the M20 tests: metadata, dynamic registration, PKCE, rotating refresh
// tokens, and a guard that makes a fake upstream ask for its tokens. Every request it receives is recorded.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FakeUpstream, Intercept } from "./upstream.ts";

/** What a test can change while the server runs. */
export interface OAuthKnobs {
  /** Answer the next token requests with this OAuth error. */
  tokenError: string | null;
  /** Break the connection on token requests. */
  tokenDown: boolean;
  /** Use up the refresh token, then break the connection: what a caller that dies leaves behind. */
  loseAnswers: boolean;
  /** Delay token answers. */
  tokenDelayMs: number;
  /** Life of new access tokens; undefined leaves `expires_in` out. */
  expiresIn: number | undefined;
  /** How the upstream treats `tools/call`, whatever the token. */
  refuseCalls: 401 | 403 | null;
  /** The upstream refuses every token. */
  refuseAll: boolean;
  /** Overrides the upstream's `authorization_servers`. */
  authorizationServer: string | null;
}

/** A running fake sign-in server. */
export interface FakeOAuth {
  readonly issuer: string;
  readonly knobs: OAuthKnobs;
  /** Requests to `/register` and `/token`, as sent. */
  readonly registrations: Array<Record<string, unknown>>;
  readonly tokenRequests: Array<Record<string, string>>;
  /** Every secret it handed out or was shown, for the leak test. */
  readonly secrets: Set<string>;
  refreshes(): number;
  /** The person says yes on the sign-in page: returns what the browser brings back. */
  approve(authorizeUrl: string | URL): { state: string; code: string; iss: string };
  /** Makes an access token stop working, as a provider that withdraws it would. */
  revokeAccess(): void;
  /** Makes `up` ask for tokens of this server. */
  protect(up: FakeUpstream): void;
  close(): Promise<void>;
}

const secret = (kind: string) => `${kind}_${randomBytes(18).toString("hex")}`;

/** Starts the server on 127.0.0.1. */
export async function startFakeOAuth(): Promise<FakeOAuth> {
  const knobs: OAuthKnobs = {
    tokenError: null,
    tokenDown: false,
    loseAnswers: false,
    tokenDelayMs: 0,
    expiresIn: 3600,
    refuseCalls: null,
    refuseAll: false,
    authorizationServer: null,
  };
  const registrations: FakeOAuth["registrations"] = [];
  const tokenRequests: FakeOAuth["tokenRequests"] = [];
  const secrets = new Set<string>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const codes = new Map<string, { challenge: string; redirect: string; client: string; scope: string }>();
  let issuer = "";
  const issue = (scope: string | undefined) => {
    const tokens = { access_token: secret("atk"), refresh_token: secret("rtk") };
    access.add(tokens.access_token);
    refresh.add(tokens.refresh_token);
    for (const s of Object.values(tokens)) secrets.add(s);
    return {
      ...tokens,
      token_type: "Bearer",
      ...(scope ? { scope } : {}),
      ...(knobs.expiresIn === undefined ? {} : { expires_in: knobs.expiresIn }),
    };
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        scopes_supported: ["books.read", "books.write", "books.admin", "everything"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (req.url === "/register") {
      const asked = JSON.parse(body) as Record<string, unknown>;
      registrations.push(asked);
      return json(201, { ...asked, client_id: `client-${registrations.length}` });
    }
    if (req.url === "/token") {
      const q = Object.fromEntries(new URLSearchParams(body));
      tokenRequests.push(q);
      if (q.code_verifier) secrets.add(q.code_verifier);
      // Read before the delay: a real server consumes the refresh token when the request arrives.
      const known = refresh.delete(q.refresh_token ?? "");
      if (knobs.tokenDelayMs) await new Promise((r) => setTimeout(r, knobs.tokenDelayMs));
      if (knobs.loseAnswers) return res.socket?.destroy();
      if (knobs.tokenDown) {
        if (known) refresh.add(q.refresh_token as string);
        return res.socket?.destroy();
      }
      if (knobs.tokenError) return json(knobs.tokenError === "invalid_client" ? 401 : 400, { error: knobs.tokenError });
      if (q.grant_type === "refresh_token") {
        return known ? json(200, issue(undefined)) : json(400, { error: "invalid_grant" });
      }
      const c = codes.get(q.code ?? "");
      codes.delete(q.code ?? "");
      const challenge = createHash("sha256")
        .update(q.code_verifier ?? "")
        .digest("base64url");
      const ok = c && c.challenge === challenge && c.redirect === q.redirect_uri && c.client === q.client_id;
      return ok ? json(200, issue(c.scope)) : json(400, { error: "invalid_grant" });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    knobs,
    registrations,
    tokenRequests,
    secrets,
    refreshes: () => tokenRequests.filter((t) => t.grant_type === "refresh_token").length,
    approve(authorizeUrl) {
      const q = new URL(authorizeUrl).searchParams;
      const code = secret("code");
      secrets.add(code);
      codes.set(code, {
        challenge: q.get("code_challenge") ?? "",
        redirect: q.get("redirect_uri") ?? "",
        client: q.get("client_id") ?? "",
        scope: q.get("scope") ?? "",
      });
      return { state: q.get("state") ?? "", code, iss: issuer };
    },
    revokeAccess: () => access.clear(),
    protect(up) {
      const { origin } = new URL(up.url);
      const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
      const guard: Intercept = (req) => {
        if (req.url === "/.well-known/oauth-protected-resource/mcp") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              resource: up.url,
              authorization_servers: [knobs.authorizationServer ?? issuer],
              scopes_supported: ["books.read", "books.write", "books.admin", "everything"],
            }),
          };
        }
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const calling = /"method":"tools\/call"/.test(req.body);
        if (calling && knobs.refuseCalls === 403) {
          return {
            status: 403,
            headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="everything"' },
            body: "",
          };
        }
        if (knobs.refuseAll || (calling && knobs.refuseCalls === 401) || !token || !access.has(token)) {
          return {
            status: 401,
            headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` },
            body: "",
          };
        }
        return null;
      };
      up.intercept(guard);
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

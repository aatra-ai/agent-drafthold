// M20 D11: the gate's own requests to sign-in servers. The upstream's metadata chooses these addresses, so each
// one is checked: https only, public addresses only (unless the operator's upstream is itself private or on this
// computer), no redirects, a time limit and a size limit.
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/** Where requests may go: anywhere public, also the private network, or also this computer. */
export type Reach = "public" | "private" | "loopback";

/** An outbound request the gate refused to make or did not finish. The message holds no URL query or body. */
export class OutboundError extends Error {
  override readonly name = "OutboundError";
}

const MAX_BYTES = 64 * 1024;
const list = (...nets: ReadonlyArray<readonly [string, number]>): BlockList => {
  const b = new BlockList();
  for (const [net, bits] of nets) b.addSubnet(net, bits, net.includes(":") ? "ipv6" : "ipv4");
  return b;
};
const LOOPBACK = list(["127.0.0.0", 8], ["::1", 128]);
const PRIVATE = list(["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["fc00::", 7]);
// Everything else that is not an ordinary public address. Link-local, where clouds keep machine credentials, is
// in here and so is never reachable.
const SPECIAL = list(
  ["0.0.0.0", 8],
  ["169.254.0.0", 16],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
);
const GLOBAL_V6 = list(["2000::", 3]);

/** What kind of address this is, or null for one the gate never calls. */
export function reachOf(address: string): Reach | null {
  // ::ffff:10.0.0.1 is 10.0.0.1.
  const ip = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;
  const kind = isIP(ip);
  if (kind === 0) return null;
  const family = kind === 4 ? "ipv4" : "ipv6";
  if (LOOPBACK.check(ip, family)) return "loopback";
  if (PRIVATE.check(ip, family)) return "private";
  if (SPECIAL.check(ip, family)) return null;
  return kind === 4 || GLOBAL_V6.check(ip, "ipv6") ? "public" : null;
}

const allowed = (address: string, reach: Reach): boolean => {
  const r = reachOf(address);
  return r === "public" || (r !== null && r === reach) || (r === "private" && reach === "loopback");
};
const bare = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "");
const isLoopbackHost = (url: URL): boolean => {
  const h = bare(url);
  return h === "localhost" || reachOf(h) === "loopback";
};

/** Throws unless the gate may call, or send a person to, this address (host names are checked when connecting). */
export function assertAllowed(url: URL, reach: Reach): void {
  const plainOk = reach === "loopback" && url.protocol === "http:" && isLoopbackHost(url);
  if (url.protocol !== "https:" && !plainOk) throw new OutboundError(`${url.host} is not an https address`);
  if (url.username !== "" || url.password !== "") throw new OutboundError("An address holds credentials");
  if (isIP(bare(url)) !== 0 && !allowed(bare(url), reach)) {
    throw new OutboundError(`${url.host} is not a public address`);
  }
}

/**
 * The reach an upstream gives its sign-in server. A private network needs the operator's word, or an upstream
 * given by private address: what a host name resolves to is the choice of whoever runs its DNS (review M20).
 */
export function reachFor(upstream: URL, allowPrivate: boolean): Reach {
  if (isLoopbackHost(upstream)) return "loopback";
  return allowPrivate || reachOf(bare(upstream)) === "private" ? "private" : "public";
}

/** Resolves a name and refuses it if any of its addresses is not allowed, so the address checked is the one used. */
const checkedLookup =
  (reach: Reach): LookupFunction =>
  (host, options, callback) => {
    lookup(host, { ...options, all: true }, (e, found) => {
      if (e) return callback(e, "", 0);
      const bad = found.length === 0 || found.some((a) => !allowed(a.address, reach));
      if (bad) return callback(new OutboundError(`${host} is not a public address`), "", 0);
      const first = found[0] as { address: string; family: number };
      if (options.all) callback(null, found);
      else callback(null, first.address, first.family);
    });
  };

/** A `fetch` for sign-in servers that keeps to the rules above. */
export function guardedFetch(reach: Reach, timeoutMs: number) {
  return async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    assertAllowed(url, reach);
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    return new Promise<Response>((resolve, reject) => {
      const request = (url.protocol === "https:" ? https : http).request(url, {
        method: init.method ?? "GET",
        headers,
        lookup: checkedLookup(reach),
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      });
      request.on("error", (e) =>
        reject(e instanceof OutboundError ? e : new OutboundError(`${url.host} did not answer`)),
      );
      request.on("response", (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return reject(new OutboundError(`${url.host} answered with a redirect`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          chunks.push(chunk);
          if (size > MAX_BYTES) {
            res.destroy();
            reject(new OutboundError(`${url.host} sent too much`));
          }
        });
        res.on("error", () => reject(new OutboundError(`${url.host} did not finish its answer`)));
        res.on("end", () => {
          // Nothing may throw in here: no one would catch it, and the process would stop (review M20).
          try {
            const out = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, String(v));
            const empty = status === 204 || status === 205;
            resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: out }));
          } catch {
            reject(new OutboundError(`${url.host} sent an answer that is not valid HTTP`));
          }
        });
      });
      request.end(body);
    });
  };
}

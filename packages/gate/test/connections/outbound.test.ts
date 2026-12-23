import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertAllowed, guardedFetch, reachFor, reachOf } from "../../src/connections/outbound.ts";

let server: Server;
let base: string;
let hits = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    if (req.url === "/moved") res.writeHead(302, { location: "/ok" }).end();
    else if (req.url === "/odd") res.writeHead(999).end("odd");
    else if (req.url === "/big") res.end("x".repeat(70_000));
    else if (req.url === "/empty") res.writeHead(204).end();
    else if (req.url === "/cut") {
      res.writeHead(200, { "content-length": "100" });
      res.write("x");
      setTimeout(() => res.destroy(), 20);
    } else if (req.url === "/slow") setTimeout(() => res.end("late"), 1000);
    else {
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => res.setHeader("x-seen", req.method ?? "").end(body || "ok"));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe("M20 outbound requests", () => {
  it.each([
    ["8.8.8.8", "public"],
    ["2606:4700::1111", "public"],
    ["10.1.2.3", "private"],
    ["172.31.0.1", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "private"],
    ["fd00::1", "private"],
    ["127.0.0.2", "loopback"],
    ["::1", "loopback"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:127.0.0.1", "loopback"],
    ["169.254.169.254", null],
    ["::ffff:169.254.169.254", null],
    ["fe80::1", null],
    ["0.0.0.0", null],
    ["::", null],
    ["224.0.0.1", null],
    ["2002:7f00:1::", null],
    ["not an address", null],
  ] as const)("M20-16: %s is %s", (address, reach) => {
    expect(reachOf(address)).toBe(reach);
  });

  it.each([
    ["plain http", "http://login.example.com/", "public"],
    ["plain http from a private upstream", "http://10.0.0.1/", "private"],
    ["a private address", "https://10.0.0.1/", "public"],
    ["this computer", "https://127.0.0.1/", "private"],
    ["an IPv6 address of this computer", "https://[::1]/", "public"],
    ["machine credentials of a cloud", "https://169.254.169.254/", "loopback"],
    ["credentials in the address", "https://u:p@login.example.com/", "public"],
    ["another scheme", "ftp://login.example.com/", "loopback"],
    ["a script", "javascript:alert(1)", "loopback"],
  ] as const)("M20-16: %s is refused", (_name, url, reach) => {
    expect(() => assertAllowed(new URL(url), reach)).toThrow();
  });

  it("M20-16: allowed addresses pass, and an upstream's own address or the operator decides the reach", () => {
    assertAllowed(new URL("https://login.example.com/"), "public");
    assertAllowed(new URL("https://10.0.0.1/"), "private");
    assertAllowed(new URL("http://localhost:9000/"), "loopback");
    expect(reachFor(new URL("http://localhost:1/"), false)).toBe("loopback");
    expect(reachFor(new URL("http://127.0.0.1:1/"), false)).toBe("loopback");
    expect(reachFor(new URL("https://10.0.0.1/"), false)).toBe("private");
    expect(reachFor(new URL("https://8.8.8.8/"), false)).toBe("public");
    // A name never decides: whoever runs its DNS could answer with a private address (review M4).
    expect(reachFor(new URL("https://name.invalid/"), false)).toBe("public");
    expect(reachFor(new URL("https://mcp.corp.example/"), true)).toBe("private");
  });

  it("M20-16: a refused address, and a name that leads to this computer, get no request", async () => {
    const before = hits;
    const get = guardedFetch("public", 2000);
    await expect(get(base)).rejects.toThrow("not an https address");
    const { port } = new URL(base);
    await expect(get(`https://localhost:${port}/`)).rejects.toThrow("not a public address");
    expect(hits).toBe(before);
  });

  it("M20-16: redirects, long answers, cut answers and slow servers are given up on", async () => {
    const get = guardedFetch("loopback", 300);
    await expect(get(`${base}/moved`)).rejects.toThrow("redirect");
    // Review H3: a status no Response can hold must not stop the process.
    await expect(get(`${base}/odd`)).rejects.toThrow("not valid HTTP");
    await expect(get(`${base}/big`)).rejects.toThrow("too much");
    await expect(get(`${base}/cut`)).rejects.toThrow(/did not/);
    await expect(get(`${base}/slow`)).rejects.toThrow("did not answer");
    await expect(get("http://name.invalid/")).rejects.toThrow("not an https address");
    await expect(guardedFetch("public", 2000)("https://name.invalid/")).rejects.toThrow("did not answer");
  });

  it("a normal request works, by name too", async () => {
    const get = guardedFetch("loopback", 2000);
    const r = await get(`${base}/x`, { method: "POST", body: new URLSearchParams({ a: "1" }) });
    expect([r.status, r.headers.get("x-seen"), await r.text()]).toEqual([200, "POST", "a=1"]);
    expect(await (await get(base.replace("127.0.0.1", "localhost"))).text()).toBe("ok");
    expect((await get(`${base}/empty`)).status).toBe(204);
  });
});

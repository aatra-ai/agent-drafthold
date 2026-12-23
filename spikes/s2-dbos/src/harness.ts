// S2 harness: fake upstream counter in this process; spawn worker, SIGKILL at a fault point, restart, check.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import pg from "pg";

const app = new pg.Pool({ connectionString: "postgres://postgres:spike@127.0.0.1:5546/postgres" });
const effects = new Map<string, number>();
const up = createServer((req, res) => {
  const id = req.url!.split("/").pop()!;
  effects.set(id, (effects.get(id) ?? 0) + 1);
  res.end("ok");
}).listen(4201, "127.0.0.1");

await app.query(`create table if not exists drafts(id text primary key, status text not null)`);
await app.query(`create table if not exists attempts(draft_id text, n int, status text, dispatch_started_at timestamptz, primary key(draft_id, n))`);

function run(env: Record<string, string>, killOn?: string): Promise<{ lines: string[]; killed: boolean; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, ["--import", "tsx", "src/worker.ts"], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const lines: string[] = []; let killed = false; let buf = "";
    p.stdout.on("data", (d) => {
      buf += d; const parts = buf.split("\n"); buf = parts.pop()!;
      for (const l of parts) { lines.push(l); if (killOn && l.startsWith(`FAULT_REACHED ${killOn}`)) { killed = true; process.kill(-p.pid!, "SIGKILL"); } }
    });
    p.stderr.on("data", (d) => lines.push("ERR " + String(d).trim().slice(0, 200)));
    p.on("exit", () => resolve({ lines, killed, ms: Date.now() - t0 }));
    setTimeout(() => { if (p.exitCode === null) { lines.push("TIMEOUT"); try { process.kill(-p.pid!, "SIGKILL"); } catch {} } }, 60000);
  });
}

async function scenario(point: string) {
  const id = `s2_${point}_${Date.now()}`;
  await app.query(`insert into drafts values ($1,'approved')`, [id]);
  const a = await run({ START: id, FAULT: point }, point);
  const b = await run({ WAIT: id }); // restart: recovery should resume exec:<id>
  const d = (await app.query(`select status from drafts where id=$1`, [id])).rows[0]?.status;
  const at = (await app.query(`select status, dispatch_started_at is not null as started from attempts where draft_id=$1`, [id])).rows[0];
  return { point, killed: a.killed, upstreamCalls: effects.get(id) ?? 0, draft: d, attempt: at, run1: a.lines.filter((l) => !l.startsWith("ERR")), run2: b.lines, restartMs: b.ms };
}

const results: any[] = [];
const ITER = Number(process.env.ITER ?? 1);
const summary: Record<string, Record<string, number>> = {};
for (let i = 0; i < ITER; i++) for (const p of ["after_reserve", "in_dispatch_after_send", "after_dispatch_before_record"]) {
  const r = await scenario(p);
  const k = `calls=${r.upstreamCalls} draft=${r.draft} killed=${r.killed} doubledLines=${r.run2.filter((l) => l.startsWith("step record")).length > 1}`;
  (summary[p] ??= {})[k] = (summary[p][k] ?? 0) + 1;
  if (i === 0) results.push(r);
}
const did = `s2_dup_${Date.now()}`;
await app.query(`insert into drafts values ($1,'approved')`, [did]);
const dup = await run({ START: did, DOUBLE: "1" });
results.push({ point: "double_enqueue", upstreamCalls: effects.get(did) ?? 0, lines: dup.lines.filter((l) => /DOUBLE|RESULT|ENQUEUED/.test(l)) });
console.log("SUMMARY", JSON.stringify(summary, null, 2));
console.log(JSON.stringify(results, null, 2));
up.close(); await app.end();

// Signing, backoff and reminder timing (M12 D5 to D7): pure, so the schedule and the signature are tested alone.
import { createHmac, timingSafeEqual } from "node:crypto";

/** The envelope version every notification carries (SESS-7). */
export const ENVELOPE_VERSION = "1";

const mac = (secret: string, t: number, body: string) =>
  createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

/** The `Drafthold-Signature` header value: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` (D5). */
export function sign(secret: string, body: string, nowSeconds: number): string {
  return `t=${nowSeconds},v1=${mac(secret, nowSeconds, body)}`;
}

/**
 * Checks a `Drafthold-Signature` header for receivers (D5): the HMAC must match and the timestamp must be within
 * `toleranceSeconds` of now (default 300), so an old delivery cannot be replayed. Constant-time compare.
 */
export function verifySignature(
  secret: string,
  header: string,
  body: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  const t = Number(m[1]);
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const want = Buffer.from(mac(secret, t, body), "hex");
  const got = Buffer.from(m[2] as string, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

const SCHEDULE = [10, 30, 120, 600, 1800, 7200];

/** Seconds to wait after failed try `attempt` (1-based), or null to give up after the 7th try (D6). */
export function backoffSeconds(attempt: number): number | null {
  return SCHEDULE[attempt - 1] ?? null;
}

/**
 * The reminders due for a pending draft (D7): `reminder_50` from 50% of its window, and from 90% only
 * `reminder_90`, so a draft first seen late gets one reminder, not two at once (review M12).
 */
export function reminderDue(createdAt: Date, decideBy: Date, now: Date): Array<"reminder_50" | "reminder_90"> {
  const span = decideBy.getTime() - createdAt.getTime();
  const at = (f: number) => createdAt.getTime() + span * f;
  const out: Array<"reminder_50" | "reminder_90"> = [];
  if (now.getTime() >= at(0.9)) out.push("reminder_90");
  else if (now.getTime() >= at(0.5)) out.push("reminder_50");
  return out;
}

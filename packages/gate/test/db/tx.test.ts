import { GateError } from "@drafthold/core";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  canTransition,
  createDraft,
  getDraft,
  getRevisionArgs,
  isTenantId,
  recordDecision,
  transitionDraft,
  withTenantTx,
} from "../../src/index.ts";

describe("tenant ids and transactions", () => {
  it.each([[""], ["A"], ["a b"], ["-a"], ["a".repeat(64)], [42], [null], [undefined]])(
    "M1-4: %j is not a tenant id",
    (v) => {
      expect(isTenantId(v)).toBe(false);
    },
  );

  it.each([["a"], ["acme"], ["acme-eu_2"], ["a".repeat(63)]])("M1-4: %j is a tenant id", (v) => {
    expect(isTenantId(v)).toBe(true);
  });

  it("M1-4: withTenantTx refuses a bad tenant id before using the pool", async () => {
    const connect = vi.fn();
    const pool = { connect } as unknown as Pool;
    await expect(withTenantTx(pool, "Bad Tenant", async () => 1)).rejects.toMatchObject({ code: "invalid_argument" });
    expect(connect).not.toHaveBeenCalled();
  });

  it("M1-5: transitionDraft refuses an illegal edge without sending SQL", async () => {
    const query = vi.fn();
    const c = { query } as never;
    const err = await transitionDraft(c, {
      tenantId: "acme",
      draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
      from: "pending",
      to: "succeeded",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GateError);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["a bad draft id", (c: never) => getDraft(c, "acme", "nope" as never)],
    ["revision 0", (c: never) => getRevisionArgs(c, {} as never, "acme", "d_AAAAAAAAAAAAAAAAAAAAAA" as never, 0)],
    [
      "a fractional revision",
      (c: never) =>
        recordDecision(c, {
          id: "x",
          tenantId: "acme",
          draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
          revisionNo: 1.5,
          actorId: "a",
          decision: "approve",
          argsHash: "a".repeat(64),
          toolFingerprint: "a".repeat(64),
          policyVersion: null,
        }),
    ],
    [
      "an unknown transition field",
      (c: never) =>
        transitionDraft(c, {
          tenantId: "acme",
          draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
          from: "pending",
          to: "approved",
          set: { decidedBy: "alice", status: "x" } as never,
        }),
    ],
  ])("M1-5: repositories refuse %s with invalid_argument before sending SQL", async (_label, call) => {
    const query = vi.fn();
    const err = await call({ query } as never).catch((e: unknown) => e);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });

  it("M1-4 (review 1): a failed ROLLBACK destroys the connection instead of pooling it", async () => {
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql === "ROLLBACK") throw new Error("connection lost");
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
    await expect(
      withTenantTx(pool, "acme", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBeTruthy();
  });

  it("M1-4 (review 1): withTenantTx switches to gate_app for the transaction", async () => {
    const sqls: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          sqls.push(sql);
          return { rows: [], command: sql === "COMMIT" ? "COMMIT" : "SELECT" };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;
    await withTenantTx(pool, "acme", async () => 1);
    expect(sqls).toContain("SET LOCAL ROLE gate_app");
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "M1-2 (review 1): canTransition(%j, ...) is false, not a TypeError",
    (name) => {
      expect(canTransition(name as never, "pending")).toBe(false);
    },
  );

  it.each([
    ["an inherited field name", { toString: 1 }],
    ["an undefined value", { decidedBy: undefined }],
    ["a fractional revision", { approvedRevision: 1.5 }],
    ["a zero revision", { currentRevision: 0 }],
    ["a removed decidedAt field (the database stamps decided_at)", { decidedAt: new Date() }],
    ["a bad tool fingerprint", { toolFingerprint: "abc" }],
    ["an empty policy version", { policyVersion: "" }],
    ["a non-string policy version", { policyVersion: 42 }],
  ])("M1-5 (review 1): transitionDraft refuses %s in `set` before SQL", async (_label, set) => {
    const query = vi.fn();
    const err = await transitionDraft({ query } as never, {
      tenantId: "acme",
      draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
      from: "pending",
      to: "approved",
      // decidedBy is valid, so each case fails on the field it names.
      set: { decidedBy: "alice", policyVersion: "p1", ...(set as object) } as never,
    }).catch((e: unknown) => e);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });

  it("M1-5 (review 5): transitionDraft into approved without policyVersion is refused before SQL", async () => {
    const query = vi.fn();
    const err = await transitionDraft({ query } as never, {
      tenantId: "acme",
      draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
      from: "pending",
      to: "approved",
      set: { approvedRevision: 1, decidedBy: "alice" },
    }).catch((e: unknown) => e);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["approved", { approvedRevision: 1, policyVersion: "p1" }],
    ["rejected", {}],
    ["changes_requested", {}],
  ])("M1-5 (review 4): transitionDraft into %s without decidedBy is refused before SQL", async (to, set) => {
    const query = vi.fn();
    const err = await transitionDraft({ query } as never, {
      tenantId: "acme",
      draftId: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
      from: "pending",
      to: to as never,
      set,
    }).catch((e: unknown) => e);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["a negative execute window", { executeWithinSeconds: -60 }],
    ["a NaN execute window", { executeWithinSeconds: Number.NaN }],
    ["an invalid decide_by", { decideBy: new Date("nope") }],
  ])("M1-5 (review 1): createDraft refuses %s before SQL", async (_label, over) => {
    const query = vi.fn();
    const err = await createDraft({ query } as never, {} as never, {
      id: "d_AAAAAAAAAAAAAAAAAAAAAA" as never,
      tenantId: "acme",
      agentId: "bot",
      upstreamId: "github",
      tool: "t",
      sideEffectClass: "x",
      toolFingerprint: "a".repeat(64),
      args: {},
      ...over,
    }).catch((e: unknown) => e);
    expect((err as GateError).code).toBe("invalid_argument");
    expect(query).not.toHaveBeenCalled();
  });
});

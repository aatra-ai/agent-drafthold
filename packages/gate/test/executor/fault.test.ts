import { afterEach, describe, expect, it, vi } from "vitest";
import { fault } from "../../src/executor/fault.ts";

describe("M10 fault hooks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("M10-23: a fault point is a no-op unless NODE_ENV=test and GATE_FAULT names it", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("GATE_FAULT", "after_reserve");
    await fault("after_reserve");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("GATE_FAULT", "after_dispatch_before_record");
    await fault("after_reserve");
  });

  it("M10-23: the named point announces itself and blocks", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("GATE_FAULT", "after_reserve");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const r = await Promise.race([
      fault("after_reserve").then(() => "returned"),
      new Promise((ok) => setTimeout(() => ok("blocked"), 50)),
    ]);
    expect(r).toBe("blocked");
    expect(write).toHaveBeenCalledWith("FAULT_REACHED after_reserve\n");
  });
});

describe("M10 row-lock guard", () => {
  it("M10-24: a CAS that lost under the row lock throws, so its transaction rolls back", async () => {
    const { mustMove } = await import("../../src/executor/steps.ts");
    expect(() => mustMove({ ok: false })).toThrow(/row lock/);
    expect(() => mustMove({ ok: true })).not.toThrow();
  });
});

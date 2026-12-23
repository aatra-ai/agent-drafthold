// Crash-test fault hooks (M10 D10). A no-op unless NODE_ENV=test and GATE_FAULT names the point; then the
// process announces the point and blocks, so the harness can SIGKILL it exactly there.

/** The points the crash harness can stop at. */
export type FaultPoint =
  | "in_reserve_after_commit"
  | "after_reserve"
  | "in_dispatch_after_send"
  | "after_dispatch_before_record";

/** Blocks forever at `point` when the crash harness asked for it; otherwise returns at once. */
export async function fault(point: FaultPoint): Promise<void> {
  if (process.env.NODE_ENV !== "test" || process.env.GATE_FAULT !== point) return;
  process.stdout.write(`FAULT_REACHED ${point}\n`);
  await new Promise<never>(() => {});
}

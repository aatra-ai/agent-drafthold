/** Every persisted draft status (HLD section 9). Drafts are inserted as `pending`. */
export const DRAFT_STATUSES = [
  "pending",
  "changes_requested",
  "withdrawn",
  "rejected",
  "expired",
  "approved",
  "approval_lapsed",
  "blocked_tool_changed",
  "executing",
  "succeeded",
  "failed",
  "unknown",
  "reconciled_succeeded",
  "reconciled_failed",
  "abandoned",
] as const;

/** A draft status. */
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/**
 * Allowed status changes: HLD section 9 plus M1 decision D8. The database table
 * `draft_status_transitions` must hold exactly these edges (test M1-7).
 */
export const TRANSITIONS: Readonly<Record<DraftStatus, readonly DraftStatus[]>> = {
  pending: ["changes_requested", "withdrawn", "rejected", "expired", "approved"],
  changes_requested: ["pending", "withdrawn", "expired"],
  approved: ["executing", "approval_lapsed", "blocked_tool_changed"],
  approval_lapsed: ["approved", "rejected"],
  blocked_tool_changed: ["approved", "rejected"],
  executing: ["succeeded", "failed", "unknown"],
  unknown: ["reconciled_succeeded", "reconciled_failed", "executing", "abandoned"],
  withdrawn: [],
  rejected: [],
  expired: [],
  succeeded: [],
  failed: [],
  reconciled_succeeded: [],
  reconciled_failed: [],
  abandoned: [],
};

/** Statuses with no way out. */
export const TERMINAL_STATUSES: readonly DraftStatus[] = DRAFT_STATUSES.filter((s) => TRANSITIONS[s].length === 0);

/** True when `from -> to` is an allowed edge. */
export function canTransition(from: DraftStatus, to: DraftStatus): boolean {
  // Own keys only: inherited names such as `constructor` are not statuses.
  return Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}

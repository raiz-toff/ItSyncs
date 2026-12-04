import type { GhostLedger } from "../ghost/ledger.js";
import { type Memo, NO_MEMO } from "../memo.js";
import { checkInv1, checkInv2, checkInv10 } from "./convergence.js";
import { checkInv7, checkInv11, checkInv12 } from "./device.js";
import { checkInv3, checkInv4, checkInv5, checkInv6, checkInv8 } from "./journal.js";
import type { InvariantFinding, TrueState } from "./types.js";

export * from "./convergence.js";
export * from "./device.js";
export * from "./journal.js";
export * from "./types.js";

/**
 * The identity violations the ledger recorded as they happened (G3, G4, G5, G7, G8). Each names the
 * invariant whose guarantee it breaks.
 */
export function checkIdentity(_state: TrueState, ledger: GhostLedger): InvariantFinding[] {
  return [...ledger.identity.findings];
}

/**
 * Every invariant one run can judge alone. INV-9 compares two runs, so it is `compareTwinRuns`.
 * INV-1 applies at quiescence only, so it runs only on a quiescent snapshot. The kernel's checkpoint
 * passes its memo, so a check whose inputs are unchanged since the last checkpoint does not run
 * again: what it would find has already been recorded.
 */
export function checkRunInvariants(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  return [
    ...checkIdentity(state, ledger),
    ...(state.quiescent ? checkInv1(state, ledger) : []),
    ...checkInv2(state, ledger, memo),
    ...checkInv3(state, ledger, memo),
    ...checkInv4(state, ledger, memo),
    ...checkInv5(state, ledger, memo),
    ...checkInv6(state, ledger, memo),
    ...checkInv7(state, ledger, memo),
    ...checkInv8(state, ledger, memo),
    ...checkInv10(state, ledger),
    ...checkInv11(state, ledger, memo),
    ...checkInv12(state, ledger, memo),
  ];
}

// Owned by author `github`. Pure functions: no I/O, no clock reads except through `next.fetchedAt`.
import type { AutofixSettings } from "../shared/settings";
import type { AutofixEvent, PrSnapshot } from "../shared/types";

export interface DetectContext {
  /** gh login of the user Auto-fix acts as. Their comments and reviews are ignored. */
  selfLogin: string;
  settings: AutofixSettings;
  /** Event keys already handled; events with these keys are not returned. */
  handledKeys: readonly string[];
}

/**
 * Compare two snapshots and return the events Auto-fix should act on, honouring
 * `settings.triggers`, `settings.ignoreBotComments`, `selfLogin` and `handledKeys`.
 * `prev` is null on the first poll; then every current fact counts as new.
 * Rules (see SPEC.md): ci_failed only once no check on next.headSha is pending or in progress and
 * at least one failed; merged and closed whenever state says so; `detectedAt` is next.fetchedAt.
 */
export function detectEvents(
  prev: PrSnapshot | null,
  next: PrSnapshot,
  ctx: DetectContext,
): AutofixEvent[] {
  void prev;
  void next;
  void ctx;
  throw new Error("not implemented");
}

/**
 * Loop-guard signature: identical for repeats of "the same problem", e.g. ci_failed with the same
 * sorted failing check names regardless of headSha. Differs from `key`, which is per occurrence.
 */
export function signatureOf(event: AutofixEvent): string {
  void event;
  throw new Error("not implemented");
}

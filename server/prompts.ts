// Owned by author `engine`.
import type { AutofixSettings } from "../shared/settings";
import type { AutofixEvent, WatchState } from "../shared/types";

export interface PromptExtras {
  /** Output of fetchFailedLogs for the ci_failed events in this batch. */
  failedLogs?: string;
}

/**
 * One prompt covering every event in the batch, sent to the agent when it is idle.
 * Must follow SPEC.md: evaluate review points on their merits, reply in threads and resolve them
 * per settings, re-request review per settings, merge the base branch for conflicts (no force
 * push, no history rewrite), no AI attribution footer in replies, then append
 * `settings.customInstructions`.
 */
export function buildPrompt(
  events: AutofixEvent[],
  state: WatchState,
  settings: AutofixSettings,
  extras: PromptExtras,
): string {
  void events;
  void state;
  void settings;
  void extras;
  throw new Error("not implemented");
}

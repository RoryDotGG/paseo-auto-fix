// Owned by author `github`. Pure functions: no I/O, no clock reads except through `next.fetchedAt`.
import type { AutofixSettings } from "../shared/settings";
import type { AutofixEvent, Check, Comment, PrSnapshot } from "../shared/types";

export interface DetectContext {
  /** gh login of the user Auto-fix acts as. Their comments and reviews are ignored. */
  selfLogin: string;
  settings: AutofixSettings;
  /** Event keys already handled; events with these keys are not returned. */
  handledKeys: readonly string[];
  /** The PR's base branch (PrRef.baseRef), for merge_conflict events. */
  baseRef: string;
}

/** Check conclusions that count as a CI failure. */
const FAILED = new Set<Check["conclusion"]>(["failure", "timed_out", "cancelled", "action_required"]);

const settled = (s: PrSnapshot) => s.checks.length > 0 && s.checks.every((c) => c.status === "completed");
const failing = (s: PrSnapshot) => s.checks.filter((c) => FAILED.has(c.conclusion));
const allPassed = (s: PrSnapshot) => settled(s) && failing(s).length === 0;

/**
 * Compare two snapshots and return the events Auto-fix should act on, honouring
 * `settings.triggers`, `settings.ignoreBotComments`, `selfLogin` and `handledKeys`.
 * `prev` is null on the first poll; then existing failures, conflicts, change requests and
 * unresolved threads count as new. Issue comments have no resolved state, so on the first poll
 * they only set the baseline.
 * Review threads and issue comments yield one event per thread or comment so that dedupe by key
 * is exact. `detectedAt` is next.fetchedAt.
 */
export function detectEvents(
  prev: PrSnapshot | null,
  next: PrSnapshot,
  ctx: DetectContext,
): AutofixEvent[] {
  const detectedAt = next.fetchedAt;
  const handled = new Set(ctx.handledKeys);
  const { triggers, ignoreBotComments } = ctx.settings;
  const fromOther = (c: { author: string; authorIsBot: boolean }) =>
    c.author !== ctx.selfLogin && !(ignoreBotComments && c.authorIsBot);
  const events: AutofixEvent[] = [];

  if (next.state === "MERGED") events.push({ kind: "merged", key: "merged", detectedAt });
  if (next.state === "CLOSED") events.push({ kind: "closed", key: "closed", detectedAt });
  if (next.state !== "OPEN") return events.filter((e) => !handled.has(e.key));

  if (triggers.ci && settled(next)) {
    const failed = failing(next);
    if (failed.length > 0) {
      const names = failed.map((c) => c.name).sort();
      events.push({
        kind: "ci_failed",
        key: `ci_failed:${next.headSha}:${names.join(",")}`,
        detectedAt,
        headSha: next.headSha,
        checks: failed,
      });
    } else if (!(prev && prev.headSha === next.headSha && allPassed(prev))) {
      events.push({ kind: "checks_passed", key: `checks_passed:${next.headSha}`, detectedAt, headSha: next.headSha });
    }
  }

  if (triggers.changesRequested) {
    // Only a reviewer's latest verdict counts: a later approval or dismissal supersedes it.
    const verdicts = new Map<string, PrSnapshot["reviews"][number]>();
    for (const review of next.reviews) {
      if (review.state !== "COMMENTED" && fromOther(review)) verdicts.set(review.author, review);
    }
    for (const review of verdicts.values()) {
      if (review.state !== "CHANGES_REQUESTED") continue;
      events.push({
        kind: "changes_requested",
        key: `changes_requested:${review.id}`,
        detectedAt,
        reviewId: review.id,
        reviewer: review.author,
        body: review.body,
      });
    }
  }

  if (triggers.reviewComments) {
    for (const thread of next.threads) {
      if (thread.isResolved || thread.isOutdated) continue;
      const latest = lastRelevant(thread.comments, ctx.selfLogin, ignoreBotComments);
      // Our own reply last means the thread is answered until someone else writes again.
      if (!latest || latest.author === ctx.selfLogin) continue;
      events.push({
        kind: "review_threads",
        key: `review_thread:${thread.id}:${latest.id}`,
        detectedAt,
        threadIds: [thread.id],
      });
    }
  }

  if (triggers.issueComments && prev) {
    const seen = new Set(prev.issueComments.map((c) => c.id));
    for (const comment of next.issueComments) {
      if (seen.has(comment.id) || !fromOther(comment)) continue;
      events.push({ kind: "issue_comments", key: `issue_comment:${comment.id}`, detectedAt, commentIds: [comment.id] });
    }
  }

  if (triggers.mergeConflicts && next.mergeable === "CONFLICTING") {
    events.push({
      kind: "merge_conflict",
      key: `merge_conflict:${next.headSha}:${ctx.baseRef}`,
      detectedAt,
      baseRef: ctx.baseRef,
      headSha: next.headSha,
    });
  }

  return events.filter((e) => !handled.has(e.key));
}

/** Last comment that is ours or from a counted author (bots dropped when ignored). */
function lastRelevant(comments: Comment[], selfLogin: string, ignoreBots: boolean): Comment | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.author === selfLogin || !(ignoreBots && c.authorIsBot)) return c;
  }
  return undefined;
}

/**
 * Loop-guard signature: identical for repeats of "the same problem", e.g. ci_failed with the same
 * sorted failing check names regardless of headSha. Differs from `key`, which is per occurrence.
 */
export function signatureOf(event: AutofixEvent): string {
  switch (event.kind) {
    case "ci_failed":
      return `ci_failed:${event.checks.map((c) => c.name).sort().join(",")}`;
    case "changes_requested":
      return `changes_requested:${event.reviewer}`;
    case "review_threads":
      return `review_threads:${[...event.threadIds].sort().join(",")}`;
    case "issue_comments":
      return `issue_comments:${[...event.commentIds].sort().join(",")}`;
    case "merge_conflict":
      return `merge_conflict:${event.baseRef}`;
    case "checks_passed":
    case "merged":
    case "closed":
      return event.kind;
  }
}

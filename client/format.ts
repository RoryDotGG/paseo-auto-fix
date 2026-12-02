import type { AutofixEvent, Check, HistoryAction, PrSnapshot, WatchState } from "../shared/types";

const FAILED = new Set<Check["conclusion"]>(["failure", "timed_out", "cancelled", "action_required"]);

/** Short status word for the pill: off, watching, queued, fixing, paused, done or error. */
export function statusHint(state: WatchState | null): string {
  if (!state?.enabled) return "off";
  return state.status === "idle" ? "watching" : state.status;
}

export function checkCounts(snapshot: PrSnapshot | null) {
  const counts = { failed: 0, pending: 0, passed: 0, total: 0 };
  for (const check of snapshot?.checks ?? []) {
    counts.total += 1;
    if (check.status !== "completed") counts.pending += 1;
    else if (FAILED.has(check.conclusion)) counts.failed += 1;
    else counts.passed += 1;
  }
  return counts;
}

/** A few words for the pill label, or null when there are no checks to summarise. */
export function shortCheckSummary(snapshot: PrSnapshot | null): string | null {
  const { failed, pending, total } = checkCounts(snapshot);
  if (total === 0) return null;
  if (failed > 0) return `${failed} failing`;
  if (pending > 0) return `${pending} pending`;
  return "checks passed";
}

export function checkSummary(snapshot: PrSnapshot | null): string {
  const { failed, pending, passed, total } = checkCounts(snapshot);
  if (!snapshot) return "Not checked yet";
  if (total === 0) return "No checks on this commit";
  const parts = [];
  if (failed) parts.push(`${failed} failed`);
  if (pending) parts.push(`${pending} pending`);
  if (passed) parts.push(`${passed} passed`);
  return parts.join(", ");
}

export function reviewDecisionText(snapshot: PrSnapshot | null): string {
  switch (snapshot?.reviewDecision) {
    case "APPROVED":
      return "Approved";
    case "CHANGES_REQUESTED":
      return "Changes requested";
    case "REVIEW_REQUIRED":
      return "Review required";
    default:
      return "No review decision";
  }
}

export function mergeabilityText(snapshot: PrSnapshot | null): string {
  switch (snapshot?.mergeable) {
    case "MERGEABLE":
      return "Mergeable";
    case "CONFLICTING":
      return "Has merge conflicts";
    case "UNKNOWN":
      return "GitHub is still checking";
    default:
      return "Unknown";
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function describeEvent(event: AutofixEvent): string {
  switch (event.kind) {
    case "ci_failed":
      return `${plural(event.checks.length, "failing check")}`;
    case "changes_requested":
      return `Changes requested by ${event.reviewer}`;
    case "review_threads":
      return plural(event.threadIds.length, "review thread");
    case "issue_comments":
      return plural(event.commentIds.length, "PR comment");
    case "merge_conflict":
      return `Merge conflict with ${event.baseRef}`;
    case "checks_passed":
      return "All checks passed";
    case "merged":
      return "PR merged";
    case "closed":
      return "PR closed";
  }
}

/** Lucide icon name per event kind. */
export const EVENT_ICONS: Record<AutofixEvent["kind"], string> = {
  ci_failed: "CircleX",
  changes_requested: "MessageSquareWarning",
  review_threads: "MessagesSquare",
  issue_comments: "MessageCircle",
  merge_conflict: "GitMerge",
  checks_passed: "CircleCheck",
  merged: "GitMerge",
  closed: "GitPullRequestClosed",
};

export const ACTION_TEXT: Record<HistoryAction, string> = {
  prompted: "Prompted agent",
  skipped: "Skipped",
  paused: "Paused",
};

export function prLabel(url: string): string {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  return number ? `PR #${number}` : "Pull request";
}

export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(seconds)) return "unknown";
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

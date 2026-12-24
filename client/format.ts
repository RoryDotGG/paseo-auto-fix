import {
  overallStatus,
  type AutofixEvent,
  type Check,
  type HistoryAction,
  type PrSnapshot,
  type WatchState,
  type WatchStatus,
} from "../shared/types";

const FAILED = new Set<Check["conclusion"]>(["failure", "timed_out", "cancelled", "action_required"]);

/** Short status word: watching, queued, fixing, paused, done or error. */
export function statusWord(status: WatchStatus): string {
  return status === "idle" ? "watching" : status;
}

/** Status word for the whole agent, or off. */
export function statusHint(state: WatchState | null): string {
  return state?.enabled ? statusWord(overallStatus(state)) : "off";
}

/** The bound PRs that are still open, to turn back on. Empty when none is bound. */
export function openPrUrls(state: WatchState | null): string[] {
  return (state?.watches ?? []).filter((w) => w.status !== "done").map((w) => w.pr.url);
}

const PR_URL = /^https?:\/\/\S+\/pull\/\d+/;

export type AutofixCommand = { action: "now" } | { action: "on" | "off"; prUrls: string[] };

/** Parse `/autofix` arguments: nothing, `now`, `off`, PR URLs, or `off` with PR URLs. */
export function parseCommand(args: string): AutofixCommand {
  const words = args.split(/[\s,]+/).filter(Boolean);
  if (words.length === 1 && words[0] === "now") return { action: "now" };
  const action = words[0] === "off" ? "off" : "on";
  const prUrls = action === "off" ? words.slice(1) : words;
  if (!prUrls.every((url) => PR_URL.test(url))) {
    throw new Error("Usage: /autofix, /autofix now, /autofix off, /autofix <PR URLs> or /autofix off <PR URLs>");
  }
  return { action, prUrls };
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
  resumed: "Resumed",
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

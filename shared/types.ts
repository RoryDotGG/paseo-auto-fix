import { z } from "zod";

/** A pull request an agent is bound to. */
export const PrRefSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  headRef: z.string(),
  baseRef: z.string(),
});
export type PrRef = z.infer<typeof PrRefSchema>;

export const PrStateSchema = z.enum(["OPEN", "MERGED", "CLOSED"]);
export const MergeableSchema = z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
export const ReviewDecisionSchema = z
  .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
  .nullable();

export const CheckStatusSchema = z.enum(["queued", "in_progress", "completed", "pending"]);
export const CheckConclusionSchema = z
  .enum([
    "success",
    "failure",
    "cancelled",
    "timed_out",
    "action_required",
    "neutral",
    "skipped",
  ])
  .nullable();

/** One check run or commit status on the PR head. */
export const CheckSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: CheckStatusSchema,
  conclusion: CheckConclusionSchema,
  detailsUrl: z.string().nullable(),
  /** GitHub Actions run ID, when the check came from Actions. Used for `gh run view --log-failed`. */
  workflowRunId: z.string().optional(),
});
export type Check = z.infer<typeof CheckSchema>;

export const ReviewSchema = z.object({
  id: z.string(),
  author: z.string(),
  authorIsBot: z.boolean(),
  /** GitHub review state, e.g. APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED. */
  state: z.string(),
  body: z.string(),
  submittedAt: z.string(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const CommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  authorIsBot: z.boolean(),
  body: z.string(),
  createdAt: z.string(),
});
export type Comment = z.infer<typeof CommentSchema>;

export const ReviewThreadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  path: z.string(),
  line: z.number().int().nullable(),
  comments: z.array(CommentSchema),
});
export type ReviewThread = z.infer<typeof ReviewThreadSchema>;

/** Everything Auto-fix reads about a PR in one poll. */
export const PrSnapshotSchema = z.object({
  state: PrStateSchema,
  isDraft: z.boolean(),
  headSha: z.string(),
  /** Current base branch. GitHub changes it when a stacked PR's base merges. Absent before 0.3.0. */
  baseRef: z.string().optional(),
  mergeable: MergeableSchema,
  mergeStateStatus: z.string(),
  reviewDecision: ReviewDecisionSchema,
  checks: z.array(CheckSchema),
  reviews: z.array(ReviewSchema),
  threads: z.array(ReviewThreadSchema),
  issueComments: z.array(CommentSchema),
  /** ISO timestamp. */
  fetchedAt: z.string(),
});
export type PrSnapshot = z.infer<typeof PrSnapshotSchema>;

const eventBase = {
  /** Stable dedupe key. The same underlying GitHub fact always yields the same key. */
  key: z.string(),
  /** ISO timestamp. */
  detectedAt: z.string(),
};

/** Something on the PR that Auto-fix may act on. Discriminated on `kind`. */
export const AutofixEventSchema = z.discriminatedUnion("kind", [
  z.object({
    ...eventBase,
    kind: z.literal("ci_failed"),
    headSha: z.string(),
    checks: z.array(CheckSchema),
  }),
  z.object({
    ...eventBase,
    kind: z.literal("changes_requested"),
    reviewId: z.string(),
    reviewer: z.string(),
    body: z.string(),
  }),
  z.object({ ...eventBase, kind: z.literal("review_threads"), threadIds: z.array(z.string()) }),
  z.object({ ...eventBase, kind: z.literal("issue_comments"), commentIds: z.array(z.string()) }),
  z.object({
    ...eventBase,
    kind: z.literal("merge_conflict"),
    baseRef: z.string(),
    headSha: z.string(),
  }),
  z.object({ ...eventBase, kind: z.literal("checks_passed"), headSha: z.string() }),
  z.object({ ...eventBase, kind: z.literal("merged") }),
  z.object({ ...eventBase, kind: z.literal("closed") }),
]);
export type AutofixEvent = z.infer<typeof AutofixEventSchema>;
export type AutofixEventKind = AutofixEvent["kind"];

export const WatchStatusSchema = z.enum([
  "idle",
  "watching",
  "queued",
  "fixing",
  "paused",
  "done",
  "error",
]);
export type WatchStatus = z.infer<typeof WatchStatusSchema>;

/** `resumed`: a paused problem cleared on GitHub, so its signature may be prompted again. */
export const HistoryActionSchema = z.enum(["prompted", "skipped", "paused", "resumed"]);
export type HistoryAction = z.infer<typeof HistoryActionSchema>;

export const HistoryEntrySchema = z.object({
  event: AutofixEventSchema,
  action: HistoryActionSchema,
  /** ISO timestamp. */
  at: z.string(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const HISTORY_LIMIT = 50;

/** Agent metadata key that holds the persisted WatchState. */
export const WATCH_STATE_METADATA_KEY = "auto-fix.state";

/** Pull requests one agent can watch. Bounds `gh` calls per poll and the size of its metadata. */
export const MAX_WATCHES = 10;

/** What Auto-fix knows about one bound pull request. */
export const PrWatchSchema = z.object({
  pr: PrRefSchema,
  status: WatchStatusSchema,
  /** Human-readable detail for the status, e.g. the fix for an error. */
  statusDetail: z.string(),
  /** Events detected while the agent was busy, delivered together once it is idle. */
  pendingEvents: z.array(AutofixEventSchema),
  /** Event keys already prompted or deliberately skipped. */
  handledKeys: z.array(z.string()),
  /** Prompt count per event signature (see signatureOf), for the loop guard. */
  attempts: z.record(z.string(), z.number().int().nonnegative()),
  lastSnapshot: PrSnapshotSchema.nullable(),
  lastPolledAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /** Oldest first. Append new entries and drop from the front past HISTORY_LIMIT. */
  history: z.array(HistoryEntrySchema).max(HISTORY_LIMIT),
});
export type PrWatch = z.infer<typeof PrWatchSchema>;

/** Per-agent Auto-fix state. Persisted in agent metadata under WATCH_STATE_METADATA_KEY. */
export const WatchStateSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  cwd: z.string(),
  enabled: z.boolean(),
  /** One entry per bound pull request, in the order they were bound. */
  watches: z.array(PrWatchSchema),
  /** URLs of PRs the user or agent stopped watching, so they are not added again on their own. */
  unbound: z.array(z.string()).default([]),
});
export type WatchState = z.infer<typeof WatchStateSchema>;

/** Most urgent first. */
const STATUS_ORDER: WatchStatus[] = ["error", "paused", "fixing", "queued", "watching", "idle", "done"];

/** One status for the agent: the most urgent of its pull requests, `done` only when all are. */
export function overallStatus(state: WatchState): WatchStatus {
  return STATUS_ORDER.find((status) => state.watches.some((w) => w.status === status)) ?? "idle";
}

/** `owner/repo#7`, unambiguous when an agent watches pull requests in several repositories. */
export function prName(pr: PrRef): string {
  return `${pr.owner}/${pr.repo}#${pr.number}`;
}

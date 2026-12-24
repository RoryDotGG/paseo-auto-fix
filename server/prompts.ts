// Owned by author `engine`.
import type { AutofixSettings } from "../shared/settings";
import { prName, type AutofixEvent, type PrWatch } from "../shared/types";

export interface PromptExtras {
  /** Output of fetchFailedLogs for the ci_failed events in this batch. */
  failedLogs?: string;
  /** URLs of the other open PRs Auto-fix watches for this agent. */
  otherPrs?: string[];
}

const MAX_BODY = 2_000;
const MAX_LOGS = 12_000;
const MAX_PROMPT = 40_000;

function clip(text: string, max: number, keepTail = false): string {
  if (text.length <= max) return text;
  return keepTail
    ? `[...truncated]\n${text.slice(text.length - max)}`
    : `${text.slice(0, max)}\n[...truncated]`;
}

function quote(text: string): string {
  return clip(text.trim() || "(no text)", MAX_BODY)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

type Of<K extends AutofixEvent["kind"]> = Extract<AutofixEvent, { kind: K }>;

/**
 * One prompt covering every event in the batch, all from the same PR, sent to the agent when it is
 * idle. Thread and comment text comes from `watch.lastSnapshot`.
 */
export function buildPrompt(
  events: AutofixEvent[],
  watch: PrWatch,
  settings: AutofixSettings,
  extras: PromptExtras,
): string {
  const { pr, lastSnapshot: snap } = watch;
  const of = <K extends AutofixEvent["kind"]>(kind: K) =>
    events.filter((e): e is Of<K> => e.kind === kind);
  const ci = of("ci_failed");
  const changes = of("changes_requested");
  const threadIds = [...new Set(of("review_threads").flatMap((e) => e.threadIds))];
  const commentIds = new Set(of("issue_comments").flatMap((e) => e.commentIds));
  const conflicts = of("merge_conflict");

  const out: string[] = [
    `This is an automated Auto-fix update for pull request ${pr.url} (${prName(pr)}, branch \`${pr.headRef}\` into \`${pr.baseRef}\`).`,
    `Work in a checkout of \`${pr.owner}/${pr.repo}\` on branch \`${pr.headRef}\` and push only to that branch. If you are on another branch or in another repository, switch first or use a separate worktree, without losing uncommitted work.`,
    "Handle everything below, then finish with a short summary of what you changed and what you deliberately left unchanged.",
  ];

  if (extras.otherPrs?.length) {
    out.push(
      `Auto-fix also watches ${extras.otherPrs.join(", ")} for you and sends their updates separately. Leave them alone for now.`,
    );
  }

  if (ci.length) {
    const failed = ci.at(-1)!;
    out.push(
      `## Failing CI checks (head ${failed.headSha.slice(0, 7)})`,
      failed.checks
        .map((c) => `- ${c.name}: ${c.conclusion ?? c.status}${c.detailsUrl ? ` (${c.detailsUrl})` : ""}`)
        .join("\n"),
    );
    if (extras.failedLogs?.trim()) {
      out.push("Failed logs (truncated):", "```", clip(extras.failedLogs, MAX_LOGS, true), "```");
    }
    out.push(
      "Reproduce each failure locally, fix the root cause (do not skip, disable or weaken checks or tests), run the relevant checks until they pass, then commit and push.",
    );
  }

  if (conflicts.length) {
    const base = conflicts.at(-1)!.baseRef;
    out.push(
      `## Merge conflict with \`${base}\``,
      `Run \`git fetch origin\` and \`git merge origin/${base}\` into the PR branch, resolve the conflicts keeping the intent of both sides, run the project's checks, commit the merge and push. Do not force push, rebase or rewrite history in any other way.`,
    );
  }

  if (changes.length) {
    out.push("## Changes requested");
    for (const review of changes) out.push(`Review ${review.reviewId} by @${review.reviewer}:`, quote(review.body));
  }

  if (threadIds.length) {
    out.push("## Review threads");
    for (const id of threadIds) {
      const thread = snap?.threads.find((t) => t.id === id);
      if (!thread) {
        out.push(`- Thread ${id}`);
        continue;
      }
      out.push(`- Thread ${id} at \`${thread.path}${thread.line ? `:${thread.line}` : ""}\``);
      for (const c of thread.comments) out.push(`  @${c.author}:`, quote(c.body).replace(/^/gm, "  "));
    }
  }

  if (commentIds.size) {
    out.push("## PR conversation comments");
    for (const c of snap?.issueComments.filter((c) => commentIds.has(c.id)) ?? []) {
      out.push(`- Comment ${c.id} by @${c.author}:`, quote(c.body));
    }
  }

  if (changes.length || threadIds.length || commentIds.size) {
    const steps = [
      "Evaluate each point on its merits. Fix the valid ones; do not make a change you disagree with merely because a reviewer asked. Explain why instead.",
    ];
    if (settings.replyToThreads) {
      steps.push(
        `Reply in each review thread with what you changed, or why you made no change: \`gh api graphql -f query='mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}' -f id=THREAD_ID -f body=REPLY\`. Answer conversation comments with \`gh pr comment ${pr.url} --body REPLY\`.`,
      );
    }
    if (settings.resolveThreads) {
      steps.push(
        "Resolve each thread you addressed: `gh api graphql -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}' -f id=THREAD_ID`. Leave threads you disagree with open.",
      );
    }
    // GitHub cannot re-request review from a bot ("Could not resolve user"), so list people only.
    const bots = new Set(snap?.reviews.filter((r) => r.authorIsBot).map((r) => r.author));
    const reviewers = new Set(changes.map((c) => c.reviewer));
    for (const r of snap?.reviews ?? []) if (r.state === "CHANGES_REQUESTED") reviewers.add(r.author);
    for (const bot of bots) reviewers.delete(bot);
    if (settings.reRequestReview && reviewers.size) {
      steps.push(
        `After pushing, re-request review from the reviewers who requested changes: \`gh pr edit ${pr.url} --add-reviewer ${[...reviewers].join(",")}\`.`,
      );
    }
    steps.push("Do not add any AI attribution footer or signature to replies.");
    out.push("## How to handle review feedback", steps.map((s, i) => `${i + 1}. ${s}`).join("\n"));
  }

  if (settings.customInstructions.trim()) {
    out.push("## Additional instructions", settings.customInstructions.trim());
  }

  return clip(out.join("\n\n"), MAX_PROMPT);
}

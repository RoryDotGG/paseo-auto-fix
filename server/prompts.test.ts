/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../shared/settings";
import type { WatchState } from "../shared/types";
import { buildPrompt } from "./prompts";

const state: WatchState = {
  agentId: "a1", workspaceId: null, cwd: "/repo",
  pr: { owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7", headRef: "feat", baseRef: "main" },
  enabled: true, status: "watching", statusDetail: "", pendingEvents: [], handledKeys: [], attempts: {},
  lastSnapshot: {
    state: "OPEN", isDraft: false, headSha: "abc", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    reviewDecision: "CHANGES_REQUESTED", checks: [], issueComments: [],
    reviews: [{ id: "rv1", author: "alice", authorIsBot: false, state: "CHANGES_REQUESTED", body: "Please rename", submittedAt: "t" }],
    threads: [{ id: "th1", isResolved: false, isOutdated: false, path: "src/a.ts", line: 12,
      comments: [{ id: "c1", author: "bob", authorIsBot: false, body: "Use a const here", createdAt: "t" }] }],
    fetchedAt: "t",
  },
  lastPolledAt: null, lastError: null, history: [],
};

test("review prompt lists threads, follows reply, resolve and re-request settings and appends custom instructions", () => {
  const events = [
    { kind: "changes_requested" as const, key: "rv1", detectedAt: "t", reviewId: "rv1", reviewer: "alice", body: "Please rename" },
    { kind: "review_threads" as const, key: "th1", detectedAt: "t", threadIds: ["th1"] },
  ];
  const prompt = buildPrompt(events, state, { ...DEFAULT_SETTINGS, customInstructions: "Run make check." }, {});
  assert.match(prompt, /automated Auto-fix update for pull request https:\/\/github.com\/o\/r\/pull\/7/);
  assert.match(prompt, /Thread th1 at `src\/a.ts:12`/);
  assert.match(prompt, /Use a const here/);
  assert.match(prompt, /on its merits/);
  assert.match(prompt, /addPullRequestReviewThreadReply/);
  assert.match(prompt, /resolveReviewThread/);
  assert.match(prompt, /--add-reviewer alice/);
  assert.match(prompt, /AI attribution/);
  assert.ok(prompt.trimEnd().endsWith("Run make check."));

  const quiet = buildPrompt(events, state, { ...DEFAULT_SETTINGS, replyToThreads: false, resolveThreads: false, reRequestReview: false }, {});
  assert.doesNotMatch(quiet, /addPullRequestReviewThreadReply|resolveReviewThread|--add-reviewer/);
});

test("CI prompt caps long logs and keeps their tail", () => {
  const logs = `${"x".repeat(50_000)}THE_REAL_ERROR`;
  const prompt = buildPrompt(
    [{ kind: "ci_failed", key: "k", detectedAt: "t", headSha: "abcdef123",
      checks: [{ id: "1", name: "test", status: "completed", conclusion: "failure", detailsUrl: null }] }],
    state, DEFAULT_SETTINGS, { failedLogs: logs },
  );
  assert.ok(prompt.length < 20_000);
  assert.match(prompt, /THE_REAL_ERROR/);
  assert.match(prompt, /- test: failure/);
  assert.match(prompt, /root cause/);
});

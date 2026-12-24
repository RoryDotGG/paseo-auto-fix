/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../shared/settings";
import type { PrWatch } from "../shared/types";
import { buildPrompt } from "./prompts";

const state: PrWatch = {
  pr: { owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7", headRef: "feat", baseRef: "main" },
  status: "watching", statusDetail: "", pendingEvents: [], handledKeys: [], attempts: {},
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
  assert.match(prompt, /gh pr edit https:\/\/github.com\/o\/r\/pull\/7 --add-reviewer alice/, "a bare number would resolve in the cwd's repository");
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

test("re-request review lists only human reviewers and is omitted when only bots requested changes", () => {
  const bot = { id: "rv2", author: "github-actions", authorIsBot: true, state: "CHANGES_REQUESTED", body: "Lint", submittedAt: "t" };
  const botEvent = { kind: "changes_requested" as const, key: "rv2", detectedAt: "t", reviewId: "rv2", reviewer: "github-actions", body: "Lint" };
  const mixed = { ...state, lastSnapshot: { ...state.lastSnapshot!, reviews: [...state.lastSnapshot!.reviews, bot] } };
  const prompt = buildPrompt([botEvent], mixed, DEFAULT_SETTINGS, {});
  assert.match(prompt, /--add-reviewer alice`/);
  assert.doesNotMatch(prompt, /github-actions`|,github-actions/);

  const botsOnly = { ...state, lastSnapshot: { ...state.lastSnapshot!, reviews: [bot] } };
  const quiet = buildPrompt([botEvent], botsOnly, DEFAULT_SETTINGS, {});
  assert.doesNotMatch(quiet, /--add-reviewer|re-request review/);
  assert.match(quiet, /on its merits/);
});

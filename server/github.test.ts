/// <reference types="node" />
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PrSnapshotSchema } from "../shared/types";
import {
  cleanFailedLog,
  classifyGhError,
  formatFailedLogs,
  GhUnavailableError,
  parsePrView,
  parseSnapshot,
  SNAPSHOT_QUERY,
  type SnapshotResponse,
} from "./github";

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
const NOW = "2026-12-02T12:00:00.000Z";

// A PR past the cap (curvo-app#3054 has 136 threads) must keep the newest items, where new
// feedback lands, not the oldest.
test("SNAPSHOT_QUERY reads the newest reviews, threads and comments", () => {
  for (const connection of ["reviews", "reviewThreads", "comments"]) {
    assert.match(SNAPSHOT_QUERY, new RegExp(`\\b${connection}\\(last: 100\\)`), connection);
  }
});

test("parsePrView extracts owner and repo from the PR URL", () => {
  assert.deepEqual(parsePrView(fixture("pr-view.json")), {
    owner: "cli",
    repo: "cli",
    number: 14927,
    url: "https://github.com/cli/cli/pull/14927",
    headRef: "williammartin-multiaccount-draft-08-evaluation",
    baseRef: "williammartin-multiaccount-draft-07-explain",
  });
});

test("parseSnapshot maps a real response with a failing Actions check and bot threads", () => {
  const snap = parseSnapshot(fixture("snapshot-cli-14927.json"), NOW);
  PrSnapshotSchema.parse(snap);
  assert.equal(snap.state, "OPEN");
  assert.equal(snap.mergeable, "MERGEABLE");
  assert.equal(snap.fetchedAt, NOW);
  const failed = snap.checks.filter((c) => c.conclusion === "failure");
  assert.deepEqual(
    failed.map((c) => [c.name, c.workflowRunId]),
    [["build (windows-latest)", "41720844033"]],
  );
  // Duplicate names from two runs collapse to the latest one.
  assert.equal(snap.checks.filter((c) => c.name === "ready-for-review").length, 1);
  assert.equal(snap.checks.find((c) => c.name === "ready-for-review")?.workflowRunId, "41722208901");
  // A check run outside Actions has no run ID.
  assert.equal(snap.checks.find((c) => c.name === "CodeQL")?.workflowRunId, undefined);
  assert.equal(snap.threads.length, 4);
  assert.ok(snap.threads[0]!.comments.every((c) => c.authorIsBot && c.author === "copilot-pull-request-reviewer"));
});

test("parseSnapshot maps reviews, resolved threads and issue comments", () => {
  const snap = parseSnapshot(fixture("snapshot-cli-13899.json"), NOW);
  PrSnapshotSchema.parse(snap);
  assert.equal(snap.reviewDecision, "CHANGES_REQUESTED");
  assert.deepEqual(
    snap.reviews.map((r) => [r.author, r.state]),
    [
      ["BagToad", "CHANGES_REQUESTED"],
      ["copilot-pull-request-reviewer", "COMMENTED"],
      ["imkp1", "COMMENTED"],
    ],
  );
  assert.equal(snap.threads[0]!.isResolved, true);
  assert.equal(snap.issueComments.length, 15);
  assert.equal(snap.issueComments[0]!.author, "github-actions");
  assert.equal(snap.issueComments[0]!.authorIsBot, true);
  assert.equal(snap.issueComments[1]!.authorIsBot, false);
});

test("parseSnapshot maps commit statuses, pending runs, ghosts and drafts", () => {
  const json = fixture("snapshot-cli-13899.json") as SnapshotResponse;
  const pr = json.data!.repository!.pullRequest!;
  pr.reviewDecision = "";
  pr.commits.nodes[0]!.commit.statusCheckRollup!.contexts.nodes = [
    { __typename: "StatusContext", id: "S1", context: "ci/jenkins", state: "ERROR", targetUrl: "https://ci/1", createdAt: "2026-01-01T00:00:00Z" },
    { __typename: "StatusContext", id: "S2", context: "deploy", state: "EXPECTED", targetUrl: null, createdAt: "2026-01-01T00:00:00Z" },
    {
      __typename: "CheckRun", id: "C1", name: "test", status: "IN_PROGRESS", conclusion: null,
      detailsUrl: null, startedAt: "2026-01-01T00:00:00Z", checkSuite: { workflowRun: { databaseId: 7 } },
    },
  ];
  pr.reviews.nodes.push({ id: "R9", author: null, state: "PENDING", body: "", submittedAt: null });
  pr.comments.nodes[0]!.author = null;
  const snap = parseSnapshot(json, NOW);
  PrSnapshotSchema.parse(snap);
  assert.equal(snap.reviewDecision, null);
  assert.deepEqual(
    snap.checks.map((c) => [c.name, c.status, c.conclusion, c.workflowRunId]),
    [
      ["ci/jenkins", "completed", "failure", undefined],
      ["deploy", "pending", null, undefined],
      ["test", "in_progress", null, "7"],
    ],
  );
  assert.ok(!snap.reviews.some((r) => r.id === "R9"), "unsubmitted draft reviews are dropped");
  assert.equal(snap.issueComments[0]!.author, "ghost");
});

test("parseSnapshot throws when GitHub returns errors and no PR", () => {
  assert.throws(
    () => parseSnapshot({ data: { repository: { pullRequest: null } }, errors: [{ message: "Could not resolve" }] }, NOW),
    /Could not resolve/,
  );
});

test("classifyGhError separates missing or unauthenticated gh from transient failures", () => {
  const missing = classifyGhError(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
  assert.ok(missing instanceof GhUnavailableError);
  assert.match(missing.fix, /cli\.github\.com/);

  const unauth = classifyGhError({ code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login\n" });
  assert.ok(unauth instanceof GhUnavailableError);
  assert.equal(unauth.fix, "Run gh auth login");

  const badToken = classifyGhError({ code: 1, stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)\n" });
  assert.ok(badToken instanceof GhUnavailableError);

  const flaky = classifyGhError({ code: 1, stderr: "HTTP 502: Bad Gateway\nmore\n" });
  assert.ok(!(flaky instanceof GhUnavailableError));
  assert.equal(flaky.message, "gh failed: HTTP 502: Bad Gateway");
});

test("formatFailedLogs keeps the tail of each log within maxBytes", () => {
  const long = Array.from({ length: 500 }, (_, i) => `line ${i} ✓`).join("\n");
  const out = formatFailedLogs(
    [
      { header: "## build (run 1)", body: long },
      { header: "## lint", body: "https://ci/lint" },
    ],
    1000,
  );
  assert.ok(Buffer.byteLength(out) <= 1000);
  assert.ok(!out.includes("�"));
  assert.match(out, /^## build \(run 1\)\n\[\.\.\.truncated\]\n/);
  assert.match(out, /line 499 ✓\n## lint\nhttps:\/\/ci\/lint\n$/);
  assert.ok(!out.includes("line 0 "));
  assert.equal(formatFailedLogs([], 1000), "");
});

test("cleanFailedLog drops setup and post-job cleanup from a real UNKNOWN STEP log", () => {
  const raw = readFileSync(join(import.meta.dirname, "fixtures", "run-log-failed-unknown-step.txt"), "utf8");
  const cleaned = cleanFailedLog(raw);
  assert.ok(!cleaned.includes("Runner Image Provisioner"), "set up job preamble dropped");
  assert.ok(!cleaned.includes("Post job cleanup."), "post-job cleanup dropped");
  assert.ok(!cleaned.includes("Cleaning up orphan processes"));
  assert.match(cleaned, /^### build \(windows-latest\)\n##\[group\]Run actions\/checkout/);
  assert.match(cleaned, /\nFAIL\n##\[error\]Process completed with exit code 1\.$/);
  assert.ok(!cleaned.includes("UNKNOWN STEP"), "job, step and timestamp prefixes stripped");
  // The failing test output is now at the tail, so tail truncation keeps it.
  const tail = formatFailedLogs([{ header: "## build (windows-latest) (run 41720844033)", body: cleaned }], 6000);
  assert.match(tail, /--- FAIL: TestResetExperimentDetachesIntegrationWithoutDeletingAccounts/);
});

test("cleanFailedLog drops named setup, post and complete steps", () => {
  const log = [
    "build\tSet up job\t2026-01-01T00:00:00.0Z Runner version 2.0",
    "build\tRun tests\t2026-01-01T00:00:01.0Z FAIL: x",
    "build\tPost Check out code\t2026-01-01T00:00:02.0Z Post job cleanup.",
    "build\tComplete job\t2026-01-01T00:00:03.0Z Cleaning up orphan processes",
  ].join("\n");
  assert.equal(cleanFailedLog(log), "### build\nFAIL: x");
  const setupOnly = "build\tUNKNOWN STEP\t2026-01-01T00:00:00.0Z ##[error]Runner failed to start";
  assert.equal(cleanFailedLog(setupOnly), setupOnly, "falls back to the raw log when nothing is left");
});

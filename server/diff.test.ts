/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, type AutofixSettings } from "../shared/settings";
import type { AutofixEvent, Check, Comment, PrSnapshot, ReviewThread } from "../shared/types";
import { detectEvents, signatureOf, type DetectContext } from "./diff";

const ME = "agent-user";

const check = (name: string, status: Check["status"], conclusion: Check["conclusion"] = null): Check => ({
  id: `id-${name}`,
  name,
  status,
  conclusion,
  detailsUrl: null,
  workflowRunId: "1",
});
const comment = (id: string, author: string, authorIsBot = false): Comment => ({
  id,
  author,
  authorIsBot,
  body: `body ${id}`,
  createdAt: "2026-12-01T00:00:00Z",
});
const thread = (id: string, comments: Comment[], extra: Partial<ReviewThread> = {}): ReviewThread => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  line: 1,
  comments,
  ...extra,
});

function snap(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    state: "OPEN",
    isDraft: false,
    headSha: "sha1",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    checks: [],
    reviews: [],
    threads: [],
    issueComments: [],
    fetchedAt: "2026-12-02T12:00:00Z",
    ...over,
  };
}

function ctx(over: { settings?: Partial<AutofixSettings>; triggers?: Partial<AutofixSettings["triggers"]>; handledKeys?: string[] } = {}): DetectContext {
  return {
    selfLogin: ME,
    baseRef: "main",
    handledKeys: over.handledKeys ?? [],
    settings: {
      ...DEFAULT_SETTINGS,
      ...over.settings,
      triggers: { ...DEFAULT_SETTINGS.triggers, ...over.triggers },
    },
  };
}

const kinds = (events: AutofixEvent[]) => events.map((e) => e.kind);

test("pending checks suppress the CI event until settled", () => {
  const pending = snap({ checks: [check("lint", "completed", "failure"), check("test", "in_progress")] });
  assert.deepEqual(detectEvents(null, pending, ctx()), []);
  const queued = snap({ checks: [check("lint", "completed", "failure"), check("test", "queued")] });
  assert.deepEqual(detectEvents(null, queued, ctx()), []);

  const done = snap({ checks: [check("test", "completed", "timed_out"), check("lint", "completed", "failure"), check("ok", "completed", "skipped")] });
  const [event] = detectEvents(pending, done, ctx());
  assert.equal(event?.kind, "ci_failed");
  assert.equal(event.key, "ci_failed:sha1:lint,test");
  assert.equal(event.kind === "ci_failed" && event.checks.length, 2);
});

test("a new push resets settling and yields a new key with the same signature", () => {
  const failedA = snap({ checks: [check("lint", "completed", "failure")] });
  const [first] = detectEvents(null, failedA, ctx());
  const pushedPending = snap({ headSha: "sha2", checks: [check("lint", "pending")] });
  assert.deepEqual(detectEvents(failedA, pushedPending, ctx({ handledKeys: [first!.key] })), []);

  const failedB = snap({ headSha: "sha2", checks: [check("lint", "completed", "failure")] });
  const [second] = detectEvents(pushedPending, failedB, ctx({ handledKeys: [first!.key] }));
  assert.equal(second?.key, "ci_failed:sha2:lint");
  assert.equal(signatureOf(second!), signatureOf(first!));
  assert.equal(signatureOf(first!), "ci_failed:lint");
});

test("checks_passed fires once per head", () => {
  const green = snap({ checks: [check("lint", "completed", "success"), check("x", "completed", "neutral")] });
  assert.deepEqual(kinds(detectEvents(null, green, ctx())), ["checks_passed"]);
  assert.deepEqual(detectEvents(green, green, ctx()), []);
  assert.deepEqual(kinds(detectEvents(green, { ...green, headSha: "sha2" }, ctx())), ["checks_passed"]);
  assert.deepEqual(detectEvents(null, snap(), ctx()), [], "no checks means nothing to report");
});

test("ci trigger off suppresses CI events", () => {
  const failed = snap({ checks: [check("lint", "completed", "failure")] });
  assert.deepEqual(detectEvents(null, failed, ctx({ triggers: { ci: false } })), []);
});

test("first snapshot reports existing change requests and unresolved threads but not issue comments", () => {
  const next = snap({
    reviews: [{ id: "R1", author: "rev", authorIsBot: false, state: "CHANGES_REQUESTED", body: "fix it", submittedAt: "t" }],
    threads: [
      thread("T1", [comment("c1", "rev")]),
      thread("T2", [comment("c2", "rev")], { isResolved: true }),
      thread("T3", [comment("c3", "rev")], { isOutdated: true }),
    ],
    issueComments: [comment("i1", "rev")],
  });
  const events = detectEvents(null, next, ctx({ triggers: { issueComments: true } }));
  assert.deepEqual(
    events.map((e) => e.key),
    ["changes_requested:R1", "review_thread:T1:c1"],
  );
});

test("a later approval or dismissal supersedes a change request", () => {
  const review = (id: string, state: string) => ({ id, author: "rev", authorIsBot: false, state, body: "", submittedAt: "t" });
  assert.deepEqual(detectEvents(null, snap({ reviews: [review("R1", "CHANGES_REQUESTED"), review("R2", "APPROVED")] }), ctx()), []);
  assert.deepEqual(
    detectEvents(null, snap({ reviews: [review("R1", "CHANGES_REQUESTED"), review("R2", "COMMENTED")] }), ctx()).map((e) => e.key),
    ["changes_requested:R1"],
  );
  assert.deepEqual(detectEvents(null, snap({ reviews: [review("R1", "DISMISSED")] }), ctx()), []);
});

test("own comments and reviews are ignored; a reviewer reply re-triggers the thread", () => {
  const replied = snap({
    reviews: [{ id: "R1", author: ME, authorIsBot: false, state: "CHANGES_REQUESTED", body: "", submittedAt: "t" }],
    threads: [thread("T1", [comment("c1", "rev"), comment("c2", ME)]), thread("T2", [comment("c3", ME)])],
  });
  assert.deepEqual(detectEvents(null, replied, ctx()), []);

  const again = snap({ threads: [thread("T1", [comment("c1", "rev"), comment("c2", ME), comment("c4", "rev")])] });
  const [event] = detectEvents(replied, again, ctx({ handledKeys: ["review_thread:T1:c1"] }));
  assert.equal(event?.key, "review_thread:T1:c4");
  assert.equal(signatureOf(event!), "review_threads:T1");
});

test("bot filter skips bot reviews, threads and issue comments only when enabled", () => {
  const prev = snap();
  const next = snap({
    reviews: [{ id: "R1", author: "bot[bot]", authorIsBot: true, state: "CHANGES_REQUESTED", body: "", submittedAt: "t" }],
    threads: [
      thread("T1", [comment("c1", "copilot", true)]),
      // Human asked, we replied, then a bot commented: still answered.
      thread("T2", [comment("c2", "rev"), comment("c3", ME), comment("c4", "copilot", true)]),
    ],
    issueComments: [comment("i1", "github-actions", true)],
  });
  const on = ctx({ settings: { ignoreBotComments: true }, triggers: { issueComments: true } });
  assert.deepEqual(detectEvents(prev, next, on), []);
  const off = ctx({ triggers: { issueComments: true } });
  assert.deepEqual(
    detectEvents(prev, next, off).map((e) => e.key),
    ["changes_requested:R1", "review_thread:T1:c1", "review_thread:T2:c4", "issue_comment:i1"],
  );
});

test("issue comments need the trigger and only count when new since prev", () => {
  const prev = snap({ issueComments: [comment("i1", "rev")] });
  const next = snap({ issueComments: [comment("i1", "rev"), comment("i2", "rev"), comment("i3", ME)] });
  assert.deepEqual(detectEvents(prev, next, ctx()), [], "off by default");
  const [event] = detectEvents(prev, next, ctx({ triggers: { issueComments: true } }));
  assert.equal(event?.kind === "issue_comments" && event.commentIds.join(), "i2");
});

test("handledKeys drop events already acted on", () => {
  const next = snap({
    checks: [check("lint", "completed", "failure")],
    threads: [thread("T1", [comment("c1", "rev")])],
    mergeable: "CONFLICTING",
  });
  const all = detectEvents(null, next, ctx());
  assert.deepEqual(kinds(all), ["ci_failed", "review_threads", "merge_conflict"]);
  assert.deepEqual(detectEvents(next, next, ctx({ handledKeys: all.map((e) => e.key) })), []);
});

test("merge conflicts: CONFLICTING only, keyed by head and base", () => {
  assert.deepEqual(detectEvents(null, snap({ mergeable: "UNKNOWN" }), ctx()), []);
  const [event] = detectEvents(null, snap({ mergeable: "CONFLICTING" }), ctx());
  assert.equal(event?.key, "merge_conflict:sha1:main");
  assert.equal(event.kind === "merge_conflict" && event.baseRef, "main");
  assert.equal(signatureOf(event), "merge_conflict:main");
  assert.deepEqual(detectEvents(null, snap({ mergeable: "CONFLICTING" }), ctx({ triggers: { mergeConflicts: false } })), []);
});

test("merged and closed are reported once and suppress everything else", () => {
  const merged = snap({ state: "MERGED", checks: [check("lint", "completed", "failure")], mergeable: "CONFLICTING" });
  const events = detectEvents(snap(), merged, ctx());
  assert.deepEqual(events, [{ kind: "merged", key: "merged", detectedAt: merged.fetchedAt }]);
  assert.deepEqual(detectEvents(merged, merged, ctx({ handledKeys: ["merged"] })), []);
  assert.deepEqual(kinds(detectEvents(null, snap({ state: "CLOSED" }), ctx())), ["closed"]);
});

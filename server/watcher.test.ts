/// <reference types="node" />
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { DEFAULT_SETTINGS, type AutofixSettings } from "../shared/settings";
import {
  WATCH_STATE_METADATA_KEY,
  type AutofixEvent,
  type PrRef,
  type PrSnapshot,
  type WatchState,
} from "../shared/types";
import { detectEvents, signatureOf } from "./diff";
import { GhUnavailableError } from "./github";
import type { PaseoApi } from "./store";
import { createWatcher, type WatcherDeps } from "./watcher";

const PR: PrRef = { owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7", headRef: "feat", baseRef: "main" };

function snapshot(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    // Consistent with ciFailed and the merge_conflict events below, so queued events stay valid.
    state: "OPEN", isDraft: false, headSha: "abc1234", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY",
    reviewDecision: null, reviews: [], threads: [], issueComments: [],
    checks: [{ id: "1", name: "lint", status: "completed", conclusion: "failure", detailsUrl: null }],
    fetchedAt: new Date().toISOString(), ...over,
  };
}

const ciFailed = (key: string): AutofixEvent => ({
  kind: "ci_failed", key, detectedAt: "t", headSha: "abc1234",
  checks: [{ id: "1", name: "lint", status: "completed", conclusion: "failure", detailsUrl: null }],
});

/** Fake daemon: agents with status and metadata, recording prompts, rows and notifications. */
function harness(
  opts: {
    settings?: Partial<AutofixSettings>;
    agentStatus?: string;
    stored?: WatchState[];
    pr?: PrRef | null;
    /** Use the real detectEvents and signatureOf from diff.ts. */
    realDiff?: boolean;
    /** Runs while failed logs are being fetched. */
    onLogs?: () => Promise<unknown>;
  } = {},
) {
  const metadata = new Map<string, Record<string, unknown>>();
  for (const s of opts.stored ?? []) metadata.set(s.agentId, { [WATCH_STATE_METADATA_KEY]: s });
  const prompts: string[] = [];
  const rows: unknown[] = [];
  const notifications: Array<{ title: string }> = [];
  const hooks: Record<string, (payload: any, ctx: any) => Promise<unknown>> = {};
  const status = opts.agentStatus ?? "idle";

  const paseo = {
    agents: {
      ref: (id: string) => ({
        status: null as string | null,
        cwd: null as string | null,
        workspaceId: null as string | null,
        metadata: null as Record<string, unknown> | null,
        async refresh() {
          this.status = status;
          this.cwd = "/repo";
          this.workspaceId = "ws";
          this.metadata = metadata.get(id) ?? {};
          return null;
        },
        async send(text: string) { prompts.push(text); },
        async setMetadata(patch: Record<string, unknown>) {
          metadata.set(id, { ...(metadata.get(id) ?? {}), ...patch });
        },
        timeline: { async append(row: unknown) { rows.push(row); return { seq: 1, epoch: "e" }; } },
      }),
      async list() {
        return {
          requestId: "r",
          entries: [...metadata].map(([id, m]) => ({ agent: { id, metadata: m, archivedAt: null, background: false } })),
          pageInfo: { nextCursor: null, hasMore: false },
        };
      },
    },
  } as unknown as PaseoApi;

  const settings = { ...DEFAULT_SETTINGS, pollIntervalSeconds: 3600, ...opts.settings };
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: settings }), subscribe: () => () => {} }),
    addHook: (name: string, fn: (payload: any, ctx: any) => Promise<unknown>) => { hooks[name] = fn; return () => {}; },
    notifications: { send: async (n: { title: string }) => { notifications.push(n); return { status: "sent", notificationId: "n" }; } },
  } as unknown as PluginServerContext;

  let nextSnapshot = snapshot();
  let nextEvents: AutofixEvent[] = [];
  let snapshotCalls = 0;
  let snapshotError: Error | null = null;
  const deps: WatcherDeps = {
    resolvePr: async () => (opts.pr === undefined ? PR : opts.pr),
    fetchSnapshot: async () => {
      snapshotCalls++;
      if (snapshotError) throw snapshotError;
      return nextSnapshot;
    },
    fetchFailedLogs: async () => {
      await opts.onLogs?.();
      return "lint failed: missing semicolon";
    },
    currentLogin: async () => "me",
    detectEvents: opts.realDiff
      ? detectEvents
      : (_prev, _next, ctx) => nextEvents.filter((e) => !ctx.handledKeys.includes(e.key)),
    signatureOf: opts.realDiff ? signatureOf : (e) => (e.kind === "ci_failed" ? "ci:lint" : e.kind),
    retryBaseMs: 1,
  };
  const watcher = createWatcher(server, deps);
  const agent = { id: "a1", cwd: "/repo", background: false, metadata: {} };
  return {
    watcher, paseo, prompts, rows, notifications, metadata,
    set: (o: { snap?: PrSnapshot; events?: AutofixEvent[]; error?: Error | null }) => {
      if (o.snap) nextSnapshot = o.snap;
      if (o.events) nextEvents = o.events;
      if (o.error !== undefined) snapshotError = o.error;
    },
    snapshotCalls: () => snapshotCalls,
    turnBefore: () => hooks["agent.turn.before"]!({ agent, turnId: "t" }, { paseo }),
    turnAfter: () => hooks["agent.turn.after"]!({ agent, turnId: "t", outcome: { kind: "completed" } }, { paseo }),
    archive: () => hooks["agent.archive.after"]!({ agent, archivedAt: "now" }, { paseo }),
  };
}

async function enabled(h: ReturnType<typeof harness>) {
  await h.watcher.use(h.paseo);
  return h.watcher.enable("a1");
}

test("events found while the agent runs are queued, then delivered in one prompt when it goes idle", async (t) => {
  const h = harness();
  t.after(() => h.watcher.dispose());
  await enabled(h);
  await h.turnBefore();

  h.set({ events: [ciFailed("ci-1")] });
  assert.equal((await h.watcher.checkNow("a1")).status, "queued");
  h.set({
    events: [
      ciFailed("ci-1"),
      ciFailed("ci-2"),
      { kind: "merge_conflict", key: "mc-1", detectedAt: "t", baseRef: "main", headSha: "x" },
    ],
  });
  const queued = await h.watcher.checkNow("a1");
  assert.deepEqual(queued.pendingEvents.map((e) => e.key), ["ci-1", "ci-2", "mc-1"]);
  assert.equal(h.prompts.length, 0, "never prompts during a running turn");

  await h.turnAfter();
  assert.equal(h.prompts.length, 1, "one prompt for the whole batch");
  assert.match(h.prompts[0]!, /Failing CI checks/);
  assert.match(h.prompts[0]!, /git merge origin\/main/);
  assert.match(h.prompts[0]!, /missing semicolon/);
  const state = (await h.watcher.status("a1"))!;
  assert.equal(state.status, "fixing");
  assert.deepEqual(state.pendingEvents, []);
  assert.equal(state.history.filter((e) => e.action === "prompted").length, 3);
  assert.deepEqual(state.attempts, { "ci:lint": 1, merge_conflict: 1 }, "one attempt per signature per prompt");
  assert.equal(h.rows.length, 3);

  await h.turnAfter();
  assert.equal((await h.watcher.status("a1"))!.status, "watching");
});

test("loop guard pauses a signature after maxAttemptsPerSignature prompts and notifies", async (t) => {
  const h = harness({ settings: { maxAttemptsPerSignature: 2 } });
  t.after(() => h.watcher.dispose());
  await enabled(h);
  for (const key of ["ci-1", "ci-2"]) {
    h.set({ events: [ciFailed(key)] });
    await h.watcher.checkNow("a1");
    await h.turnAfter();
  }
  assert.equal(h.prompts.length, 2);

  h.set({ events: [ciFailed("ci-3")] });
  const state = await h.watcher.checkNow("a1");
  assert.equal(h.prompts.length, 2, "third repeat is not prompted");
  assert.equal(state.status, "paused");
  assert.equal(state.history.at(-1)!.action, "paused");
  assert.ok(h.notifications.some((n) => n.title === "Auto-fix paused"));

  const again = await h.watcher.enable("a1");
  assert.deepEqual(again.attempts, {}, "re-enabling clears attempts");
});

test("merged PR sets done, notifies and stops the timer", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  t.after(() => {
    mock.timers.reset();
    return h.watcher.dispose();
  });
  await enabled(h);
  h.set({ snap: snapshot({ state: "MERGED" }), events: [{ kind: "merged", key: "merged", detectedAt: "t" }] });
  const state = await h.watcher.checkNow("a1");
  assert.equal(state.status, "done");
  assert.ok(h.notifications.some((n) => /merged/.test(n.title)));

  const calls = h.snapshotCalls();
  mock.timers.tick(10 * 3600_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.snapshotCalls(), calls, "no polls after done");
});

test("states stored in agent metadata are restored and polled on start", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const stored: WatchState = {
    agentId: "a1", workspaceId: "ws", cwd: "/repo", pr: PR, enabled: true, status: "watching", statusDetail: "",
    pendingEvents: [], handledKeys: [], attempts: {}, lastSnapshot: null, lastPolledAt: null, lastError: null, history: [],
  };
  const h = harness({ stored: [stored, { ...stored, agentId: "off", enabled: false }] });
  t.after(() => {
    mock.timers.reset();
    return h.watcher.dispose();
  });
  await h.watcher.use(h.paseo);
  assert.deepEqual((await h.watcher.list()).map((s) => s.agentId).sort(), ["a1", "off"]);

  h.set({ events: [ciFailed("ci-1")] });
  mock.timers.tick(0);
  for (let i = 0; i < 20 && !h.prompts.length; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.snapshotCalls(), 1, "only the enabled state polls");
  assert.equal(h.prompts.length, 1);
});

test("enable without a PR fails clearly and persists nothing", async (t) => {
  const h = harness({ pr: null });
  t.after(() => h.watcher.dispose());
  await h.watcher.use(h.paseo);
  await assert.rejects(h.watcher.enable("a1"), /No pull request found/);
  assert.equal(await h.watcher.status("a1"), null);
  assert.equal(h.metadata.get("a1")?.[WATCH_STATE_METADATA_KEY], undefined);
});

test("findPr reports the branch PR without enabling, and null when there is none", async (t) => {
  const h = harness();
  t.after(() => h.watcher.dispose());
  await h.watcher.use(h.paseo);
  assert.equal((await h.watcher.findPr("a1"))?.url, PR.url);
  assert.equal(await h.watcher.status("a1"), null);

  const none = harness({ pr: null });
  t.after(() => none.watcher.dispose());
  await none.watcher.use(none.paseo);
  assert.equal(await none.watcher.findPr("a1"), null);
});

test("gh unavailable sets status error with the fix and notifies; transient errors keep watching", async (t) => {
  const h = harness();
  t.after(() => h.watcher.dispose());
  await enabled(h);
  h.set({ error: new GhUnavailableError("gh is not authenticated", "Run gh auth login") });
  const state = await h.watcher.checkNow("a1");
  assert.equal(state.status, "error");
  assert.equal(state.statusDetail, "Run gh auth login");
  assert.ok(h.notifications.some((n) => n.title === "Auto-fix needs attention"));

  h.set({ error: null });
  assert.equal((await h.watcher.checkNow("a1")).status, "watching", "check now recovers");

  h.set({ error: new Error("HTTP 502") });
  const transient = await h.watcher.checkNow("a1");
  assert.equal(transient.status, "watching");
  assert.equal(transient.lastError, "HTTP 502");
});

test("a turn that starts while failed logs are fetched keeps the events queued for its end", async (t) => {
  let startTurn: () => Promise<unknown> = async () => {};
  const h = harness({ onLogs: () => startTurn() });
  t.after(() => h.watcher.dispose());
  await enabled(h);
  startTurn = h.turnBefore;
  h.set({ events: [ciFailed("ci-1")] });
  const state = await h.watcher.checkNow("a1");
  assert.equal(h.prompts.length, 0, "no prompt into a running turn");
  assert.equal(state.status, "queued");
  assert.deepEqual(state.attempts, {});

  startTurn = async () => {};
  await h.turnAfter();
  assert.equal(h.prompts.length, 1);
});

test("loop guard pauses after N pushes that keep failing the same checks; re-enabling retries", async (t) => {
  const h = harness({ realDiff: true, settings: { maxAttemptsPerSignature: 3 } });
  t.after(() => h.watcher.dispose());
  await enabled(h);
  const failingHead = (sha: string) =>
    snapshot({
      headSha: sha,
      mergeable: "MERGEABLE",
      checks: [
        { id: `l-${sha}`, name: "lint", status: "completed", conclusion: "failure", detailsUrl: null },
        { id: `b-${sha}`, name: "build", status: "completed", conclusion: "success", detailsUrl: null },
      ],
    });

  for (const sha of ["sha1", "sha2", "sha3"]) {
    h.set({ snap: failingHead(sha) });
    await h.watcher.checkNow("a1");
    await h.watcher.checkNow("a1"); // unchanged head: not prompted again
    await h.turnAfter();
  }
  assert.equal(h.prompts.length, 3, "one prompt per failing push");
  assert.deepEqual((await h.watcher.status("a1"))!.attempts, { "ci_failed:lint": 3 });

  h.set({ snap: failingHead("sha4") });
  const paused = await h.watcher.checkNow("a1");
  assert.equal(paused.status, "paused");
  assert.equal(h.prompts.length, 3);
  await h.watcher.checkNow("a1");
  assert.equal(h.prompts.length, 3, "a paused signature stays quiet");

  await h.watcher.enable("a1");
  await h.watcher.checkNow("a1");
  assert.equal(h.prompts.length, 4, "re-enabling retries the paused failure on the same head");
  assert.equal((await h.watcher.status("a1"))!.status, "fixing");
});

test("queued events a later poll shows are fixed or superseded are dropped, not delivered", async (t) => {
  const h = harness();
  t.after(() => h.watcher.dispose());
  await enabled(h);
  await h.turnBefore();
  const thread = { id: "th1", isResolved: false, isOutdated: false, path: "a.ts", line: 1,
    comments: [{ id: "c1", author: "bob", authorIsBot: false, body: "fix", createdAt: "t" }] };
  h.set({
    snap: snapshot({ threads: [thread] }),
    events: [
      ciFailed("ci-1"),
      { kind: "merge_conflict", key: "mc-1", detectedAt: "t", baseRef: "main", headSha: "abc1234" },
      { kind: "review_threads", key: "rt-1", detectedAt: "t", threadIds: ["th1"] },
    ],
  });
  assert.equal((await h.watcher.checkNow("a1")).pendingEvents.length, 3);

  // A new push: CI re-runs and passes, the conflict is gone, the thread got resolved.
  h.set({
    snap: snapshot({ headSha: "def5678", mergeable: "MERGEABLE", checks: [], threads: [{ ...thread, isResolved: true }] }),
    events: [],
  });
  const state = await h.watcher.checkNow("a1");
  assert.deepEqual(state.pendingEvents, []);
  assert.equal(state.status, "watching");
  await h.turnAfter();
  assert.equal(h.prompts.length, 0, "nothing stale is delivered at turn end");
});

test("at turn end only queued events still valid in the latest snapshot are delivered", async (t) => {
  const h = harness();
  t.after(() => h.watcher.dispose());
  await enabled(h);
  await h.turnBefore();
  h.set({
    events: [ciFailed("ci-1"), { kind: "merge_conflict", key: "mc-1", detectedAt: "t", baseRef: "main", headSha: "abc1234" }],
  });
  await h.watcher.checkNow("a1");
  // The conflict was resolved but CI still fails on the same head.
  h.set({ snap: snapshot({ mergeable: "MERGEABLE" }), events: [] });
  await h.watcher.checkNow("a1");
  await h.turnAfter();
  assert.equal(h.prompts.length, 1);
  assert.match(h.prompts[0]!, /Failing CI checks/);
  assert.doesNotMatch(h.prompts[0]!, /Merge conflict/);
});

test("a paused problem that clears resumes; status stays paused while another pause is active", async (t) => {
  const h = harness({ realDiff: true, settings: { maxAttemptsPerSignature: 1 } });
  t.after(() => h.watcher.dispose());
  await enabled(h);
  const head = (sha: string, lint: "failure" | "success", mergeable: "CONFLICTING" | "MERGEABLE") =>
    snapshot({
      headSha: sha,
      mergeable,
      checks: [{ id: `l-${sha}`, name: "lint", status: "completed", conclusion: lint, detailsUrl: null }],
    });

  h.set({ snap: head("sha1", "failure", "CONFLICTING") });
  await h.watcher.checkNow("a1");
  await h.turnAfter();
  assert.equal(h.prompts.length, 1, "CI and conflict in one prompt");

  h.set({ snap: head("sha2", "failure", "CONFLICTING") });
  assert.equal((await h.watcher.checkNow("a1")).status, "paused", "both signatures hit the limit");

  h.set({ snap: head("sha3", "success", "CONFLICTING") });
  let state = await h.watcher.checkNow("a1");
  assert.equal(state.status, "paused", "the conflict is still paused");
  assert.match(state.statusDetail, /merge conflict/);
  assert.equal(state.attempts["ci_failed:lint"], undefined);
  assert.deepEqual(state.history.filter((e) => e.action === "resumed").map((e) => e.event.kind), ["ci_failed"]);

  h.set({ snap: head("sha4", "success", "MERGEABLE") });
  state = await h.watcher.checkNow("a1");
  assert.equal(state.status, "watching");
  assert.equal(state.statusDetail, "");
  assert.deepEqual(state.attempts, {});
  assert.ok(h.rows.some((r) => (r as { id: string }).id.startsWith("autofix:resumed:")));

  h.set({ snap: head("sha5", "failure", "MERGEABLE") });
  state = await h.watcher.checkNow("a1");
  assert.equal(h.prompts.length, 2, "a resumed signature is prompted again");
  assert.equal(state.status, "fixing");
});

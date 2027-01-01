// Owned by author `engine`. One poll timer per watched agent covering all its PRs, a shared gh
// concurrency limiter, event queueing while the agent runs, the loop guard, timeline rows and
// notifications.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { autofixSettings, DEFAULT_SETTINGS, type AutofixSettings } from "../shared/settings";
import { TIMELINE_KIND, TIMELINE_VERSION, type TimelineData } from "../shared/timeline";
import {
  HISTORY_LIMIT,
  MAX_WATCHES,
  prName,
  type AutofixEvent,
  type HistoryAction,
  type PrRef,
  type PrSnapshot,
  type PrWatch,
  type WatchState,
} from "../shared/types";
import { detectEvents, signatureOf } from "./diff";
import { currentLogin, fetchFailedLogs, fetchSnapshot, GhUnavailableError, resolvePr } from "./github";
import { buildPrompt } from "./prompts";
import { listStates, loadState, saveState } from "./store";

export interface Watcher {
  status(agentId: string): Promise<WatchState | null>;
  /** The first bound PR, else the PR of the agent's checked-out branch, else null. Never enables. */
  findPr(agentId: string): Promise<PrRef | null>;
  /**
   * Resolve the PRs, persist an enabled WatchState and start polling. `prUrls` are added to the
   * bound PRs while enabled and replace them while disabled. Without `prUrls`, turns on every
   * bound PR plus the PR of the checked-out branch. While enabled, a new open PR on the
   * checked-out branch is added at each poll and turn end unless it was unbound before.
   */
  enable(agentId: string, prUrls?: string[]): Promise<WatchState>;
  /**
   * Stop polling and persist enabled: false, keeping the bound PRs. With `prUrls`, unbind only
   * those instead. Null when the agent was never enabled.
   */
  disable(agentId: string, prUrls?: string[]): Promise<WatchState | null>;
  /** Poll every bound PR immediately and return the resulting state. */
  checkNow(agentId: string): Promise<WatchState>;
  list(): Promise<WatchState[]>;
  /** Listen for state changes. With `agentId`, only that agent. Returns an unsubscribe function. */
  onChange(listener: (state: WatchState) => void, agentId?: string): () => void;
  /** Clear every timer and listener. Called from the server entry's cleanup. */
  dispose(): Promise<void>;
}

/** GitHub and diff functions, injectable for tests. */
export interface WatcherDeps {
  resolvePr: typeof resolvePr;
  fetchSnapshot: typeof fetchSnapshot;
  fetchFailedLogs: typeof fetchFailedLogs;
  currentLogin: typeof currentLogin;
  detectEvents: typeof detectEvents;
  signatureOf: typeof signatureOf;
  /** First retry delay after a transient failure; doubles up to the poll interval. */
  retryBaseMs: number;
}

const defaultDeps: WatcherDeps = {
  resolvePr,
  fetchSnapshot,
  fetchFailedLogs,
  currentLogin,
  detectEvents,
  signatureOf,
  retryBaseMs: 5_000,
};

const GH_CONCURRENCY = 2;
const HANDLED_KEYS_LIMIT = 500;
const UNBOUND_LIMIT = 50;
const LOG_BYTES = 12_000;
const AUTO_ENABLE_THROTTLE_MS = 5 * 60_000;
const ACTIONABLE = new Set<AutofixEvent["kind"]>([
  "ci_failed",
  "changes_requested",
  "review_threads",
  "issue_comments",
  "merge_conflict",
]);

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required"]);

/** Whether a queued event still describes the PR in `snap`, the latest snapshot. */
function stillValid(event: AutofixEvent, snap: PrSnapshot | null): boolean {
  if (!snap) return true;
  switch (event.kind) {
    case "ci_failed":
      return (
        event.headSha === snap.headSha &&
        snap.checks.some((c) => FAILED.has(c.conclusion ?? "") && event.checks.some((e) => e.name === c.name))
      );
    case "merge_conflict":
      return snap.mergeable === "CONFLICTING" && event.baseRef === (snap.baseRef ?? event.baseRef);
    case "review_threads":
      return event.threadIds.some((id) => snap.threads.some((t) => t.id === id && !t.isResolved && !t.isOutdated));
    default:
      return true;
  }
}

/** Whether the problem behind a paused event is gone in `snap`, so its signature may resume. */
function problemCleared(event: AutofixEvent, snap: PrSnapshot): boolean {
  switch (event.kind) {
    case "ci_failed": {
      const names = new Set(event.checks.map((c) => c.name));
      const settled = snap.checks.every((c) => c.status === "completed");
      return settled && !snap.checks.some((c) => names.has(c.name) && FAILED.has(c.conclusion ?? ""));
    }
    case "merge_conflict":
      return snap.mergeable === "MERGEABLE";
    case "review_threads":
      return !stillValid(event, snap);
    case "changes_requested": {
      const latest = snap.reviews.filter((r) => r.author === event.reviewer && r.state !== "COMMENTED").at(-1);
      return latest?.state !== "CHANGES_REQUESTED";
    }
    default:
      return false;
  }
}

/** PR URL without trailing path, query or case differences, for comparing what users paste. */
const prKey = (url: string) => (/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/i.exec(url)?.[0] ?? url).toLowerCase();

const failureKey = (agentId: string, pr: PrRef) => `${agentId} ${pr.url}`;

/** Finished PRs and PRs stopped on an error are not polled. */
const isLive = (watch: PrWatch) => watch.status !== "done" && watch.status !== "error";

/** Whether Auto-fix may start watching `pr`, found on the agent's branch, without being asked. */
function mayAdopt(state: WatchState | null | undefined, pr: PrRef): boolean {
  if (!state) return true;
  return (
    state.enabled &&
    !state.unbound.includes(pr.url) &&
    !state.watches.some((w) => w.pr.url === pr.url) &&
    state.watches.filter((w) => w.status !== "done").length < MAX_WATCHES
  );
}

/** A watch about to be polled for the first time, or again with its paused problems retried. */
function arm(pr: PrRef, old?: PrWatch): PrWatch {
  // Forget keys whose latest action was a pause, so re-enabling prompts for them again.
  const lastAction = new Map(old?.history.map((h) => [h.event.key, h.action]));
  return {
    pr,
    status: "idle",
    statusDetail: "",
    // Kept: a queued conversation comment is in lastSnapshot, so it would not be detected again.
    pendingEvents: old?.pendingEvents ?? [],
    handledKeys: old?.handledKeys.filter((key) => lastAction.get(key) !== "paused") ?? [],
    attempts: {},
    lastSnapshot: old?.lastSnapshot ?? null,
    lastPolledAt: old?.lastPolledAt ?? null,
    lastError: null,
    history: old?.history ?? [],
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function summarise(event: AutofixEvent, action: HistoryAction): string {
  const what: Record<AutofixEvent["kind"], string> = {
    ci_failed: "failing CI",
    changes_requested: "requested changes",
    review_threads: "new review comments",
    issue_comments: "new PR comments",
    merge_conflict: "a merge conflict",
    checks_passed: "passing checks",
    merged: "the merged PR",
    closed: "the closed PR",
  };
  if (event.kind === "checks_passed") return "All checks passed";
  if (event.kind === "merged") return "PR merged; Auto-fix stopped";
  if (event.kind === "closed") return "PR closed; Auto-fix stopped";
  if (action === "paused") return `Paused: ${what[event.kind]} kept coming back after repeated attempts`;
  if (action === "resumed") return `Resumed: ${what[event.kind]} cleared, so Auto-fix will act on it again`;
  if (event.kind === "ci_failed") {
    const n = event.checks.filter((c) => c.conclusion !== "success").length;
    return `Asked the agent to fix ${n} failing check${n === 1 ? "" : "s"}`;
  }
  return action === "prompted" ? `Asked the agent to handle ${what[event.kind]}` : `Skipped ${what[event.kind]}`;
}

export function createWatcher(server: PluginServerContext, deps: WatcherDeps = defaultDeps): Watcher {
  const settingsHandle = server.registerSettings(autofixSettings);
  const states = new Map<string, WatchState>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Consecutive transient failures per PR, by failureKey. */
  const failures = new Map<string, number>();
  /** true while a turn runs. Absent means unknown; ask the SDK. */
  const busy = new Map<string, boolean>();
  const autoEnableTried = new Map<string, number>();
  const locks = new Map<string, Promise<unknown>>();
  const listeners = new Set<{ fn: (s: WatchState) => void; agentId?: string }>();
  const removers: Array<() => void> = [];
  // Polls outlive the RPCs that start them, and Paseo revokes an RPC handler's own `paseo` once it returns.
  const { paseo } = server;
  let restored: Promise<void> | null = null;
  let selfLogin: string | null = null;
  let disposed = false;

  // Shared limiter: at most GH_CONCURRENCY gh calls in flight across every watched agent.
  let active = 0;
  const waiting: Array<() => void> = [];
  async function gh<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= GH_CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }

  /** Serialise work per agent so polls, hooks and RPCs never interleave. */
  function exclusive<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const run = (locks.get(agentId) ?? Promise.resolve()).catch(() => {}).then(fn);
    locks.set(agentId, run);
    return run;
  }

  async function readSettings(): Promise<AutofixSettings> {
    const s = await settingsHandle.read();
    return s.status === "ready" ? s.values : DEFAULT_SETTINGS;
  }

  async function commit(state: WatchState): Promise<WatchState> {
    states.set(state.agentId, state);
    try {
      await saveState(paseo, state);
    } catch (error) {
      console.error(`[auto-fix] saving state for agent ${state.agentId} failed: ${errorText(error)}`);
    }
    for (const l of listeners) if (!l.agentId || l.agentId === state.agentId) l.fn(state);
    return state;
  }

  async function notify(settings: AutofixSettings, state: WatchState, watch: PrWatch, title: string, key: string) {
    if (!settings.notify) return;
    try {
      await server.notifications.send({
        title,
        body: `${prName(watch.pr)}: ${watch.statusDetail}`,
        key: `${state.agentId}:${key}`,
        open: { type: "agent", agentId: state.agentId },
      });
    } catch (error) {
      console.error(`[auto-fix] notification failed: ${errorText(error)}`);
    }
  }

  /** Record an action in history, handledKeys and the agent timeline. Mutates `watch`. */
  async function record(agentId: string, watch: PrWatch, event: AutofixEvent, action: HistoryAction) {
    watch.history = [...watch.history, { event, action, at: new Date().toISOString() }].slice(-HISTORY_LIMIT);
    if (!watch.handledKeys.includes(event.key)) {
      watch.handledKeys = [...watch.handledKeys, event.key].slice(-HANDLED_KEYS_LIMIT);
    }
    const data: TimelineData = {
      event,
      action,
      summary: summarise(event, action),
      prUrl: watch.pr.url,
    };
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        // Event keys repeat across PRs ("merged"), and a row replaces the one with the same id.
        // A resumed row sits beside the paused row of the same event instead of replacing it.
        id: `autofix:${action === "resumed" ? "resumed:" : ""}${prName(watch.pr)}:${event.key}`,
        kind: TIMELINE_KIND,
        version: TIMELINE_VERSION,
        data,
      });
    } catch (error) {
      console.error(`[auto-fix] timeline append failed: ${errorText(error)}`);
    }
  }

  async function isIdle(agentId: string): Promise<boolean> {
    const known = busy.get(agentId);
    if (known !== undefined) return !known;
    const ref = paseo.agents.ref(agentId);
    await ref.refresh();
    return ref.status === "idle";
  }

  function stopTimer(agentId: string) {
    clearTimeout(timers.get(agentId));
    timers.delete(agentId);
  }

  /** (Re)arm the agent's timer. Settings are read here, so changes apply from the next tick. */
  async function schedule(agentId: string, delayMs?: number) {
    const intervalMs = (await readSettings()).pollIntervalSeconds * 1000;
    const watches = states.get(agentId)?.watches ?? [];
    const failed = Math.max(0, ...watches.map((w) => failures.get(failureKey(agentId, w.pr)) ?? 0));
    const wait = delayMs ?? (failed ? Math.min(deps.retryBaseMs * 2 ** (failed - 1), intervalMs) : intervalMs);
    stopTimer(agentId);
    const state = states.get(agentId);
    if (disposed || !state?.enabled || !state.watches.some(isLive)) return;
    timers.set(
      agentId,
      setTimeout(() => {
        timers.delete(agentId);
        void pollAll(agentId)
          .catch((error) => console.error(`[auto-fix] poll failed for ${agentId}: ${errorText(error)}`))
          .finally(() => schedule(agentId));
      }, wait),
    );
  }

  /**
   * Send one prompt for `events`, all from `watch`, minus signatures the loop guard has paused.
   * Mutates `watch`.
   */
  async function deliver(state: WatchState, watch: PrWatch, events: AutofixEvent[], settings: AutofixSettings) {
    const { agentId, cwd } = state;
    const { pr } = watch;
    const allowed: AutofixEvent[] = [];
    let paused = false;
    for (const event of events) {
      const sig = deps.signatureOf(event);
      if ((watch.attempts[sig] ?? 0) >= settings.maxAttemptsPerSignature) {
        await record(agentId, watch, event, "paused");
        paused = true;
        watch.statusDetail = `${summarise(event, "paused")}. Fix it yourself or re-enable Auto-fix.`;
        await notify(settings, state, watch, "Auto-fix paused", `${pr.url}:paused:${sig}`);
      } else {
        allowed.push(event);
      }
    }
    watch.pendingEvents = [];
    if (!allowed.length) {
      if (paused) watch.status = "paused";
      return;
    }
    let failedLogs = "";
    const failing = allowed.flatMap((e) => (e.kind === "ci_failed" ? e.checks : []));
    if (failing.length) {
      failedLogs = await gh(() => deps.fetchFailedLogs(cwd, pr, failing, LOG_BYTES)).catch(() => "");
    }
    // A turn may have started while the logs were fetched: keep the events for its end.
    if (busy.get(agentId)) {
      queue(watch, allowed);
      return;
    }
    const otherPrs = state.watches.filter((w) => w !== watch && w.status !== "done").map((w) => w.pr.url);
    busy.set(agentId, true);
    try {
      await paseo.agents.ref(agentId).send(buildPrompt(allowed, watch, settings, { failedLogs, otherPrs }));
    } catch (error) {
      busy.delete(agentId);
      watch.pendingEvents = allowed;
      watch.status = "queued";
      watch.lastError = `Could not prompt the agent: ${errorText(error)}`;
      return;
    }
    // One prompt is one attempt per signature, however many of its events it carried.
    for (const sig of new Set(allowed.map(deps.signatureOf))) {
      watch.attempts = { ...watch.attempts, [sig]: (watch.attempts[sig] ?? 0) + 1 };
    }
    for (const event of allowed) await record(agentId, watch, event, "prompted");
    watch.status = "fixing";
    watch.statusDetail = summarise(allowed[0]!, "prompted");
  }

  /** Paused signatures (attempts at the limit) with the event that paused each. */
  function activePauses(watch: PrWatch, settings: AutofixSettings) {
    const pauses = new Map<string, AutofixEvent>();
    for (const entry of [...watch.history].reverse()) {
      if (entry.action !== "paused") continue;
      const sig = deps.signatureOf(entry.event);
      if (!pauses.has(sig) && (watch.attempts[sig] ?? 0) >= settings.maxAttemptsPerSignature) pauses.set(sig, entry.event);
    }
    return pauses;
  }

  /** Resume every paused signature whose problem `snap` shows is gone. Mutates `watch`. */
  async function resumeCleared(agentId: string, watch: PrWatch, snap: PrSnapshot, settings: AutofixSettings) {
    for (const [sig, event] of activePauses(watch, settings)) {
      if (!problemCleared(event, snap)) continue;
      const { [sig]: _cleared, ...rest } = watch.attempts;
      watch.attempts = rest;
      await record(agentId, watch, event, "resumed");
    }
  }

  /** Status with nothing in flight: paused while any signature is paused, otherwise watching. */
  function rest(watch: PrWatch, settings: AutofixSettings) {
    const paused = [...activePauses(watch, settings).values()].at(0);
    watch.status = paused ? "paused" : "watching";
    watch.statusDetail = paused ? `${summarise(paused, "paused")}. Fix it yourself or re-enable Auto-fix.` : "";
  }

  function queue(watch: PrWatch, events: AutofixEvent[]) {
    watch.pendingEvents = events;
    watch.status = "queued";
    watch.statusDetail = `${events.length} update${events.length === 1 ? "" : "s"} waiting for the agent to finish`;
  }

  /**
   * Add a new PR on the agent's branch, then poll every bound PR, taking the agent's lock per PR so
   * hooks and RPCs run in between.
   */
  async function pollAll(agentId: string) {
    const cwd = states.get(agentId)?.cwd;
    if (cwd) await adoptBranchPr(agentId, cwd);
    for (const { pr } of states.get(agentId)?.watches ?? []) {
      await exclusive(agentId, () => pollPr(agentId, pr));
    }
  }

  async function pollPr(agentId: string, pr: PrRef): Promise<void> {
    const current = states.get(agentId);
    if (!current?.enabled) return;
    const state = structuredClone(current);
    const watch = state.watches.find((w) => w.pr.url === pr.url);
    if (!watch || !isLive(watch)) return;
    const settings = await readSettings();
    try {
      selfLogin ??= await gh(() => deps.currentLogin(state.cwd));
      const snapshot = await gh(() => deps.fetchSnapshot(state.cwd, watch.pr));
      // GitHub moves a stacked PR to a new base when its old one merges.
      watch.pr.baseRef = snapshot.baseRef ?? watch.pr.baseRef;
      const events = deps.detectEvents(watch.lastSnapshot, snapshot, {
        selfLogin,
        baseRef: watch.pr.baseRef,
        settings,
        handledKeys: watch.handledKeys,
      });
      watch.lastSnapshot = snapshot;
      watch.lastPolledAt = snapshot.fetchedAt;
      watch.lastError = null;
      failures.delete(failureKey(agentId, pr));

      const end = events.find((e) => e.kind === "merged" || e.kind === "closed");
      if (end || snapshot.state !== "OPEN") {
        if (end) await record(agentId, watch, end, "skipped");
        watch.status = "done";
        watch.statusDetail = snapshot.state === "MERGED" ? "PR merged" : "PR closed";
        watch.pendingEvents = [];
        await commit(state);
        await notify(settings, state, watch, `Auto-fix: ${watch.statusDetail}`, `${pr.url}:done`);
        return;
      }
      for (const e of events) if (e.kind === "checks_passed") await record(agentId, watch, e, "skipped");

      await resumeCleared(agentId, watch, snapshot, settings);
      watch.pendingEvents = watch.pendingEvents.filter((e) => stillValid(e, snapshot));
      const queued = new Set(watch.pendingEvents.map((e) => e.key));
      const batch = [...watch.pendingEvents, ...events.filter((e) => ACTIONABLE.has(e.kind) && !queued.has(e.key))];
      const settledStatus =
        watch.status === "idle" ||
        watch.status === "watching" ||
        watch.status === "paused" ||
        (watch.status === "queued" && !watch.pendingEvents.length) ||
        (watch.status === "fixing" && (await isIdle(agentId)));
      if (settledStatus) rest(watch, settings);
      if (batch.length) {
        if (await isIdle(agentId)) await deliver(state, watch, batch, settings);
        else queue(watch, batch);
      }
    } catch (error) {
      if (error instanceof GhUnavailableError) {
        watch.status = "error";
        watch.statusDetail = error.fix;
        watch.lastError = error.message;
        await commit(state);
        // Not keyed by PR: a missing gh login fails every PR at once and needs one notification.
        await notify(settings, state, watch, "Auto-fix needs attention", "error");
        return;
      }
      failures.set(failureKey(agentId, pr), (failures.get(failureKey(agentId, pr)) ?? 0) + 1);
      watch.lastError = errorText(error);
    }
    await commit(state);
  }

  async function onTurnAfter(agentId: string) {
    busy.set(agentId, false);
    await exclusive(agentId, async () => {
      const current = states.get(agentId);
      if (!current?.enabled) return;
      const state = structuredClone(current);
      const settings = await readSettings();
      let changed = false;
      for (const watch of state.watches) {
        if (watch.status !== "fixing" && watch.status !== "queued") continue;
        changed = true;
        // Drop queued events a later poll showed are fixed or superseded (e.g. a new push).
        watch.pendingEvents = watch.pendingEvents.filter((e) => stillValid(e, watch.lastSnapshot));
        if (!watch.pendingEvents.length) rest(watch, settings);
        // One PR per prompt: once one is delivered the agent is busy and the rest stay queued.
        else if (!busy.get(agentId)) await deliver(state, watch, watch.pendingEvents, settings);
      }
      if (changed) await commit(state);
    });
  }

  /**
   * Watch the open PR of the branch checked out in `cwd` if it is not bound yet: always while
   * Auto-fix is on, and for an agent that never used it only with `autoEnableOnPrDetected`.
   */
  async function adoptBranchPr(agentId: string, cwd: string) {
    const current = states.get(agentId);
    if (current && !current.enabled) return;
    if (!current) {
      if (!(await readSettings()).autoEnableOnPrDetected) return;
      const last = autoEnableTried.get(agentId) ?? 0;
      if (Date.now() - last < AUTO_ENABLE_THROTTLE_MS) return;
      autoEnableTried.set(agentId, Date.now());
    }
    try {
      // PRs bound by URL do not need cwd to be a repository, so a failed lookup is not an error.
      const pr = await gh(() => deps.resolvePr(cwd)).catch(() => null);
      if (!pr) return;
      // Archiving the agent drops its state while the lookups run.
      const wanted = (state?: WatchState | null) => (!current || states.has(agentId)) && mayAdopt(state, pr);
      if (!wanted(states.get(agentId))) return;
      // gh also finds a branch's merged or closed PR.
      if ((await gh(() => deps.fetchSnapshot(cwd, pr))).state !== "OPEN") return;
      await enable(agentId, [pr.url], wanted);
    } catch (error) {
      console.error(`[auto-fix] adding the branch's PR failed for ${agentId}: ${errorText(error)}`);
    }
  }

  /** Load persisted states and start their timers, once. A failed load is retried by the next call. */
  async function restore() {
    restored ??= listStates(paseo).then(
      (stored) => {
        for (const state of stored) {
          if (states.has(state.agentId)) continue;
          states.set(state.agentId, state);
          void schedule(state.agentId, 0);
        }
      },
      (error) => {
        restored = null;
        console.error(`[auto-fix] restoring states failed: ${errorText(error)}`);
      },
    );
    await restored;
  }

  /** The PRs an enable call names: `prUrls`, else every unfinished bound PR plus the branch's PR. */
  async function resolveTargets(cwd: string, prUrls: string[], bound: PrRef[]): Promise<PrRef[]> {
    try {
      if (prUrls.length) {
        return await Promise.all(
          prUrls.map(async (url) => {
            const pr = await gh(() => deps.resolvePr(cwd, url));
            if (!pr) throw new Error(`No pull request found at ${url}`);
            return pr;
          }),
        );
      }
      const branch = await gh(() => deps.resolvePr(cwd)).catch((error) => {
        // PRs bound by URL do not need cwd to be a repository or its branch to have a PR.
        if (bound.length) return null;
        throw error;
      });
      if (!branch && !bound.length) throw new Error(`No pull request found for the branch checked out in ${cwd}`);
      return branch ? [...bound, branch] : bound;
    } catch (error) {
      if (error instanceof GhUnavailableError) throw new Error(`${error.message}. ${error.fix}`);
      throw error;
    }
  }

  /** `allowed` checks an existing state under the agent's lock; when it says no, nothing changes. */
  async function enable(
    agentId: string,
    prUrls: string[] = [],
    allowed: (current: WatchState) => boolean = () => true,
  ): Promise<WatchState> {
    return exclusive(agentId, async () => {
      const ref = paseo.agents.ref(agentId);
      await ref.refresh();
      const cwd = ref.cwd;
      if (!cwd) throw new Error(`Agent ${agentId} was not found`);
      const previous = states.get(agentId) ?? (await loadState(paseo, agentId));
      if (previous && !allowed(previous)) return previous;
      const bound = previous?.watches ?? [];
      const unfinished = bound.filter((w) => w.status !== "done");
      const targets = await resolveTargets(cwd, prUrls, unfinished.map((w) => w.pr));

      // Named PRs are (re)armed. Others stay as they are while Auto-fix is on, and drop off the
      // list when they are finished or Auto-fix was off.
      const byUrl = new Map(targets.map((pr) => [pr.url, pr]));
      const watches: PrWatch[] = [];
      for (const watch of bound) {
        const pr = byUrl.get(watch.pr.url);
        if (pr) watches.push(arm(pr, watch));
        else if (previous?.enabled && watch.status !== "done") watches.push(watch);
        byUrl.delete(watch.pr.url);
      }
      for (const pr of byUrl.values()) watches.push(arm(pr));
      if (watches.length > MAX_WATCHES) {
        throw new Error(`Auto-fix can watch up to ${MAX_WATCHES} pull requests per agent, and this would make ${watches.length}`);
      }

      for (const pr of targets) failures.delete(failureKey(agentId, pr));
      const unbound = (previous?.unbound ?? []).filter((url) => !targets.some((pr) => pr.url === url));
      const state = await commit({ agentId, workspaceId: ref.workspaceId, cwd, enabled: true, watches, unbound });
      await schedule(agentId, 0);
      return state;
    });
  }

  /** Forget the PRs at `prUrls`; Auto-fix turns off when none is left. */
  function unbind(state: WatchState, prUrls: string[]): WatchState {
    const keys = new Set(prUrls.map(prKey));
    const removed = state.watches.filter((w) => keys.has(prKey(w.pr.url)));
    for (const url of prUrls) {
      if (!removed.some((w) => prKey(w.pr.url) === prKey(url))) throw new Error(`Auto-fix is not watching ${url}`);
    }
    for (const { pr } of removed) failures.delete(failureKey(state.agentId, pr));
    const watches = state.watches.filter((w) => !removed.includes(w));
    const unbound = [...new Set([...state.unbound, ...removed.map((w) => w.pr.url)])].slice(-UNBOUND_LIMIT);
    return { ...state, watches, unbound, enabled: state.enabled && watches.length > 0 };
  }

  removers.push(
    server.addHook("agent.turn.before", async ({ agent }) => {
      if (agent.background) return;
      busy.set(agent.id, true);
      await restore();
    }),
    server.addHook("agent.turn.after", async ({ agent }) => {
      if (agent.background) return;
      await restore();
      await onTurnAfter(agent.id);
      await adoptBranchPr(agent.id, agent.cwd);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      stopTimer(agent.id);
      states.delete(agent.id);
      busy.delete(agent.id);
      for (const key of [...failures.keys()]) if (key.startsWith(`${agent.id} `)) failures.delete(key);
    }),
  );

  void restore();

  return {
    async status(agentId) {
      await restore();
      return states.get(agentId) ?? (await loadState(paseo, agentId));
    },
    async findPr(agentId) {
      await restore();
      const bound = (states.get(agentId) ?? (await loadState(paseo, agentId)))?.watches[0];
      if (bound) return bound.pr;
      const ref = paseo.agents.ref(agentId);
      await ref.refresh();
      if (!ref.cwd) throw new Error(`Agent ${agentId} was not found`);
      const cwd = ref.cwd;
      return gh(() => deps.resolvePr(cwd));
    },
    async enable(agentId, prUrls) {
      await restore();
      return enable(agentId, prUrls);
    },
    async disable(agentId, prUrls = []) {
      await restore();
      return exclusive(agentId, async () => {
        const current = states.get(agentId) ?? (await loadState(paseo, agentId));
        if (!current) return null;
        const state = await commit(
          prUrls.length
            ? unbind(current, prUrls)
            : {
                ...current,
                enabled: false,
                watches: current.watches.map((w) =>
                  w.status === "done" ? w : { ...w, status: "idle", statusDetail: "", pendingEvents: [] },
                ),
              },
        );
        if (!state.enabled) stopTimer(agentId);
        return state;
      });
    },
    async checkNow(agentId) {
      await restore();
      const state = await exclusive(agentId, async () => {
        const current = states.get(agentId) ?? (await loadState(paseo, agentId));
        if (!current?.enabled) throw new Error("Auto-fix is not enabled for this agent");
        // An explicit check retries PRs that stopped on an error.
        const retried: WatchState = {
          ...current,
          watches: current.watches.map((w) => (w.status === "error" ? { ...w, status: "watching" } : w)),
        };
        states.set(agentId, retried);
        return retried;
      });
      await pollAll(agentId);
      await schedule(agentId);
      return states.get(agentId) ?? state;
    },
    async list() {
      await restore();
      return [...states.values()];
    },
    onChange(fn, agentId) {
      const entry = agentId ? { fn, agentId } : { fn };
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
    async dispose() {
      disposed = true;
      for (const id of [...timers.keys()]) stopTimer(id);
      for (const remove of removers) remove();
      listeners.clear();
    },
  };
}

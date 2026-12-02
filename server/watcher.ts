// Owned by author `engine`. One poll timer per watched agent, a shared gh concurrency limiter,
// event queueing while the agent runs, the loop guard, timeline rows and notifications.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { autofixSettings, DEFAULT_SETTINGS, type AutofixSettings } from "../shared/settings";
import { TIMELINE_KIND, TIMELINE_VERSION, type TimelineData } from "../shared/timeline";
import {
  HISTORY_LIMIT,
  type AutofixEvent,
  type HistoryAction,
  type PrRef,
  type PrSnapshot,
  type WatchState,
} from "../shared/types";
import { detectEvents, signatureOf } from "./diff";
import { currentLogin, fetchFailedLogs, fetchSnapshot, GhUnavailableError, resolvePr } from "./github";
import { buildPrompt } from "./prompts";
import { listStates, loadState, saveState, type PaseoApi } from "./store";

export interface Watcher {
  /** Hand the watcher the daemon SDK. The first call restores persisted states and timers. */
  use(paseo: PaseoApi): Promise<void>;
  status(agentId: string): Promise<WatchState | null>;
  /** The bound PR, else the PR of the agent's checked-out branch, else null. Never enables. */
  findPr(agentId: string): Promise<PrRef | null>;
  /** Resolve the PR, persist an enabled WatchState and start polling. */
  enable(agentId: string, prUrl?: string): Promise<WatchState>;
  /** Stop polling and persist enabled: false. Null when the agent was never enabled. */
  disable(agentId: string): Promise<WatchState | null>;
  /** Poll immediately and return the resulting state. */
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
      return snap.mergeable === "CONFLICTING";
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
  const failures = new Map<string, number>();
  /** true while a turn runs. Absent means unknown; ask the SDK. */
  const busy = new Map<string, boolean>();
  const autoEnableTried = new Map<string, number>();
  const locks = new Map<string, Promise<unknown>>();
  const listeners = new Set<{ fn: (s: WatchState) => void; agentId?: string }>();
  const removers: Array<() => void> = [];
  let paseo: PaseoApi | null = null;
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

  function api(): PaseoApi {
    if (!paseo) throw new Error("Auto-fix is still starting; try again in a moment");
    return paseo;
  }

  async function commit(state: WatchState): Promise<WatchState> {
    states.set(state.agentId, state);
    try {
      await saveState(api(), state);
    } catch (error) {
      console.error(`[auto-fix] saving state for agent ${state.agentId} failed: ${errorText(error)}`);
    }
    for (const l of listeners) if (!l.agentId || l.agentId === state.agentId) l.fn(state);
    return state;
  }

  async function notify(settings: AutofixSettings, state: WatchState, title: string, key: string) {
    if (!settings.notify) return;
    try {
      await server.notifications.send({
        title,
        body: state.statusDetail || state.pr?.url || "",
        key: `${state.agentId}:${key}`,
        open: { type: "agent", agentId: state.agentId },
      });
    } catch (error) {
      console.error(`[auto-fix] notification failed: ${errorText(error)}`);
    }
  }

  /** Record an action in history, handledKeys and the agent timeline. Mutates `state`. */
  async function record(state: WatchState, event: AutofixEvent, action: HistoryAction) {
    state.history = [...state.history, { event, action, at: new Date().toISOString() }].slice(-HISTORY_LIMIT);
    if (!state.handledKeys.includes(event.key)) {
      state.handledKeys = [...state.handledKeys, event.key].slice(-HANDLED_KEYS_LIMIT);
    }
    const data: TimelineData = {
      event,
      action,
      summary: summarise(event, action),
      prUrl: state.pr?.url ?? "",
    };
    try {
      await api().agents.ref(state.agentId).timeline.append({
        type: "plugin",
        // A resumed row sits beside the paused row of the same event instead of replacing it.
        id: `autofix:${action === "resumed" ? "resumed:" : ""}${event.key}`,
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
    const ref = api().agents.ref(agentId);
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
    const failed = failures.get(agentId) ?? 0;
    const wait = delayMs ?? (failed ? Math.min(deps.retryBaseMs * 2 ** (failed - 1), intervalMs) : intervalMs);
    stopTimer(agentId);
    const state = states.get(agentId);
    if (disposed || !state?.enabled || state.status === "done" || state.status === "error") return;
    timers.set(
      agentId,
      setTimeout(() => {
        timers.delete(agentId);
        void exclusive(agentId, () => poll(agentId))
          .catch((error) => console.error(`[auto-fix] poll failed for ${agentId}: ${errorText(error)}`))
          .finally(() => schedule(agentId));
      }, wait),
    );
  }

  /** Send one prompt for `events`, minus signatures the loop guard has paused. Mutates `state`. */
  async function deliver(state: WatchState, events: AutofixEvent[], settings: AutofixSettings) {
    const allowed: AutofixEvent[] = [];
    let paused = false;
    for (const event of events) {
      const sig = deps.signatureOf(event);
      if ((state.attempts[sig] ?? 0) >= settings.maxAttemptsPerSignature) {
        await record(state, event, "paused");
        paused = true;
        state.statusDetail = `${summarise(event, "paused")}. Fix it yourself or re-enable Auto-fix.`;
        await notify(settings, state, "Auto-fix paused", `paused:${sig}`);
      } else {
        allowed.push(event);
      }
    }
    state.pendingEvents = [];
    if (!allowed.length) {
      if (paused) state.status = "paused";
      return;
    }
    let failedLogs = "";
    const failing = allowed.flatMap((e) => (e.kind === "ci_failed" ? e.checks : []));
    if (failing.length && state.pr) {
      const pr = state.pr;
      failedLogs = await gh(() => deps.fetchFailedLogs(state.cwd, pr, failing, LOG_BYTES)).catch(() => "");
    }
    // A turn may have started while the logs were fetched: keep the events for its end.
    if (busy.get(state.agentId)) {
      queue(state, allowed);
      return;
    }
    busy.set(state.agentId, true);
    try {
      await api().agents.ref(state.agentId).send(buildPrompt(allowed, state, settings, { failedLogs }));
    } catch (error) {
      busy.delete(state.agentId);
      state.pendingEvents = allowed;
      state.status = "queued";
      state.lastError = `Could not prompt the agent: ${errorText(error)}`;
      return;
    }
    // One prompt is one attempt per signature, however many of its events it carried.
    for (const sig of new Set(allowed.map(deps.signatureOf))) {
      state.attempts = { ...state.attempts, [sig]: (state.attempts[sig] ?? 0) + 1 };
    }
    for (const event of allowed) await record(state, event, "prompted");
    state.status = "fixing";
    state.statusDetail = summarise(allowed[0]!, "prompted");
  }

  /** Paused signatures (attempts at the limit) with the event that paused each. */
  function activePauses(state: WatchState, settings: AutofixSettings) {
    const pauses = new Map<string, AutofixEvent>();
    for (const entry of [...state.history].reverse()) {
      if (entry.action !== "paused") continue;
      const sig = deps.signatureOf(entry.event);
      if (!pauses.has(sig) && (state.attempts[sig] ?? 0) >= settings.maxAttemptsPerSignature) pauses.set(sig, entry.event);
    }
    return pauses;
  }

  /** Resume every paused signature whose problem `snap` shows is gone. Mutates `state`. */
  async function resumeCleared(state: WatchState, snap: PrSnapshot, settings: AutofixSettings) {
    for (const [sig, event] of activePauses(state, settings)) {
      if (!problemCleared(event, snap)) continue;
      const { [sig]: _cleared, ...rest } = state.attempts;
      state.attempts = rest;
      await record(state, event, "resumed");
    }
  }

  /** Status with nothing in flight: paused while any signature is paused, otherwise watching. */
  function rest(state: WatchState, settings: AutofixSettings) {
    const paused = [...activePauses(state, settings).values()].at(0);
    state.status = paused ? "paused" : "watching";
    state.statusDetail = paused ? `${summarise(paused, "paused")}. Fix it yourself or re-enable Auto-fix.` : "";
  }

  /** Deliver now when idle, otherwise queue. Mutates `state`. */
  async function act(state: WatchState, events: AutofixEvent[], settings: AutofixSettings) {
    if (!events.length) return;
    if (await isIdle(state.agentId)) await deliver(state, events, settings);
    else queue(state, events);
  }

  function queue(state: WatchState, events: AutofixEvent[]) {
    state.pendingEvents = events;
    state.status = "queued";
    state.statusDetail = `${events.length} update${events.length === 1 ? "" : "s"} waiting for the agent to finish`;
  }

  async function poll(agentId: string): Promise<WatchState> {
    const current = states.get(agentId);
    if (!current) throw new Error("Auto-fix is not enabled for this agent");
    if (!current.enabled || !current.pr || current.status === "done") return current;
    const state = structuredClone(current);
    const pr = current.pr;
    const settings = await readSettings();
    try {
      selfLogin ??= await gh(() => deps.currentLogin(state.cwd));
      const snapshot = await gh(() => deps.fetchSnapshot(state.cwd, pr));
      const events = deps.detectEvents(state.lastSnapshot, snapshot, {
        selfLogin,
        baseRef: pr.baseRef,
        settings,
        handledKeys: state.handledKeys,
      });
      state.lastSnapshot = snapshot;
      state.lastPolledAt = snapshot.fetchedAt;
      state.lastError = null;
      failures.delete(agentId);

      const end = events.find((e) => e.kind === "merged" || e.kind === "closed");
      if (end || snapshot.state !== "OPEN") {
        if (end) await record(state, end, "skipped");
        state.status = "done";
        state.statusDetail = snapshot.state === "MERGED" ? "PR merged" : "PR closed";
        state.pendingEvents = [];
        stopTimer(agentId);
        await commit(state);
        await notify(settings, state, `Auto-fix: ${state.statusDetail}`, "done");
        return state;
      }
      for (const e of events) if (e.kind === "checks_passed") await record(state, e, "skipped");

      await resumeCleared(state, snapshot, settings);
      state.pendingEvents = state.pendingEvents.filter((e) => stillValid(e, snapshot));
      const queued = new Set(state.pendingEvents.map((e) => e.key));
      const batch = [...state.pendingEvents, ...events.filter((e) => ACTIONABLE.has(e.kind) && !queued.has(e.key))];
      const settledStatus =
        state.status === "idle" ||
        state.status === "error" ||
        state.status === "watching" ||
        state.status === "paused" ||
        (state.status === "queued" && !state.pendingEvents.length) ||
        (state.status === "fixing" && (await isIdle(agentId)));
      if (settledStatus) rest(state, settings);
      await act(state, batch, settings);
    } catch (error) {
      if (error instanceof GhUnavailableError) {
        state.status = "error";
        state.statusDetail = error.fix;
        state.lastError = error.message;
        stopTimer(agentId);
        await commit(state);
        await notify(settings, state, "Auto-fix needs attention", "error");
        return state;
      }
      failures.set(agentId, (failures.get(agentId) ?? 0) + 1);
      state.lastError = errorText(error);
    }
    return commit(state);
  }

  async function onTurnAfter(agentId: string) {
    busy.set(agentId, false);
    await exclusive(agentId, async () => {
      const current = states.get(agentId);
      if (!current?.enabled || current.status === "done") return;
      const state = structuredClone(current);
      // Drop queued events a later poll showed are fixed or superseded (e.g. a new push).
      state.pendingEvents = state.pendingEvents.filter((e) => stillValid(e, state.lastSnapshot));
      if (state.pendingEvents.length) {
        await deliver(state, state.pendingEvents, await readSettings());
      } else if (state.status === "fixing" || state.status === "queued") {
        rest(state, await readSettings());
      } else {
        return;
      }
      await commit(state);
    });
  }

  async function maybeAutoEnable(agentId: string, cwd: string) {
    if (states.has(agentId) || !(await readSettings()).autoEnableOnPrDetected) return;
    const last = autoEnableTried.get(agentId) ?? 0;
    if (Date.now() - last < AUTO_ENABLE_THROTTLE_MS) return;
    autoEnableTried.set(agentId, Date.now());
    const pr = await gh(() => deps.resolvePr(cwd)).catch(() => null);
    if (pr && !states.has(agentId)) {
      await enable(agentId, pr.url).catch((error) =>
        console.error(`[auto-fix] auto-enable failed for ${agentId}: ${errorText(error)}`),
      );
    }
  }

  async function use(next: PaseoApi) {
    paseo ??= next;
    restored ??= listStates(next).then(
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

  async function enable(agentId: string, prUrl?: string): Promise<WatchState> {
    return exclusive(agentId, async () => {
      const ref = api().agents.ref(agentId);
      await ref.refresh();
      const cwd = ref.cwd;
      if (!cwd) throw new Error(`Agent ${agentId} was not found`);
      let pr;
      try {
        pr = await gh(() => deps.resolvePr(cwd, prUrl));
      } catch (error) {
        if (error instanceof GhUnavailableError) throw new Error(`${error.message}. ${error.fix}`);
        throw error;
      }
      if (!pr) throw new Error(prUrl ? `No pull request found at ${prUrl}` : `No pull request found for the branch checked out in ${cwd}`);
      const previous = states.get(agentId) ?? (await loadState(api(), agentId));
      const samePr = previous?.pr?.url === pr.url;
      // Re-enabling retries paused problems: forget keys whose latest action was a pause.
      const lastAction = new Map(previous?.history.map((h) => [h.event.key, h.action]));
      const retry = (key: string) => lastAction.get(key) !== "paused";
      failures.delete(agentId);
      await commit({
        agentId,
        workspaceId: ref.workspaceId,
        cwd,
        pr,
        enabled: true,
        status: "idle",
        statusDetail: "",
        pendingEvents: [],
        handledKeys: samePr ? previous.handledKeys.filter(retry) : [],
        attempts: {},
        lastSnapshot: samePr ? previous.lastSnapshot : null,
        lastPolledAt: samePr ? previous.lastPolledAt : null,
        lastError: null,
        history: previous?.history ?? [],
      });
      await schedule(agentId, 0);
      return states.get(agentId)!;
    });
  }

  removers.push(
    server.addHook("agent.turn.before", async ({ agent }, ctx) => {
      if (agent.background) return;
      busy.set(agent.id, true);
      await use(ctx.paseo);
    }),
    server.addHook("agent.turn.after", async ({ agent }, ctx) => {
      if (agent.background) return;
      await use(ctx.paseo);
      await onTurnAfter(agent.id);
      await maybeAutoEnable(agent.id, agent.cwd);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      stopTimer(agent.id);
      states.delete(agent.id);
      busy.delete(agent.id);
      failures.delete(agent.id);
    }),
  );

  return {
    use,
    async status(agentId) {
      return states.get(agentId) ?? (await loadState(api(), agentId));
    },
    async findPr(agentId) {
      const bound = (states.get(agentId) ?? (await loadState(api(), agentId)))?.pr;
      if (bound) return bound;
      const ref = api().agents.ref(agentId);
      await ref.refresh();
      if (!ref.cwd) throw new Error(`Agent ${agentId} was not found`);
      const cwd = ref.cwd;
      return gh(() => deps.resolvePr(cwd));
    },
    enable,
    async disable(agentId) {
      return exclusive(agentId, async () => {
        stopTimer(agentId);
        const current = states.get(agentId) ?? (await loadState(api(), agentId));
        if (!current) return null;
        return commit({ ...current, enabled: false, status: "idle", statusDetail: "Auto-fix is off", pendingEvents: [] });
      });
    },
    async checkNow(agentId) {
      const state = await exclusive(agentId, async () => {
        if (!states.has(agentId)) {
          const stored = await loadState(api(), agentId);
          if (stored) states.set(agentId, stored);
        }
        const current = states.get(agentId);
        if (!current?.enabled) throw new Error("Auto-fix is not enabled for this agent");
        // An explicit check retries a state that stopped on an error.
        if (current.status === "error") states.set(agentId, { ...current, status: "watching" });
        return poll(agentId);
      });
      await schedule(agentId);
      return state;
    },
    async list() {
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

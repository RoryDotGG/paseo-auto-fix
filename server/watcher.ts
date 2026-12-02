// Owned by author `engine`. One poll timer per watched agent, a shared gh concurrency limiter,
// event queueing while the agent runs, the loop guard, timeline rows and notifications.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { WatchState } from "../shared/types";

export interface Watcher {
  status(agentId: string): Promise<WatchState | null>;
  /** Resolve the PR, persist an enabled WatchState and start polling. */
  enable(agentId: string, prUrl?: string): Promise<WatchState>;
  /** Stop polling and persist enabled: false. Null when the agent was never enabled. */
  disable(agentId: string): Promise<WatchState | null>;
  /** Poll immediately and return the resulting state. */
  checkNow(agentId: string): Promise<WatchState>;
  list(): Promise<WatchState[]>;
  /**
   * Listen for state changes. With `agentId`, only that agent. Returns an unsubscribe function.
   * Backs the `autofix.changes` subscription.
   */
  onChange(listener: (state: WatchState) => void, agentId?: string): () => void;
  /** Clear every timer and listener. Called from the server entry's cleanup. */
  dispose(): Promise<void>;
}

/**
 * Build the watcher and register its hooks on `server`: `agent.turn.after` (deliver queued events
 * when idle), `agent.archive.after` (stop and drop the timer) and, when
 * `autoEnableOnPrDetected` is on, whatever hook detects a new PR. Registers autofixSettings
 * (shared/settings.ts) via server.registerSettings. Restores persisted states with
 * listStates on start.
 */
export function createWatcher(server: PluginServerContext): Watcher {
  void server;
  const notImplemented = (): never => {
    throw new Error("not implemented");
  };
  return {
    status: async () => notImplemented(),
    enable: async () => notImplemented(),
    disable: async () => notImplemented(),
    checkNow: async () => notImplemented(),
    list: async () => notImplemented(),
    onChange: () => () => {},
    dispose: async () => {},
  };
}

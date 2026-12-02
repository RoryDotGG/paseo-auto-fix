// Owned by author `engine`. Persists WatchState in agent metadata so it survives restarts.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { WATCH_STATE_METADATA_KEY, type WatchState } from "../shared/types";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * Read the WatchState stored on the agent, or null when absent or invalid (validate with
 * WatchStateSchema; never trust stored data). Read it with
 * `paseo.agents.ref(agentId).refresh()` then `.metadata`.
 */
export async function loadState(paseo: PaseoApi, agentId: string): Promise<WatchState | null> {
  void paseo;
  void agentId;
  throw new Error("not implemented");
}

/** Write `state` with `paseo.agents.ref(state.agentId).setMetadata({ [KEY]: state })`. */
export async function saveState(paseo: PaseoApi, state: WatchState): Promise<void> {
  void paseo;
  void state;
  throw new Error("not implemented");
}

/** Remove the stored state (`setMetadata({ [KEY]: null })`). */
export async function clearState(paseo: PaseoApi, agentId: string): Promise<void> {
  void paseo;
  void agentId;
  throw new Error("not implemented");
}

/** Every non-archived agent on the host that has a stored WatchState. Used on plugin start. */
export async function listStates(paseo: PaseoApi): Promise<WatchState[]> {
  void paseo;
  throw new Error("not implemented");
}

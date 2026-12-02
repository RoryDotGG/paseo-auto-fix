// Owned by author `engine`. Persists WatchState in agent metadata so it survives restarts.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { WATCH_STATE_METADATA_KEY, WatchStateSchema, type WatchState } from "../shared/types";

export type PaseoApi = PluginHandlerContext["paseo"];

function parse(value: unknown): WatchState | null {
  const parsed = WatchStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The WatchState stored on the agent, or null when absent or invalid. */
export async function loadState(paseo: PaseoApi, agentId: string): Promise<WatchState | null> {
  const ref = paseo.agents.ref(agentId);
  await ref.refresh();
  return parse(ref.metadata?.[WATCH_STATE_METADATA_KEY]);
}

export async function saveState(paseo: PaseoApi, state: WatchState): Promise<void> {
  await paseo.agents.ref(state.agentId).setMetadata({ [WATCH_STATE_METADATA_KEY]: state });
}

export async function clearState(paseo: PaseoApi, agentId: string): Promise<void> {
  await paseo.agents.ref(agentId).setMetadata({ [WATCH_STATE_METADATA_KEY]: null });
}

/** Every non-archived, non-background agent on the host that has a valid stored WatchState. */
export async function listStates(paseo: PaseoApi): Promise<WatchState[]> {
  const states: WatchState[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of page.entries) {
      if (agent.archivedAt || agent.background) continue;
      const state = parse(agent.metadata?.[WATCH_STATE_METADATA_KEY]);
      if (state) states.push(state);
    }
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return states;
}

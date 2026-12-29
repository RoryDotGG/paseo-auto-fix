// Owned by author `engine`. Persists WatchState in agent metadata so it survives restarts.
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { PrRefSchema, PrWatchSchema, WATCH_STATE_METADATA_KEY, WatchStateSchema, type WatchState } from "../shared/types";

export type PaseoApi = PluginHandlerContext["paseo"];

/** The state as stored up to 0.2.x, when an agent watched one PR. */
const SinglePrStateSchema = WatchStateSchema.omit({ watches: true })
  .extend(PrWatchSchema.shape)
  .extend({ pr: PrRefSchema.nullable() });

function parse(value: unknown): WatchState | null {
  const parsed = WatchStateSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const single = SinglePrStateSchema.safeParse(value);
  if (!single.success) return null;
  const { agentId, workspaceId, cwd, enabled, pr, ...watch } = single.data;
  return { agentId, workspaceId, cwd, enabled, watches: pr ? [{ ...watch, pr }] : [], unbound: [] };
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

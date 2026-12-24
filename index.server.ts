import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgentTools } from "./server/tools";
import { createWatcher } from "./server/watcher";
import {
  changesSubscription,
  checkNowRpc,
  disableRpc,
  enableRpc,
  findPrRpc,
  listRpc,
  statusRpc,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  const watcher = createWatcher(server);
  const tools = createAgentTools(watcher);

  // The server context carries no SDK, so each entry point hands its `paseo` to the watcher.
  // The first one restores persisted states and timers.
  server.handle(statusRpc, async ({ agentId }, { paseo }) => {
    await watcher.use(paseo);
    return watcher.status(agentId);
  });
  server.handle(findPrRpc, async ({ agentId }, { paseo }) => {
    await watcher.use(paseo);
    return watcher.findPr(agentId);
  });
  server.handle(enableRpc, async ({ agentId, prUrls }, { paseo }) => {
    await watcher.use(paseo);
    return watcher.enable(agentId, prUrls);
  });
  server.handle(disableRpc, async ({ agentId, prUrls }, { paseo }) => {
    await watcher.use(paseo);
    return watcher.disable(agentId, prUrls);
  });
  server.handle(checkNowRpc, async ({ agentId }, { paseo }) => {
    await watcher.use(paseo);
    return watcher.checkNow(agentId);
  });
  server.handle(listRpc, async (_input, { paseo }) => {
    await watcher.use(paseo);
    return watcher.list();
  });
  // Not async: a handler's settled promise would close the subscription.
  server.handle(changesSubscription, ({ agentId }, { push, signal, paseo }) => {
    const stop = watcher.onChange((state) => void push(state), agentId);
    signal.addEventListener("abort", stop, { once: true });
    void (async () => {
      await watcher.use(paseo);
      const current = agentId ? [await watcher.status(agentId)] : await watcher.list();
      for (const state of current) if (state) void push(state);
    })().catch((error) => console.error(`[auto-fix] subscription start failed: ${String(error)}`));
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.background) return;
    // Restore in the background: this hook must not wait on writes to the agent being opened.
    void watcher.use(paseo);
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return () => watcher.dispose();
}

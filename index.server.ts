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

  server.handle(statusRpc, ({ agentId }) => watcher.status(agentId));
  server.handle(findPrRpc, ({ agentId }) => watcher.findPr(agentId));
  server.handle(enableRpc, ({ agentId, prUrls }) => watcher.enable(agentId, prUrls));
  server.handle(disableRpc, ({ agentId, prUrls }) => watcher.disable(agentId, prUrls));
  server.handle(checkNowRpc, ({ agentId }) => watcher.checkNow(agentId));
  server.handle(listRpc, () => watcher.list());
  // Not async: a handler's settled promise would close the subscription.
  server.handle(changesSubscription, ({ agentId }, { push, signal }) => {
    const stop = watcher.onChange((state) => void push(state), agentId);
    signal.addEventListener("abort", stop, { once: true });
    void (async () => {
      const current = agentId ? [await watcher.status(agentId)] : await watcher.list();
      for (const state of current) if (state) void push(state);
    })().catch((error) => console.error(`[auto-fix] subscription start failed: ${String(error)}`));
  });

  server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return () => watcher.dispose();
}

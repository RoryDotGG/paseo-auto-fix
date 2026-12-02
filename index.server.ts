import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createWatcher } from "./server/watcher";
import {
  changesSubscription,
  checkNowRpc,
  disableRpc,
  enableRpc,
  listRpc,
  statusRpc,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  const watcher = createWatcher(server);

  server.handle(statusRpc, ({ agentId }) => watcher.status(agentId));
  server.handle(enableRpc, ({ agentId, prUrl }) => watcher.enable(agentId, prUrl));
  server.handle(disableRpc, ({ agentId }) => watcher.disable(agentId));
  server.handle(checkNowRpc, ({ agentId }) => watcher.checkNow(agentId));
  server.handle(listRpc, () => watcher.list());
  server.handle(changesSubscription, ({ agentId }, { push, signal }) => {
    const stop = watcher.onChange((state) => void push(state), agentId);
    signal.addEventListener("abort", stop, { once: true });
  });

  return () => watcher.dispose();
}

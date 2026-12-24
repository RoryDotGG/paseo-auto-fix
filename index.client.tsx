import type { PluginAgentCommandContext, PluginClientContext } from "@getpaseo/plugin/client";
import { openPrUrls, parseCommand, statusHint } from "./client/format";
import { AutofixPill } from "./client/pill";
import { AutofixSettingsScreen } from "./client/settings";
import { announce, clearStates, getState, putState } from "./client/state";
import { AutofixEventCard } from "./client/timeline";
import { changesSubscription, checkNowRpc, disableRpc, enableRpc, listRpc } from "./shared/rpc";
import { TIMELINE_KIND, TIMELINE_VERSION, TimelineDataSchema } from "./shared/timeline";
import type { WatchState } from "./shared/types";

function prNames(state: WatchState): string {
  return state.watches.map((w) => `PR #${w.pr.number}`).join(", ");
}

type Rpc = PluginAgentCommandContext["rpc"];

async function enable(rpc: Rpc, agentId: string, prUrls: string[]) {
  const state = await rpc(enableRpc, { agentId, prUrls });
  putState(state);
  announce({ agentId, message: `Auto-fix on for ${prNames(state)}`, variant: "success" });
}

async function disable(rpc: Rpc, agentId: string, prUrls: string[]) {
  const state = await rpc(disableRpc, { agentId, prUrls });
  putState(state);
  const message = state?.enabled ? `Auto-fix still on for ${prNames(state)}` : "Auto-fix off";
  announce({ agentId, message, variant: "info" });
}

export default function contribute(client: PluginClientContext) {
  const lifetime = new AbortController();

  void client
    .rpc(listRpc, {})
    .then((states) => states.forEach(putState))
    .catch((error: unknown) => console.error("[auto-fix] Could not load Auto-fix states", error));
  const changes = client.subscribe(changesSubscription, {}, putState, { signal: lifetime.signal });

  const removeSlash = client.addSlashCommand({
    name: "autofix",
    description: "Watch this agent's PRs and fix CI, reviews and conflicts",
    argumentHint: "[now | PR URLs | off [PR URLs]]",
    context: "agent",
    async onSubmit({ args, agent, rpc }) {
      const command = parseCommand(args);
      if (command.action === "on") return enable(rpc, agent.id, command.prUrls);
      if (command.action === "off") return disable(rpc, agent.id, command.prUrls);
      const state = await rpc(checkNowRpc, { agentId: agent.id });
      putState(state);
      const status = statusHint(state);
      announce({
        agentId: agent.id,
        message: `Checked ${prNames(state)}: ${status}`,
        variant: status === "error" ? "error" : "success",
      });
    },
  });

  const removeCommand = client.addCommandCenterItem({
    id: "toggle-auto-fix",
    title: "Toggle Auto-fix",
    icon: "Wrench",
    keywords: ["autofix", "pull request", "ci", "review"],
    context: "agent",
    async onSelect({ agent, rpc }) {
      const state = getState(agent.id);
      if (state?.enabled) await disable(rpc, agent.id, []);
      else await enable(rpc, agent.id, openPrUrls(state));
    },
  });

  // Paseo mounts the pill for every visible agent tab; each opens its own popover (getpaseo/paseo#11746).
  const removePill = client.addComposerPillItem({
    id: "auto-fix",
    title: "Auto-fix",
    Component: AutofixPill,
  });

  const removeRenderer = client.addTimelineRenderer({
    kind: TIMELINE_KIND,
    version: TIMELINE_VERSION,
    schema: TimelineDataSchema,
    Component: AutofixEventCard,
  });

  const removeSettings = client.addSettingsScreen({
    id: "auto-fix",
    title: "Auto-fix",
    icon: "Wrench",
    Component: AutofixSettingsScreen,
  });

  return () => {
    lifetime.abort();
    changes();
    removeSlash();
    removeCommand();
    removePill();
    removeRenderer();
    removeSettings();
    clearStates();
  };
}

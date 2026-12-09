import type { PluginAgentCommandContext, PluginClientContext } from "@getpaseo/plugin/client";
import { statusHint } from "./client/format";
import { AutofixPill } from "./client/pill";
import { AutofixSettingsScreen } from "./client/settings";
import { announce, clearStates, getState, putState } from "./client/state";
import { AutofixEventCard } from "./client/timeline";
import { changesSubscription, checkNowRpc, disableRpc, enableRpc, listRpc } from "./shared/rpc";
import { TIMELINE_KIND, TIMELINE_VERSION, TimelineDataSchema } from "./shared/timeline";
import type { WatchState } from "./shared/types";

const PR_URL = /^https?:\/\/\S+\/pull\/\d+/;

function prName(state: WatchState): string {
  return state.pr ? `PR #${state.pr.number}` : "the PR";
}

type Rpc = PluginAgentCommandContext["rpc"];

async function enable(rpc: Rpc, agentId: string, prUrl?: string) {
  const state = await rpc(enableRpc, prUrl ? { agentId, prUrl } : { agentId });
  putState(state);
  announce({ agentId, message: `Auto-fix on for ${prName(state)}`, variant: "success" });
}

async function disable(rpc: Rpc, agentId: string) {
  putState(await rpc(disableRpc, { agentId }));
  announce({ agentId, message: "Auto-fix off", variant: "info" });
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
    description: "Watch this agent's PR and fix CI, reviews and conflicts",
    argumentHint: "[off | now | PR URL]",
    context: "agent",
    async onSubmit({ args, agent, rpc }) {
      const arg = args.trim();
      if (arg === "") return enable(rpc, agent.id);
      if (arg === "off") return disable(rpc, agent.id);
      if (arg === "now") {
        const state = await rpc(checkNowRpc, { agentId: agent.id });
        putState(state);
        announce({
          agentId: agent.id,
          message: `Checked ${prName(state)}: ${statusHint(state)}`,
          variant: state.status === "error" ? "error" : "success",
        });
        return;
      }
      if (PR_URL.test(arg)) return enable(rpc, agent.id, arg);
      throw new Error("Usage: /autofix, /autofix off, /autofix now or /autofix <PR URL>");
    },
  });

  const removeCommand = client.addCommandCenterItem({
    id: "toggle-auto-fix",
    title: "Toggle Auto-fix",
    icon: "Wrench",
    keywords: ["autofix", "pull request", "ci", "review"],
    context: "agent",
    async onSelect({ agent, rpc }) {
      if (getState(agent.id)?.enabled) await disable(rpc, agent.id);
      else await enable(rpc, agent.id);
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

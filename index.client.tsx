import type {
  PluginAgentCommandContext,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { checkSummary, statusHint } from "./client/format";
import { AutofixPanel, PillIcon } from "./client/pill";
import { AutofixSettingsScreen } from "./client/settings";
import { announce, clearStates, getState, onStateChange, putState } from "./client/state";
import { AutofixEventCard } from "./client/timeline";
import { changesSubscription, checkNowRpc, disableRpc, enableRpc, listRpc } from "./shared/rpc";
import { TIMELINE_KIND, TIMELINE_VERSION, TimelineDataSchema } from "./shared/timeline";
import type { WatchState } from "./shared/types";

const PANEL_ID = "auto-fix";
const PR_URL = /^https?:\/\/\S+\/pull\/\d+/;

// The visible label is always "Auto-fix" so it fits the composer track; the icon shows the
// status and the title (accessible label and tooltip) carries the full text.
function pillTitle(state: WatchState | null): string {
  if (!state?.enabled) return "Auto-fix: off";
  const pr = state.pr ? `, PR #${state.pr.number}` : "";
  return `Auto-fix: ${statusHint(state)}${pr}, checks: ${checkSummary(state.lastSnapshot)}`;
}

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
  const pills = new Map<string, { workspaceId: string; title: string; pill: PluginButtonRegistration }>();
  const lifetime = new AbortController();

  const addPill = (agent: { id: string; workspaceId?: string | null; archivedAt?: string | null }) => {
    if (lifetime.signal.aborted) return;
    if (!agent.workspaceId || agent.archivedAt) return removePill(agent.id);
    if (pills.get(agent.id)?.workspaceId === agent.workspaceId) return;
    removePill(agent.id);
    const title = pillTitle(getState(agent.id));
    const target = { workspaceId: agent.workspaceId, agentId: agent.id };
    const pill = client.addComposerPill({
      id: "auto-fix",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title,
        icon: PillIcon,
        label: "Auto-fix",
        behavior: { kind: "action", onPress: () => client.openPanel(PANEL_ID, target) },
      },
    });
    pills.set(agent.id, { workspaceId: agent.workspaceId, title, pill });
  };
  const removePill = (agentId: string) => {
    pills.get(agentId)?.pill.remove();
    pills.delete(agentId);
  };

  const stopLabels = onStateChange(() => {
    for (const [agentId, entry] of pills) {
      const title = pillTitle(getState(agentId));
      if (title === entry.title) continue;
      entry.title = title;
      entry.pill.update({ title });
    }
  });

  // Pills follow the agent directory, as in Paseo's local-plugin example.
  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const agentId of [...pills.keys()]) removePill(agentId);
          for (const { agent } of entries) addPill(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") removePill(update.agentId);
          else addPill(update.agent);
        },
      });
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted) console.error("[auto-fix] Agent observation failed", error);
    });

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

  const removePanel = client.addAgentPanel({
    id: PANEL_ID,
    title: "Auto-fix",
    icon: "Wrench",
    Component: AutofixPanel,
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
    stopLabels();
    for (const agentId of [...pills.keys()]) removePill(agentId);
    removeSlash();
    removeCommand();
    removePanel();
    removeRenderer();
    removeSettings();
    clearStates();
  };
}

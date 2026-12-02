// Owned by author `engine`. Agent tools so an agent can do what the Auto-fix UI does.
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { WatchState } from "../shared/types";
import type { Watcher } from "./watcher";

function describe(state: WatchState | null) {
  if (!state) return { text: "Auto-fix has never been enabled for this agent.", structuredContent: null };
  const text = [
    `Auto-fix is ${state.enabled ? "on" : "off"} (status: ${state.status}${state.statusDetail ? `, ${state.statusDetail}` : ""}).`,
    state.pr ? `PR: ${state.pr.url}` : "",
    state.lastError ? `Last error: ${state.lastError}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, structuredContent: state };
}

export function createAgentTools(watcher: Watcher): AgentToolDefinition[] {
  return [
    defineAgentTool({
      name: "autofix_status",
      title: "Auto-fix status",
      description: "Show whether Auto-fix is watching this agent's pull request, and its current status.",
      input: z.object({}),
      async execute(_input, { agent, paseo }) {
        await watcher.use(paseo);
        return describe(await watcher.status(agent.id));
      },
    }),
    defineAgentTool({
      name: "autofix_enable",
      title: "Enable Auto-fix",
      description:
        "Enable Auto-fix for this agent: watch its pull request and prompt it to fix failing CI, review feedback and merge conflicts. Uses the PR of the checked-out branch unless prUrl is given.",
      input: z.object({ prUrl: z.string().url().optional().describe("Pull request URL to watch") }),
      async execute({ prUrl }, { agent, paseo }) {
        await watcher.use(paseo);
        return describe(await watcher.enable(agent.id, prUrl));
      },
    }),
    defineAgentTool({
      name: "autofix_disable",
      title: "Disable Auto-fix",
      description: "Stop Auto-fix watching this agent's pull request.",
      input: z.object({}),
      async execute(_input, { agent, paseo }) {
        await watcher.use(paseo);
        return describe(await watcher.disable(agent.id));
      },
    }),
  ];
}

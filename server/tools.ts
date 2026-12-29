// Owned by author `engine`. Agent tools so an agent can do what the Auto-fix UI does.
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { overallStatus, type WatchState } from "../shared/types";
import type { Watcher } from "./watcher";

function describe(state: WatchState | null) {
  if (!state) return { text: "Auto-fix has never been enabled for this agent.", structuredContent: null };
  const text = [
    `Auto-fix is ${state.enabled ? `on (status: ${overallStatus(state)})` : "off"}.`,
    ...state.watches.map((w) => {
      const status = state.enabled ? w.status : "off";
      const detail = w.statusDetail ? `, ${w.statusDetail}` : "";
      return `PR: ${w.pr.url} (${status}${detail})${w.lastError ? `. Last error: ${w.lastError}` : ""}`;
    }),
  ].join("\n");
  return { text, structuredContent: state };
}

export function createAgentTools(watcher: Watcher): AgentToolDefinition[] {
  return [
    defineAgentTool({
      name: "autofix_status",
      title: "Auto-fix status",
      description: "Show which pull requests Auto-fix is watching for this agent, and the status of each.",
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
        "Enable Auto-fix for this agent: watch its pull requests and prompt it to fix failing CI, review feedback and merge conflicts. Uses the PR of the checked-out branch unless prUrl is given. While Auto-fix is on, a new pull request on the checked-out branch is added on its own. When you open one from another branch, worktree or repository, call this with its prUrl: it is added to those already watched.",
      input: z.object({ prUrl: z.string().url().optional().describe("Pull request URL to add") }),
      async execute({ prUrl }, { agent, paseo }) {
        await watcher.use(paseo);
        return describe(await watcher.enable(agent.id, prUrl ? [prUrl] : []));
      },
    }),
    defineAgentTool({
      name: "autofix_disable",
      title: "Disable Auto-fix",
      description:
        "Turn Auto-fix off for this agent, or stop watching one pull request when prUrl is given.",
      input: z.object({ prUrl: z.string().url().optional().describe("Pull request URL to stop watching") }),
      async execute({ prUrl }, { agent, paseo }) {
        await watcher.use(paseo);
        return describe(await watcher.disable(agent.id, prUrl ? [prUrl] : []));
      },
    }),
  ];
}

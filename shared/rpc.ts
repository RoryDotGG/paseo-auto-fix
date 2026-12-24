import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { PrRefSchema, WatchStateSchema } from "./types";

const agentInput = z.object({ agentId: z.string().min(1) });
const agentPrsInput = agentInput.extend({ prUrls: z.array(z.string()).optional() });

/** Current Auto-fix state of one agent, or null when it has never been enabled. */
export const statusRpc = defineRpc({
  name: "autofix.status",
  input: agentInput,
  output: WatchStateSchema.nullable(),
});

/** The agent's first bound PR, else its branch's PR, else null. Read-only: never enables. */
export const findPrRpc = defineRpc({
  name: "autofix.find-pr",
  input: agentInput,
  output: PrRefSchema.nullable(),
});

/**
 * Enable Auto-fix. With `prUrls`, binds those PRs: added to the bound ones while Auto-fix is on,
 * replacing them while it is off. Without, turns on every bound PR plus the cwd branch's PR.
 */
export const enableRpc = defineRpc({
  name: "autofix.enable",
  input: agentPrsInput,
  output: WatchStateSchema,
});

/**
 * Without `prUrls`, disable Auto-fix and stop polling; the bound PRs are kept. With `prUrls`,
 * unbind only those. Returns null when the agent was never enabled.
 */
export const disableRpc = defineRpc({
  name: "autofix.disable",
  input: agentPrsInput,
  output: WatchStateSchema.nullable(),
});

/** Poll every bound PR now instead of waiting for the next tick. */
export const checkNowRpc = defineRpc({
  name: "autofix.check-now",
  input: agentInput,
  output: WatchStateSchema,
});

/** Every agent with a WatchState on this host. */
export const listRpc = defineRpc({
  name: "autofix.list",
  input: z.object({}),
  output: z.array(WatchStateSchema),
});

/**
 * Streams WatchState updates. With `agentId`, only that agent's updates; without, every agent's.
 * The handler pushes the current state once on subscribe, then each change.
 */
export const changesSubscription = defineSubscription({
  name: "autofix.changes",
  input: z.object({ agentId: z.string().min(1).optional() }),
  event: WatchStateSchema,
});

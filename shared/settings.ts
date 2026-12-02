import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const AutofixSettingsSchema = z.object({
  /** Seconds between PR polls for each watched agent. */
  pollIntervalSeconds: z.number().int().min(15).default(60),
  /** Which kinds of PR activity trigger a prompt. */
  triggers: z
    .object({
      ci: z.boolean().default(true),
      changesRequested: z.boolean().default(true),
      reviewComments: z.boolean().default(true),
      issueComments: z.boolean().default(false),
      mergeConflicts: z.boolean().default(true),
    })
    .prefault({}),
  /** Prompts for the same signature before Auto-fix pauses it. */
  maxAttemptsPerSignature: z.number().int().min(1).default(3),
  /** Ask the agent to reply in each review thread it handled. */
  replyToThreads: z.boolean().default(true),
  /** Ask the agent to resolve threads it addressed. */
  resolveThreads: z.boolean().default(true),
  /** Ask the agent to re-request review from reviewers who requested changes. */
  reRequestReview: z.boolean().default(true),
  /** Skip comments and reviews written by bots. */
  ignoreBotComments: z.boolean().default(false),
  /** Send Paseo notifications for paused, done and needs-attention. */
  notify: z.boolean().default(true),
  /** Enable Auto-fix automatically when an agent's branch has an open PR. */
  autoEnableOnPrDetected: z.boolean().default(false),
  /** Extra text appended to every Auto-fix prompt. */
  customInstructions: z.string().default(""),
});
export type AutofixSettings = z.infer<typeof AutofixSettingsSchema>;

export const autofixSettings = defineSettings({
  id: "autofix",
  scope: "host",
  version: 1,
  schema: AutofixSettingsSchema,
});

/** Defaults, for tests and for code paths that run before settings load. */
export const DEFAULT_SETTINGS: AutofixSettings = AutofixSettingsSchema.parse({});

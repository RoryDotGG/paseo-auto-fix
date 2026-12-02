import { z } from "zod";
import { AutofixEventSchema, HistoryActionSchema } from "./types";

/** Timeline row kind and version for one Auto-fix action. Server appends, client renders. */
export const TIMELINE_KIND = "autofix-event";
export const TIMELINE_VERSION = 1;

export const TimelineDataSchema = z.object({
  event: AutofixEventSchema,
  action: HistoryActionSchema,
  /** One line for the row, e.g. "Asked the agent to fix 2 failing checks". */
  summary: z.string(),
  prUrl: z.string(),
});
export type TimelineData = z.infer<typeof TimelineDataSchema>;

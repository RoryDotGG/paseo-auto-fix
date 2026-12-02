import type { PluginClientContext } from "@getpaseo/plugin/client";

// Owned by author `ui`: composer pill, /autofix slash command, settings screen and the
// "autofix-event" timeline renderer (shared/timeline.ts).
export default function contribute(client: PluginClientContext) {
  void client;
  return () => {};
}

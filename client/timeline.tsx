import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ExternalLink, Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { TimelineData } from "../shared/timeline";
import { ACTION_TEXT, EVENT_ICONS, prLabel } from "./format";

/** Compact card for one Auto-fix action in the agent timeline. */
export function AutofixEventCard({ item, theme, layout }: PluginTimelineItemProps<TimelineData>) {
  const { event, action, summary, prUrl } = item.data;
  const tint =
    action === "paused"
      ? theme.colors.statusWarning
      : event.kind === "checks_passed" || event.kind === "merged"
        ? theme.colors.statusSuccess
        : theme.colors.foregroundMuted;
  return (
    <View
      accessible
      accessibilityLabel={`Auto-fix: ${summary}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: layout.compact ? 6 : 8,
        paddingHorizontal: layout.compact ? 8 : 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Icon name={EVENT_ICONS[event.kind]} size={16} color={tint} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{summary}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Auto-fix · {ACTION_TEXT[action]}
        </Text>
      </View>
      {prUrl ? (
        <ExternalLink href={prUrl} accessibilityLabel={`Open ${prLabel(prUrl)} on GitHub`}>
          {prLabel(prUrl)}
        </ExternalLink>
      ) : null}
    </View>
  );
}

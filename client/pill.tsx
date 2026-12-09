import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { ComposerPill, ExternalLink, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { ActivityIndicator, Pressable, Switch, Text, View } from "react-native";
import { checkNowRpc, disableRpc, enableRpc, findPrRpc } from "../shared/rpc";
import type { WatchState } from "../shared/types";
import {
  ACTION_TEXT,
  EVENT_ICONS,
  checkCounts,
  checkSummary,
  describeEvent,
  errorMessage,
  mergeabilityText,
  prLabel,
  reviewDecisionText,
  statusHint,
  timeAgo,
} from "./format";
import { putState, useAnnouncements, useWatchState } from "./state";

type Theme = PluginComposerPillItemProps["theme"];

const STATUS_ICONS: Record<WatchState["status"], string> = {
  idle: "Eye",
  watching: "Eye",
  queued: "Clock",
  fixing: "Wrench",
  paused: "CirclePause",
  done: "CircleCheck",
  error: "CircleAlert",
};

function statusColour(state: WatchState | null, theme: Theme): string | null {
  if (!state?.enabled) return null;
  if (state.status === "error") return theme.colors.statusDanger;
  if (state.status === "paused") return theme.colors.statusWarning;
  if (state.status === "done") return theme.colors.statusSuccess;
  if (checkCounts(state.lastSnapshot).failed > 0) return theme.colors.statusDanger;
  if (state.status === "queued" || state.status === "fixing") return theme.colors.accent;
  return null;
}

// The visible label is always "Auto-fix" so it fits the composer track; the icon shows the
// status and the title (accessible label and tooltip) carries the full text.
function pillTitle(state: WatchState | null): string {
  if (!state?.enabled) return "Auto-fix: off";
  const pr = state.pr ? `, PR #${state.pr.number}` : "";
  return `Auto-fix: ${statusHint(state)}${pr}, checks: ${checkSummary(state.lastSnapshot)}`;
}

/**
 * Composer pill: its icon shape and tint show the status, and pressing it opens the Auto-fix
 * popover. Also hosts toasts for commands that run outside React.
 */
export function AutofixPill(props: PluginComposerPillItemProps) {
  const { agentId, theme, openPopover } = props;
  const state = useWatchState(agentId);
  const toast = useToast();
  useAnnouncements(agentId, toast);
  const name = state?.enabled ? STATUS_ICONS[state.status] : "Wrench";
  const tint = statusColour(state, theme);
  // Memoised so the icon only remounts when its shape or tint changes.
  const icon = useMemo(
    () =>
      function AutofixIcon({ size, color }: PluginIconProps) {
        return <Icon name={name} size={size} color={tint ?? color} />;
      },
    [name, tint],
  );
  return (
    <ComposerPill
      icon={icon}
      label="Auto-fix"
      title={pillTitle(state)}
      onPress={() => openPopover(AutofixPopover)}
    />
  );
}

/** Auto-fix popover, anchored to the pill that opened it (a bottom sheet on compact layouts). */
export function AutofixPopover(props: PluginComposerPillPopoverProps) {
  const { theme, layout, agentId } = props;
  const state = useWatchState(agentId);
  const toast = useToast();
  const enable = useRpc(enableRpc);
  const disable = useRpc(disableRpc);
  const checkNow = useRpc(checkNowRpc);
  const findPr = useRpc(findPrRpc);

  // The toggle stays hidden until a PR is bound or found on the agent's branch: enabling without
  // one only fails. Keep looking while none is found, so a PR opened later shows the toggle.
  const found = useQuery({
    queryKey: ["auto-fix", "find-pr", agentId],
    queryFn: () => findPr({ agentId }),
    enabled: !state?.pr,
    refetchInterval: (query) => (query.state.data ? false : 30_000),
  });
  const pr = state?.pr ?? found.data ?? null;

  const toggle = useMutation({
    mutationFn: (on: boolean) => (on ? enable({ agentId }) : disable({ agentId })),
    onSuccess: (next) => putState(next),
    onError: (error) => toast.error(errorMessage(error)),
  });
  const check = useMutation({
    mutationFn: () => checkNow({ agentId }),
    onSuccess: (next) => {
      putState(next);
      toast.show("Checked the PR", { variant: "success" });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const styles = useMemo(
    () => ({
      root: { gap: 10, padding: 16, width: layout.compact ? undefined : 360 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      title: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
      text: { color: theme.colors.foreground, fontSize: 13 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
      section: { gap: 4 },
      historyRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      button: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
        alignItems: "center" as const,
      },
    }),
    [theme, layout.compact],
  );

  const enabled = state?.enabled ?? false;
  const snapshot = state?.lastSnapshot ?? null;
  const history = (state?.history ?? []).slice(-5).reverse();
  const busy = toggle.isPending || check.isPending;

  return (
    <View style={styles.root}>
      <View style={styles.row}>
        <View style={{ flexShrink: 1 }}>
          <Text style={styles.title}>Auto-fix</Text>
          <Text style={styles.muted}>Status: {statusHint(state)}</Text>
        </View>
        {toggle.isPending || (!pr && found.isFetching) ? (
          <ActivityIndicator color={theme.colors.foregroundMuted} />
        ) : null}
        {pr ? (
          <Switch
            accessibilityLabel={enabled ? "Turn Auto-fix off" : "Turn Auto-fix on"}
            value={enabled}
            disabled={busy}
            onValueChange={(on) => toggle.mutate(on)}
            trackColor={{ false: theme.colors.surface2, true: theme.colors.accent }}
            thumbColor={theme.colors.surface0}
          />
        ) : null}
      </View>

      {state?.status === "error" && state.statusDetail ? (
        <Text style={styles.danger}>{state.statusDetail}</Text>
      ) : state?.statusDetail ? (
        <Text style={styles.muted}>{state.statusDetail}</Text>
      ) : null}
      {state?.lastError && state.status !== "error" ? (
        <Text style={styles.danger}>Last error: {state.lastError}</Text>
      ) : null}

      {pr ? (
        <View style={styles.section}>
          <ExternalLink href={pr.url} accessibilityLabel={`Open ${prLabel(pr.url)} on GitHub`}>
            {`${pr.owner}/${pr.repo} ${prLabel(pr.url)}`}
          </ExternalLink>
          {state?.pr ? (
            <>
              <Text style={styles.text}>Checks: {checkSummary(snapshot)}</Text>
              <Text style={styles.text}>Review: {reviewDecisionText(snapshot)}</Text>
              <Text style={styles.text}>Merge: {mergeabilityText(snapshot)}</Text>
              <Text style={styles.muted}>Last checked {timeAgo(state.lastPolledAt)}</Text>
            </>
          ) : (
            <Text style={styles.muted}>Turn on to watch this pull request.</Text>
          )}
        </View>
      ) : found.error ? (
        <Text style={styles.danger}>{errorMessage(found.error)}</Text>
      ) : (
        <Text style={styles.muted}>
          {found.isPending
            ? "Looking for this branch's pull request..."
            : "No pull request for this branch yet. Open one, or run /autofix with a PR URL."}
        </Text>
      )}

      {history.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.muted}>Recent activity</Text>
          {history.map((entry) => (
            <View key={`${entry.event.key}-${entry.at}`} style={styles.historyRow}>
              <Icon name={EVENT_ICONS[entry.event.kind]} size={14} color={theme.colors.foregroundMuted} />
              <Text style={[styles.text, { flexShrink: 1 }]} numberOfLines={1}>
                {describeEvent(entry.event)}
              </Text>
              <Text style={styles.muted}>
                {ACTION_TEXT[entry.action]}, {timeAgo(entry.at)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {enabled ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Check the pull request now"
          accessibilityState={{ disabled: busy, busy: check.isPending }}
          disabled={busy}
          onPress={() => check.mutate()}
          style={styles.button}
        >
          <Text style={styles.text}>{check.isPending ? "Checking..." : "Check now"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

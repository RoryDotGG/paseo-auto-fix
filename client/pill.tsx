import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginIconProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { ComposerPill, ExternalLink, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { ActivityIndicator, Pressable, Switch, Text, View } from "react-native";
import { checkNowRpc, disableRpc, enableRpc, findPrRpc } from "../shared/rpc";
import { overallStatus, type PrWatch, type WatchState, type WatchStatus } from "../shared/types";
import {
  ACTION_TEXT,
  EVENT_ICONS,
  checkCounts,
  checkSummary,
  describeEvent,
  errorMessage,
  mergeabilityText,
  openPrUrls,
  prLabel,
  reviewDecisionText,
  statusHint,
  statusWord,
  timeAgo,
} from "./format";
import { putState, useAnnouncements, useWatchState } from "./state";

type Theme = PluginComposerPillItemProps["theme"];

const STATUS_ICONS: Record<WatchStatus, string> = {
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
  const status = overallStatus(state);
  if (status === "error") return theme.colors.statusDanger;
  if (status === "paused") return theme.colors.statusWarning;
  if (status === "done") return theme.colors.statusSuccess;
  if (state.watches.some((w) => w.status !== "done" && checkCounts(w.lastSnapshot).failed > 0)) {
    return theme.colors.statusDanger;
  }
  if (status === "queued" || status === "fixing") return theme.colors.accent;
  return null;
}

// The visible label is always "Auto-fix" so it fits the composer track; the icon shows the
// status and the title (accessible label and tooltip) carries the full text.
function pillTitle(state: WatchState | null): string {
  if (!state?.enabled) return "Auto-fix: off";
  const [first, ...others] = state.watches;
  const prs =
    first && !others.length
      ? `PR #${first.pr.number}, checks: ${checkSummary(first.lastSnapshot)}`
      : state.watches.map((w) => `PR #${w.pr.number} ${statusWord(w.status)}`).join(", ");
  return `Auto-fix: ${statusHint(state)}, ${prs}`;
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
  const name = state?.enabled ? STATUS_ICONS[overallStatus(state)] : "Wrench";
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
  const watches = state?.watches ?? [];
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
    enabled: !watches.length,
    refetchInterval: (query) => (query.state.data ? false : 30_000),
  });
  const foundPr = watches.length ? null : (found.data ?? null);

  const toggle = useMutation({
    mutationFn: (on: boolean) => (on ? enable({ agentId, prUrls: openPrUrls(state) }) : disable({ agentId })),
    onSuccess: (next) => putState(next),
    onError: (error) => toast.error(errorMessage(error)),
  });
  const unbind = useMutation({
    mutationFn: (prUrl: string) => disable({ agentId, prUrls: [prUrl] }),
    onSuccess: (next) => putState(next),
    onError: (error) => toast.error(errorMessage(error)),
  });
  const check = useMutation({
    mutationFn: () => checkNow({ agentId }),
    onSuccess: (next) => {
      putState(next);
      toast.show(watches.length > 1 ? "Checked the PRs" : "Checked the PR", { variant: "success" });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const styles = useMemo(
    () => ({
      // Paseo clips a popover taller than the space above its pill and does not scroll it, so the
      // body between the header and "Check now" shrinks and scrolls.
      root: { gap: 10, padding: 16, width: layout.compact ? undefined : 360, flexShrink: 1 },
      body: { flexGrow: 0, flexShrink: 1 },
      bodyContent: { gap: 10 },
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
  const several = watches.length > 1;
  const history = watches
    .flatMap((w) => w.history.map((entry) => ({ ...entry, pr: w.pr })))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(-5)
    .reverse();
  const busy = toggle.isPending || check.isPending || unbind.isPending;

  // One PR shows its status in the header; several each show their own, and can be removed.
  const renderWatch = (watch: PrWatch) => {
    const { pr, lastSnapshot: snapshot } = watch;
    const [checks, review, merge] = [checkSummary(snapshot), reviewDecisionText(snapshot), mergeabilityText(snapshot)];
    // A finished PR has nothing left to act on, and GitHub stops computing its mergeability.
    // Several PRs get one unlabelled line each, without the merge state while it is unknown.
    const line = [checks, snapshot && review, snapshot && snapshot.mergeable !== "UNKNOWN" && merge].filter(Boolean).join(" · ");
    const facts =
      watch.status === "done" ? [] : several ? [line] : [`Checks: ${checks}`, `Review: ${review}`, `Merge: ${merge}`];
    const checked = `Last checked ${timeAgo(watch.lastPolledAt)}`;
    return (
      <View key={pr.url} style={styles.section}>
        <View style={styles.row}>
          <ExternalLink href={pr.url} accessibilityLabel={`Open ${prLabel(pr.url)} on GitHub`}>
            {`${pr.owner}/${pr.repo} ${prLabel(pr.url)}`}
          </ExternalLink>
          {several ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Stop watching ${prLabel(pr.url)}`}
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              hitSlop={12}
              onPress={() => unbind.mutate(pr.url)}
            >
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        {watch.statusDetail ? (
          <Text style={watch.status === "error" ? styles.danger : styles.muted}>{watch.statusDetail}</Text>
        ) : null}
        {watch.lastError && watch.status !== "error" ? (
          <Text style={styles.danger}>Last error: {watch.lastError}</Text>
        ) : null}
        {facts.map((fact) => (
          <Text key={fact} style={styles.text}>
            {fact}
          </Text>
        ))}
        <Text style={styles.muted}>
          {several && enabled ? `Status: ${statusWord(watch.status)} · ${checked}` : checked}
        </Text>
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.row}>
        <View style={{ flexShrink: 1 }}>
          <Text style={styles.title}>Auto-fix</Text>
          <Text style={styles.muted}>Status: {statusHint(state)}</Text>
        </View>
        {toggle.isPending || (!watches.length && !foundPr && found.isFetching) ? (
          <ActivityIndicator color={theme.colors.foregroundMuted} />
        ) : null}
        {watches.length || foundPr ? (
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

      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
        {watches.length ? (
          watches.map(renderWatch)
        ) : foundPr ? (
          <View style={styles.section}>
            <ExternalLink href={foundPr.url} accessibilityLabel={`Open ${prLabel(foundPr.url)} on GitHub`}>
              {`${foundPr.owner}/${foundPr.repo} ${prLabel(foundPr.url)}`}
            </ExternalLink>
            <Text style={styles.muted}>Turn on to watch this pull request.</Text>
          </View>
        ) : found.error ? (
          <Text style={styles.danger}>{errorMessage(found.error)}</Text>
        ) : (
          <Text style={styles.muted}>
            {found.isPending
              ? "Looking for this branch's pull request..."
              : "No pull request for this branch yet. Open one, or run /autofix with PR URLs."}
          </Text>
        )}
        {enabled ? <Text style={styles.muted}>Run /autofix with PR URLs to watch more.</Text> : null}

        {history.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.muted}>Recent activity</Text>
            {history.map((entry) => (
              <View key={`${entry.pr.url}-${entry.event.key}-${entry.at}`} style={styles.historyRow}>
                <Icon name={EVENT_ICONS[entry.event.kind]} size={14} color={theme.colors.foregroundMuted} />
                <Text style={[styles.text, { flexShrink: 1 }]} numberOfLines={1}>
                  {several ? `#${entry.pr.number}: ` : ""}
                  {describeEvent(entry.event)}
                </Text>
                <Text style={styles.muted}>
                  {ACTION_TEXT[entry.action]}, {timeAgo(entry.at)}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>

      {enabled ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={several ? "Check the pull requests now" : "Check the pull request now"}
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

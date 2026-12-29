# Auto-fix: behaviour specification

Auto-fix is a Paseo plugin (id `auto-fix`) that keeps an agent's pull request moving. Once enabled for an agent, it watches the PR of the agent's branch, or the PRs it is given by URL, and, whenever the agent is idle, prompts that agent to fix failing CI, address review feedback and resolve merge conflicts. It stops watching a PR when it is merged or closed.

This document is the source of truth for behaviour. The data contracts live in `shared/`; where this document and a schema disagree, raise it rather than guessing.

## Module ownership

| Path | Owner | Purpose |
| --- | --- | --- |
| `shared/types.ts` | scaffold | `PrRef`, `PrSnapshot`, `AutofixEvent`, `PrWatch`, `WatchState` |
| `shared/settings.ts` | scaffold | Settings document `autofix` |
| `shared/rpc.ts` | scaffold | RPCs `autofix.*` and the `autofix.changes` subscription |
| `shared/timeline.ts` | scaffold | Timeline row `autofix-event`, version 1 |
| `server/github.ts`, `server/diff.ts` | github | `gh` access and snapshot diffing |
| `server/watcher.ts`, `server/store.ts`, `server/prompts.ts` | engine | Polling, queueing, loop guard, persistence, prompts |
| `index.client.tsx`, `client/` | ui | Composer pill item with the Auto-fix popover, slash command, settings screen, timeline renderer |

Change a `shared/` contract only by agreement, because every author compiles against it.

## Enabling

Auto-fix is enabled per agent, in one of three ways:

1. The Auto-fix toggle in the Auto-fix popover, opened from the composer pill. Hidden until a PR is bound or found for the branch (`autofix.find-pr`).
2. The `/autofix` slash command. `/autofix` enables it for the current branch's PR and every bound PR, `/autofix <PR URLs>` enables it for those PRs, `/autofix off` disables it, and `/autofix off <PR URLs>` unbinds those PRs.
3. Automatically, when the setting `autoEnableOnPrDetected` is on and an open PR is detected for the agent's branch.

The PR is resolved from the branch checked out in the agent's working directory with `gh pr view`, or from an explicit URL. If no PR exists, enabling fails with a clear message and nothing is persisted as enabled.

Disabling stops polling and keeps the state (with `enabled: false`) so the bound PRs and their history stay visible.

### Several pull requests

An agent has one on or off state (`WatchState.enabled`) and up to `MAX_WATCHES` (10) bound PRs, in any repositories (`WatchState.watches`, one `PrWatch` each). Status, queue, handled keys, attempts, errors and history belong to the PR.

- Enabling with URLs while Auto-fix is on adds them and leaves the other PRs as they are. While it is off, they replace the bound PRs.
- Enabling without URLs turns on every unfinished bound PR plus the branch's PR. It fails only when there is neither.
- The popover switch and the Command Center toggle turn on the unfinished bound PRs, or the branch's PR when none is bound.
- Every URL must resolve, and the total must fit the limit, or nothing changes.
- Enabling drops finished PRs that it does not name.
- Unbinding a PR forgets its state and records its URL in `WatchState.unbound`. Unbinding the last one disables Auto-fix.
- While Auto-fix is on, the PR of the branch checked out in the agent's directory is added at each turn end and before each poll or check, whatever `autoEnableOnPrDetected` says. It must be open, not bound, not in `unbound`, and fit the limit. Enabling a PR removes it from `unbound`. Once every bound PR is done the timer stops, so only turn ends and explicit checks look for a new one.
- PRs opened from another branch, worktree or repository are not detected; the agent adds them with `autofix_enable`.

## Polling and persistence

While enabled, Auto-fix polls every bound, unfinished PR once per `pollIntervalSeconds` (default 60, minimum 15). Each watched agent has one timer, which polls its PRs in turn; it stops when none is left to poll. All agents share one concurrency limiter for `gh` calls so many watched agents cannot flood GitHub.

Each poll fetches a full `PrSnapshot`, compares it with the previous one (`detectEvents`), and acts on the resulting events.

The whole `WatchState` is persisted in the agent's metadata under the key `auto-fix.state`, so watching resumes after a daemon restart or plugin reload. On start, the plugin restores every stored state and restarts the timers of enabled, unfinished ones. Platform limit: the server entry receives no Paseo SDK (`PluginServerContext` has no `paseo`), so the restore runs on the plugin's first SDK contact after start: any `autofix.*` RPC, the `autofix.changes` subscription, an agent hook (`agent.open.before`, `agent.turn.before`, `agent.turn.after`) or an Auto-fix agent tool call. With the app open this happens almost at once, because its composer pill subscribes; on an unattended daemon, polling resumes only when one of those occurs. Stored data is validated against `WatchStateSchema`; the single-PR shape written up to 0.2.x is converted, and invalid data is treated as absent.

## Triggers

Each trigger can be switched off in settings (`triggers.*`).

### CI failures (`triggers.ci`)

Auto-fix acts on CI only once it has settled: no check on the current head commit is queued, pending or in progress, and at least one check has failed (`failure`, `timed_out`, `cancelled` or `action_required`). It then fetches the failed logs (`gh run view <run> --log-failed`), truncates them, and includes them in the prompt.

A new push changes the head SHA, which resets settling: Auto-fix waits for the new head's checks to settle before acting again. When all checks on a head pass, a `checks_passed` event is recorded (no prompt).

### Reviews (`triggers.changesRequested`, `triggers.reviewComments`, `triggers.issueComments`)

Auto-fix acts on:

- A new review with state `CHANGES_REQUESTED`.
- New unresolved review threads, or new comments in existing unresolved threads, written by someone other than the authenticated user.
- New PR conversation comments from others, only when `triggers.issueComments` is on (off by default).

Bot authors are skipped when `ignoreBotComments` is on.

The prompt asks the agent to:

1. Evaluate each point on its merits. Fix the valid ones; do not make changes it disagrees with merely because a reviewer asked.
2. Reply in each thread with what changed, or why no change was made (when `replyToThreads` is on).
3. Resolve the threads it addressed (when `resolveThreads` is on).
4. After pushing, re-request review from the reviewers who requested changes (when `reRequestReview` is on).

Replies must not include any AI attribution footer or signature.

### Merge conflicts (`triggers.mergeConflicts`)

When `mergeable` is `CONFLICTING`, Auto-fix asks the agent to merge the base branch into the PR branch, resolve the conflicts, run the project's checks, and push. It must not force push or rewrite history. `UNKNOWN` mergeability is not a conflict; GitHub is still computing it. The base branch is read on every poll, so a stacked PR that GitHub retargets is merged with its new base.

## Delivery and batching

Auto-fix never interrupts a running turn. If the agent is idle when events are detected on a PR, Auto-fix sends one prompt covering all of them and sets that PR's status to `fixing`. If the agent is running, the events are added to `pendingEvents` (status `queued`) and delivered together in one prompt when the agent next goes idle (the `agent.turn.after` hook). Events whose keys are already queued are not queued twice.

A prompt never mixes PRs. When several have queued events, the first in the list is delivered and the rest stay `queued` until the turn that prompt started ends. The prompt names the PR's repository and branch, because the agent may have another one checked out.

A prompt is built by `buildPrompt` from the batch, the PR's watch and the settings, with `customInstructions` appended.

## Loop guard

Each event has a signature (`signatureOf`) that is identical for repeats of the same problem, for example a CI failure with the same set of failing check names. `attempts` counts prompts per signature, separately for each PR. When a signature has been prompted `maxAttemptsPerSignature` times (default 3) and the problem is still there, Auto-fix records a `paused` history entry, sets status `paused`, notifies the user, and stops prompting for that signature. Other signatures keep working. Re-enabling Auto-fix clears the attempts.

## Ignoring our own activity

Auto-fix ignores comments and reviews written by the authenticated `gh` user (`selfLogin`), so the agent's own replies do not trigger new prompts. Every prompted or skipped event key is added to `handledKeys`, and events with a handled key are never returned again.

## Stopping

- PR merged or closed: that PR's status becomes `done`, notify the user, stop polling it.
- Agent archived (`agent.archive.after`): stop polling and drop the timer.
- Plugin stopped or reloaded: clear all timers in cleanup; states stay persisted.

## Visibility

- Every action (prompted, skipped, paused) appends a timeline row of kind `autofix-event`, version 1, to the agent's timeline, with the event, the action, a one-line summary and the PR URL. It is also recorded in `history` (last 50 entries, oldest first).
- When `notify` is on, Auto-fix sends a Paseo notification (`server.notifications.send`, Paseo 0.18 or later) for paused, done and needs-attention (for example an error the user must fix). Notifications open the agent.
- Clients follow state through the `autofix.changes` subscription and the `autofix.*` RPCs.

## Statuses

Each PR has its own status. The agent's overall status, shown by the pill, is the most urgent of them: `error`, `paused`, `fixing`, `queued`, `watching`, `idle`, then `done` (`overallStatus`).

| Status | Meaning |
| --- | --- |
| `idle` | Enabled, no PR activity needing action yet (first poll pending) |
| `watching` | Polling, nothing to do |
| `queued` | Events waiting for the agent to go idle |
| `fixing` | A prompt was sent and the agent is working on it |
| `paused` | The loop guard stopped a signature; needs the user |
| `done` | PR merged or closed |
| `error` | Auto-fix cannot continue; `statusDetail` says how to fix it |

## Errors

- `gh` missing or not authenticated: status `error` with the fix in `statusDetail` (for example "Run gh auth login"), notify, stop polling that PR until it is re-enabled or checked. Its queued events are kept.
- Transient `gh` failures (network, rate limits, 5xx): retry with exponential backoff, capped, and record `lastError`. After the cap, keep polling at the normal interval.
- Never log tokens or credentials.

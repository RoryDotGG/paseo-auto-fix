# Auto-fix for Paseo

A [Paseo](https://paseo.sh) plugin that brings Claude Desktop's PR Auto-fix to Paseo agents. Turn it on for an agent whose branch has an open GitHub pull request, or give it the links of up to 10 PRs in any repositories, and it watches them. While it is on, a new PR on the agent's checked-out branch is added too. Whenever the agent is idle, it prompts that agent to fix failing CI, address review feedback and resolve merge conflicts. It stops watching a PR when it is merged or closed.

## How it behaves

- **Polling.** Each watched agent's PRs are polled with the GitHub CLI (`gh`) every 60 seconds by default. All watched agents share one limit on concurrent `gh` calls.
- **CI.** Auto-fix waits until no check on the latest commit is still running and at least one has failed (`failure`, `timed_out`, `cancelled` or `action_required`). It then prompts the agent with the failing checks and the tail of their failed logs. A new push re-arms it.
- **Reviews.** A new "changes requested" review and new unresolved review threads from other people are passed on to the agent. The agent is asked to judge each point on its merits, fix the valid ones, reply in each thread with what changed or why not, resolve what it addressed and re-request review. Replies must carry no AI attribution footer. PR conversation comments are an opt-in trigger.
- **Merge conflicts.** When GitHub reports the PR as conflicting, the agent is asked to merge the base branch into the PR branch, resolve the conflicts, run the checks and push. It is told never to force push or rewrite history.
- **Batching.** Auto-fix never interrupts a running turn. Updates that arrive while the agent works are queued, and one PR's updates are delivered together in one prompt when the turn ends. Queued items that are no longer true by then are dropped.
- **New PRs.** While Auto-fix is on, an open PR on the branch checked out in the agent's directory is added at the end of each turn and at each poll. When every watched PR is finished, polling stops, so only turn ends and **Check now** look for one. A PR you stopped watching is not added again until you name it or run `/autofix` on its branch.
- **Several PRs.** Each prompt covers one PR and names its repository and branch. Updates for the other PRs wait for the next turn to end. Attempts, pauses and errors are tracked per PR.
- **Loop guard.** If the same problem (for example the same set of failing checks) has been prompted the maximum number of times (default 3) and is still there, Auto-fix pauses that problem and notifies you. It resumes on its own once the problem clears, or when you turn Auto-fix off and on again.
- **Own activity.** Comments and reviews by the authenticated `gh` user are ignored, so the agent's own replies do not trigger new prompts.
- **Stopping.** When a PR is merged or closed, Auto-fix marks it done, notifies you and stops polling it. Finished PRs drop off the list the next time you turn on another PR. Archiving the agent stops it too.
- **Visibility.** Each action appears as a row in the agent's timeline. Paseo notifications tell you when Auto-fix pauses, finishes or needs your attention.

## Requirements

- Paseo 0.23 or later, on both the daemon and the app, with plugins enabled.
- The GitHub CLI installed on the daemon machine and signed in (`gh auth login`). Auto-fix uses that login for every GitHub read, and the agent uses it to reply to reviews.

## Install

```sh
paseo plugin install github:RoryDotGG/paseo-auto-fix
```

Or paste `github:RoryDotGG/paseo-auto-fix` into **Settings > Plugins > Plugin source** and select **Install plugin**. Then check that `paseo plugin ls` reports `auto-fix` as `running`.

## Usage

- **Composer pill.** The Auto-fix pill above an agent's composer shows the status and opens an Auto-fix popover with the on or off switch, the PRs with their checks, and recent activity. The switch appears once the agent's branch has a pull request (or one is bound with `/autofix <PR URL>`). With several PRs, the cross beside each one stops watching it.
- **Slash command.**
  - `/autofix` watches the PR of the agent's current branch, along with every PR already bound.
  - `/autofix <PR URL> <PR URL>` watches one or more specific PRs. They are added to the bound PRs while Auto-fix is on, and replace them while it is off.
  - `/autofix now` polls immediately.
  - `/autofix off` stops watching, and `/autofix off <PR URL>` drops only that PR.
- **Command Center.** "Toggle Auto-fix" in agent context.
- **Agent tools.** Agents can call `autofix_status`, `autofix_enable` and `autofix_disable` themselves. The last two take an optional `prUrl`; calling `autofix_enable` once per URL watches several PRs, which is how an agent adds a PR it opened from another branch, worktree or repository.

## Settings

Under **Settings > Plugins > Auto-fix**.

| Setting | Default | Effect |
| --- | --- | --- |
| Poll interval | 60 s (min 15) | Time between PR polls per agent |
| Trigger: CI | On | Act on failing checks |
| Trigger: changes requested | On | Act on "changes requested" reviews |
| Trigger: review comments | On | Act on new unresolved review threads |
| Trigger: conversation comments | Off | Act on new PR conversation comments |
| Trigger: merge conflicts | On | Act when the PR conflicts with its base |
| Attempts per problem | 3 | Prompts for the same problem before pausing it |
| Reply to threads | On | Ask the agent to reply in each thread |
| Resolve threads | On | Ask the agent to resolve threads it addressed |
| Re-request review | On | Ask the agent to re-request review from people who requested changes |
| Ignore bot comments | Off | Skip reviews and comments written by bots |
| Notifications | On | Notify on pause, done and needs-attention |
| Enable automatically | Off | Turn Auto-fix on when an agent's branch has an open PR. Once on, new PRs are added whatever this setting |
| Custom instructions | Empty | Text appended to every Auto-fix prompt |

## Data

Auto-fix reads each watched PR's state, checks, failed job logs, reviews, review threads and comments from GitHub through `gh` on the daemon machine. It sends prompts, which include that PR content, only to the agent it watches, so they reach that agent's provider. It stores its state in the agent's metadata on the daemon. It does not post to GitHub itself; the agent does that when it follows the prompt.

Review bodies, review thread comments and conversation comments are quoted into the prompt whatever the author's role in the repository. The only author filters are your own `gh` login and, with **Ignore bot comments**, bot accounts; there is no collaborator check. On a public repository, or one with contributors you do not trust, anyone who can review or comment on the PR can put text in front of the agent and try to steer it. Settings apply to every watched PR, including those added on their own, so for such a repository leave Auto-fix and **Enable automatically** off, or turn off the changes requested and review comments triggers and keep conversation comments off.

## Known limits

- An agent can watch up to 10 PRs.
- Going back to 0.2.x forgets which PRs were being watched, because it cannot read the new stored state. Upgrading keeps them.
- After a daemon restart or plugin reload, watching resumes on the plugin's first contact with Paseo (for example when the app connects, or an agent starts or ends a turn), not at the moment the daemon starts.
- Large PRs are read partially: up to 100 checks, the latest 100 reviews, the latest 100 review threads with their latest 50 comments each, and the latest 100 conversation comments. Failed logs are cut to about 12 KB.
- A CI failure on an unchanged commit is prompted once; a new push re-arms it.
- GitHub cannot re-request review from bot accounts, so bot reviewers are left out of the re-request step.
- The compact (phone or narrow window) layout and operating system notification banners have not been verified.

## Development

```sh
npm install
npm run typecheck
npm test
```

Tests use Node's test runner through `tsx` and live beside the server code as `server/*.test.ts`. `SPEC.md` describes the intended behaviour in detail.

To try local changes, install the checkout by path and reload after each edit:

```sh
paseo plugin install "$PWD"
paseo plugin reload auto-fix
paseo plugin logs auto-fix
```

## Licence

MIT. See [LICENSE](LICENSE).

The icon in `assets/icon.png` uses the [Lucide](https://lucide.dev) Wrench glyph, ISC licence.

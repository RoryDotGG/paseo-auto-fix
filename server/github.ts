/// <reference types="node" />
// Owned by author `github`. All GitHub access goes through the `gh` CLI via execCommand from
// @getpaseo/plugin/server. Never log tokens or full `gh auth` output.
import { execCommand } from "@getpaseo/plugin/server";
import type { Check, Comment, PrRef, PrSnapshot, Review, ReviewThread } from "../shared/types";

/** Thrown when `gh` is missing or not authenticated. The engine maps it to status "error". */
export class GhUnavailableError extends Error {
  constructor(
    message: string,
    /** User-facing fix, e.g. "Run gh auth login". */
    readonly fix: string,
  ) {
    super(message);
    this.name = "GhUnavailableError";
  }
}

// ponytail: fixed caps instead of pagination. A PR past 100 checks/reviews/threads/comments
// only loses the oldest reviews, threads and comments; paginate if that bites.
export const SNAPSHOT_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft headRefOid baseRefName mergeable mergeStateStatus reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { id name status conclusion detailsUrl startedAt
          checkSuite { workflowRun { databaseId } } }
        ... on StatusContext { id context state targetUrl createdAt }
      } } } } } }
      reviews(last: 100) { nodes { id author { login __typename } state body submittedAt } }
      reviewThreads(last: 100) { nodes { id isResolved isOutdated path line
        comments(last: 50) { nodes { id author { login __typename } body createdAt } } } }
      comments(last: 100) { nodes { id author { login __typename } body createdAt } }
    }
  }
}`;

const PR_VIEW_FIELDS = "number,url,headRefName,baseRefName";

// ---------- process execution ----------

async function gh(cwd: string, args: string[], timeout = 60_000): Promise<string> {
  try {
    const { stdout } = await execCommand("gh", args, { cwd, timeout, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw classifyGhError(error);
  }
}

/** Map a failed `gh` invocation to GhUnavailableError (needs the user) or a transient Error. */
export function classifyGhError(error: unknown): Error {
  const err = error as { code?: unknown; stderr?: unknown; message?: unknown };
  if (err.code === "ENOENT") {
    return new GhUnavailableError(
      "The GitHub CLI (gh) is not installed or not on the Paseo daemon's PATH.",
      "Install gh from https://cli.github.com and restart Paseo",
    );
  }
  const stderr = typeof err.stderr === "string" ? err.stderr : "";
  if (err.code === 4 || /gh auth login|not logged in|authentication required|bad credentials|HTTP 401/i.test(stderr)) {
    return new GhUnavailableError("gh is not authenticated.", "Run gh auth login");
  }
  const detail = stderr.trim().split("\n")[0] || (typeof err.message === "string" ? err.message : "unknown error");
  return new Error(`gh failed: ${detail}`);
}

/**
 * Find the PR for the branch checked out in `cwd` (`gh pr view --json ...`), or the PR at
 * `prUrl` when given. Returns null when the branch has no PR.
 * Throws GhUnavailableError when gh is missing or unauthenticated; other errors are transient.
 */
export async function resolvePr(cwd: string, prUrl?: string): Promise<PrRef | null> {
  const args = ["pr", "view", ...(prUrl ? [prUrl] : []), "--json", PR_VIEW_FIELDS];
  let stdout: string;
  try {
    stdout = await gh(cwd, args);
  } catch (error) {
    if (!(error instanceof GhUnavailableError) && /no pull requests found/i.test(error instanceof Error ? error.message : "")) {
      return null;
    }
    throw error;
  }
  return parsePrView(JSON.parse(stdout));
}

/**
 * Read the full current state of `pr`: state, head SHA, mergeability, review decision, checks on
 * the head commit, reviews, review threads (GraphQL) and issue comments. `fetchedAt` is now.
 */
export async function fetchSnapshot(cwd: string, pr: PrRef): Promise<PrSnapshot> {
  const stdout = await gh(cwd, [
    "api", "graphql", "--hostname", hostOf(pr),
    "-f", `query=${SNAPSHOT_QUERY}`,
    "-f", `owner=${pr.owner}`, "-f", `name=${pr.repo}`, "-F", `number=${pr.number}`,
  ]);
  return parseSnapshot(JSON.parse(stdout), new Date().toISOString());
}

/**
 * Failed-step logs for `checks` (`gh run view <workflowRunId> --log-failed`), concatenated with a
 * header per check and truncated to `maxBytes` UTF-8 bytes, keeping the tail of each log.
 * Checks without a workflowRunId contribute their detailsUrl only. Never throws for a single
 * missing log; returns what it could read.
 */
export async function fetchFailedLogs(
  cwd: string,
  pr: PrRef,
  checks: Check[],
  maxBytes: number,
): Promise<string> {
  const sections: LogSection[] = [];
  const runs = new Map<string, string[]>();
  for (const check of checks) {
    if (!check.workflowRunId) {
      sections.push({ header: `## ${check.name}`, body: check.detailsUrl ?? "(no details URL)" });
      continue;
    }
    runs.set(check.workflowRunId, [...(runs.get(check.workflowRunId) ?? []), check.name]);
  }
  const repo = `${hostOf(pr)}/${pr.owner}/${pr.repo}`;
  // One run at a time: the engine's limiter bounds concurrent gh calls per poll, not inside it.
  for (const [runId, names] of runs) {
    let body: string;
    try {
      body = cleanFailedLog(await gh(cwd, ["run", "view", runId, "--log-failed", "-R", repo], 120_000));
    } catch (error) {
      body = `(logs unavailable: ${error instanceof Error ? error.message : String(error)})`;
    }
    sections.push({ header: `## ${names.join(", ")} (run ${runId})`, body });
  }
  return formatFailedLogs(sections, maxBytes);
}

/** Login of the authenticated gh user (`gh api user --jq .login`), used to ignore our own activity. */
export async function currentLogin(cwd: string): Promise<string> {
  return (await gh(cwd, ["api", "user", "--jq", ".login"])).trim();
}

// ---------- pure parsing ----------

function hostOf(pr: PrRef): string {
  try {
    return new URL(pr.url).host || "github.com";
  } catch {
    return "github.com";
  }
}

interface PrViewJson {
  number: number;
  url: string;
  headRefName: string;
  baseRefName: string;
}

export function parsePrView(json: PrViewJson): PrRef {
  const match = /\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(new URL(json.url).pathname);
  if (!match) throw new Error(`Unrecognised PR URL: ${json.url}`);
  return {
    owner: match[1]!,
    repo: match[2]!,
    number: json.number,
    url: json.url,
    headRef: json.headRefName,
    baseRef: json.baseRefName,
  };
}

interface GqlAuthor {
  login: string;
  __typename: string;
}
interface GqlComment {
  id: string;
  author: GqlAuthor | null;
  body: string;
  createdAt: string;
}
type GqlContext =
  | {
      __typename: "CheckRun";
      id: string;
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
      startedAt: string | null;
      checkSuite: { workflowRun: { databaseId: number } | null } | null;
    }
  | { __typename: "StatusContext"; id: string; context: string; state: string; targetUrl: string | null; createdAt: string };

interface GqlPr {
  state: PrSnapshot["state"];
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  mergeable: PrSnapshot["mergeable"];
  mergeStateStatus: string;
  reviewDecision: PrSnapshot["reviewDecision"] | "";
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: GqlContext[] } } | null } }[] };
  reviews: { nodes: (Omit<Review, "author" | "authorIsBot" | "submittedAt"> & { author: GqlAuthor | null; submittedAt: string | null })[] };
  reviewThreads: {
    nodes: (Omit<ReviewThread, "comments"> & { comments: { nodes: GqlComment[] } })[];
  };
  comments: { nodes: GqlComment[] };
}

export interface SnapshotResponse {
  data?: { repository: { pullRequest: GqlPr | null } | null };
  errors?: { message: string }[];
}

function author(a: GqlAuthor | null): { author: string; authorIsBot: boolean } {
  // Deleted accounts come back as null; GitHub shows them as "ghost".
  if (!a) return { author: "ghost", authorIsBot: false };
  return { author: a.login, authorIsBot: a.__typename === "Bot" || a.login.endsWith("[bot]") };
}

function comment(c: GqlComment): Comment {
  return { id: c.id, ...author(c.author), body: c.body, createdAt: c.createdAt };
}

const CHECK_STATUS: Record<string, Check["status"]> = {
  COMPLETED: "completed",
  IN_PROGRESS: "in_progress",
  PENDING: "pending",
  QUEUED: "queued",
  WAITING: "queued",
  REQUESTED: "queued",
};

const CHECK_CONCLUSION: Record<string, Check["conclusion"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  STARTUP_FAILURE: "failure",
  CANCELLED: "cancelled",
  TIMED_OUT: "timed_out",
  ACTION_REQUIRED: "action_required",
  NEUTRAL: "neutral",
  SKIPPED: "skipped",
  STALE: "skipped",
};

/** Commit status (StatusContext) state to check status and conclusion. */
const STATUS_STATE: Record<string, Pick<Check, "status" | "conclusion">> = {
  SUCCESS: { status: "completed", conclusion: "success" },
  FAILURE: { status: "completed", conclusion: "failure" },
  ERROR: { status: "completed", conclusion: "failure" },
  PENDING: { status: "pending", conclusion: null },
  EXPECTED: { status: "pending", conclusion: null },
};

function parseChecks(contexts: GqlContext[]): Check[] {
  // A re-run adds a new check run with the same name; only the latest one counts.
  const latest = new Map<string, { check: Check; at: string }>();
  for (const ctx of contexts) {
    let check: Check;
    let at: string;
    if (ctx.__typename === "CheckRun") {
      const runId = ctx.checkSuite?.workflowRun?.databaseId;
      check = {
        id: ctx.id,
        name: ctx.name,
        status: CHECK_STATUS[ctx.status] ?? "pending",
        conclusion: ctx.conclusion ? (CHECK_CONCLUSION[ctx.conclusion] ?? "neutral") : null,
        detailsUrl: ctx.detailsUrl,
        ...(runId ? { workflowRunId: String(runId) } : {}),
      };
      at = ctx.startedAt ?? "";
    } else if (ctx.__typename === "StatusContext") {
      check = {
        id: ctx.id,
        name: ctx.context,
        ...(STATUS_STATE[ctx.state] ?? { status: "pending", conclusion: null }),
        detailsUrl: ctx.targetUrl,
      };
      at = ctx.createdAt;
    } else {
      continue;
    }
    const seen = latest.get(check.name);
    if (!seen || at >= seen.at) latest.set(check.name, { check, at });
  }
  return [...latest.values()].map((entry) => entry.check);
}

/** Turn the SNAPSHOT_QUERY response into a PrSnapshot. Throws on GraphQL errors or a missing PR. */
export function parseSnapshot(json: SnapshotResponse, fetchedAt: string): PrSnapshot {
  const pr = json.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`GitHub returned no pull request${json.errors?.length ? `: ${json.errors[0]!.message}` : ""}`);
  }
  const contexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  return {
    state: pr.state,
    isDraft: pr.isDraft,
    headSha: pr.headRefOid,
    baseRef: pr.baseRefName,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    reviewDecision: pr.reviewDecision || null,
    checks: parseChecks(contexts),
    reviews: pr.reviews.nodes
      // A PENDING review is the viewer's unsubmitted draft.
      .filter((r) => r.state !== "PENDING")
      .map((r) => ({ id: r.id, ...author(r.author), state: r.state, body: r.body, submittedAt: r.submittedAt ?? "" })),
    threads: pr.reviewThreads.nodes.map((t) => ({
      id: t.id,
      isResolved: t.isResolved,
      isOutdated: t.isOutdated,
      path: t.path,
      line: t.line,
      comments: t.comments.nodes.map(comment),
    })),
    issueComments: pr.comments.nodes.map(comment),
    fetchedAt,
  };
}

const NOISE_STEP = /^(Post |Set up job$|Complete job$)/;

/**
 * Clean `gh run view --log-failed` output (lines are job<TAB>step<TAB>timestamp text) so the
 * failing step survives tail truncation: drop runner setup and post-job cleanup, and strip the
 * per-line prefix, writing "### <job>" when the job changes. When gh cannot map steps it labels
 * every line "UNKNOWN STEP"; then a job's steps run from its first "##[group]Run " line until its
 * first "Post job cleanup." line. Returns the input unchanged if nothing would be left.
 */
export function cleanFailedLog(log: string): string {
  const phase = new Map<string, "setup" | "steps" | "post">();
  const kept: string[] = [];
  let lastJob: string | undefined;
  for (const line of log.split("\n")) {
    const [job = "", step = "", ...rest] = line.split("\t");
    if (rest.length === 0 || NOISE_STEP.test(step)) continue;
    const message = rest.join("\t").replace(/^\S+Z /, "");
    if (step === "UNKNOWN STEP") {
      let current = phase.get(job) ?? "setup";
      if (current === "setup" && message.startsWith("##[group]Run ")) current = "steps";
      if (message.startsWith("Post job cleanup.")) current = "post";
      phase.set(job, current);
      if (current !== "steps") continue;
    }
    if (job !== lastJob) kept.push(`### ${job}`);
    lastJob = job;
    kept.push(message);
  }
  return kept.length > 0 ? kept.join("\n") : log;
}

export interface LogSection {
  header: string;
  body: string;
}

/** Join sections, giving each an equal share of `maxBytes` and keeping the tail of each body. */
export function formatFailedLogs(sections: LogSection[], maxBytes: number): string {
  if (sections.length === 0) return "";
  const share = Math.floor(maxBytes / sections.length);
  const parts = sections.map(({ header, body }) => {
    const head = `${header}\n`;
    const room = share - Buffer.byteLength(head) - 1;
    return `${head}${tailBytes(body.trimEnd(), room)}\n`;
  });
  return tailBytes(parts.join(""), maxBytes);
}

const TRUNCATED = "[...truncated]\n";

function tailBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  const keep = maxBytes - Buffer.byteLength(TRUNCATED);
  if (keep <= 0) return "";
  // Cutting mid character leaves replacement characters at the start; drop them.
  return TRUNCATED + bytes.subarray(bytes.length - keep).toString("utf8").replace(/^�+/, "");
}

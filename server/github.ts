// Owned by author `github`. All GitHub access goes through the `gh` CLI via execCommand from
// @getpaseo/plugin/server. Never log tokens or full `gh auth` output.
import type { Check, PrRef, PrSnapshot } from "../shared/types";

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

/**
 * Find the PR for the branch checked out in `cwd` (`gh pr view --json ...`), or the PR at
 * `prUrl` when given. Returns null when the branch has no PR.
 * Throws GhUnavailableError when gh is missing or unauthenticated; other errors are transient.
 */
export async function resolvePr(cwd: string, prUrl?: string): Promise<PrRef | null> {
  void cwd;
  void prUrl;
  throw new Error("not implemented");
}

/**
 * Read the full current state of `pr`: state, head SHA, mergeability, review decision, checks on
 * the head commit, reviews, review threads (GraphQL) and issue comments. `fetchedAt` is now.
 */
export async function fetchSnapshot(cwd: string, pr: PrRef): Promise<PrSnapshot> {
  void cwd;
  void pr;
  throw new Error("not implemented");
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
  void cwd;
  void pr;
  void checks;
  void maxBytes;
  throw new Error("not implemented");
}

/** Login of the authenticated gh user (`gh api user --jq .login`), used to ignore our own activity. */
export async function currentLogin(cwd: string): Promise<string> {
  void cwd;
  throw new Error("not implemented");
}

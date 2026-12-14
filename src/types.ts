/** Provider-neutral view of a pull request. */
export interface PullRequest {
  /** Provider-local id, e.g. "42". */
  id: string;
  title: string;
  url: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  isDraft: boolean;
  /** PR comes from a fork; the steward never pushes to forks. */
  isFork: boolean;
  /** true = conflicts with base, false = clean, null = unknown / still computing. */
  conflicting: boolean | null;
  labels: string[];
  /** Login (GitHub) or unique name (Azure DevOps) of the PR author. */
  author: string;
  /** Stable author id used for the `authors = ["@me"]` filter. */
  authorId: string;
  authorIsBot: boolean;
  /** A reviewer asked for changes (GitHub) or rejected / is waiting for the author (Azure DevOps). */
  changesRequested: boolean;
  /** Auto-merge (GitHub) or auto-complete (Azure DevOps) is already on. */
  autoMerge: boolean;
  /**
   * Summary of everything the PR list shows about this PR. If it hasn't changed since
   * the last poll, the PR probably hasn't either, so a quiet PR can be read less often.
   * Comments aren't always covered (Azure DevOps's list doesn't show them).
   */
  fingerprint: string;
  /** Provider-specific payload. */
  raw: unknown;
}

export type MergeMethod = "squash" | "merge" | "rebase";

export type CheckState = "pending" | "failed" | "passed";

export interface Check {
  name: string;
  state: CheckState;
  url: string;
  /** Provider-specific handle for fetching logs (Actions run id, ADO build id...). */
  logRef?: string;
}

export interface Comment {
  /** Unique per PR and stable over time. */
  id: string;
  /** Short label shown to the agent, e.g. "inline", "discussion", "review". */
  kind: string;
  user: string;
  isBot: boolean;
  body: string;
  path?: string;
  line?: number;
  diffHunk?: string;
  /** ISO timestamp the comment was posted. */
  createdAt?: string;
  /** Provider-specific data needed to reply. */
  ref: unknown;
}

export interface Provider {
  /** Stable id for state and checkout folder, e.g. "github:owner/repo". */
  readonly id: string;
  /** Hidden marker appended to everything the steward posts. */
  readonly marker: string;
  /**
   * Minimum seconds between start-command scans. Set by providers that have to read
   * each open PR's comments to find them (no repo-wide comment feed).
   */
  readonly startScanSeconds?: number;

  /**
   * Open PRs. With onlyLabel set, providers may filter server-side. With onlyMine set,
   * they must: only PRs by the signed-in account are listed (and read).
   */
  listOpen(onlyLabel?: string, onlyMine?: boolean): Promise<PullRequest[]>;
  /** Is the PR still open right now (not merged, closed, or abandoned)? */
  isOpen(pr: PullRequest): Promise<boolean>;
  checks(pr: PullRequest): Promise<Check[]>;
  failedLogs(pr: PullRequest, failing: Check[], tailLines: number): Promise<Record<string, string>>;
  comments(pr: PullRequest): Promise<Comment[]>;
  /** Comments posted since `sinceIso` on any of `prs` (used to spot start commands). */
  recentComments(prs: PullRequest[], sinceIso: string): Promise<{ prId: string; comment: Comment }[]>;
  isTrusted(c: Comment): Promise<boolean>;
  authorCanWrite(pr: PullRequest): Promise<boolean>;
  currentUserId(): Promise<string>;

  postComment(pr: PullRequest, body: string): Promise<void>;
  reply(pr: PullRequest, c: Comment, body: string): Promise<void>;
  /** Mark the review thread containing this comment resolved. Comments outside a thread are left alone. */
  resolveThread(pr: PullRequest, c: Comment): Promise<void>;
  /**
   * Turn on auto-merge so the platform merges once its own requirements (required
   * reviews, checks, merge queue) are met. Refuses if the head has moved past `pr.headSha`.
   */
  enableAutoMerge(pr: PullRequest, method: MergeMethod): Promise<void>;
  /** Re-run these failed checks where the platform allows it. Returns the names re-run. */
  rerunFailed(pr: PullRequest, failing: Check[]): Promise<string[]>;
  disableAutoMerge(pr: PullRequest): Promise<void>;
  ensureLabel(label: string): Promise<void>;
  addLabel(pr: PullRequest, label: string): Promise<void>;
  removeLabel(pr: PullRequest, label: string): Promise<void>;

  cloneUrl(): Promise<string>;
  /** Extra env vars for git network operations (clone/fetch/push), e.g. auth headers. */
  gitEnv(): Promise<Record<string, string>>;
}

/**
 * A failed call to the platform. `transient` errors (timeouts, rate limits, 5xx,
 * network drops) are retried on the next poll; the rest (bad token, no access,
 * wrong repo) need the owner to fix something.
 */
export class ProviderError extends Error {
  constructor(message: string, readonly transient: boolean, readonly status?: number) {
    super(message);
    this.name = "ProviderError";
  }
}

/** HTTP statuses worth retrying on the next poll. */
export const isTransientStatus = (status: number) => status === 408 || status === 429 || status >= 500;

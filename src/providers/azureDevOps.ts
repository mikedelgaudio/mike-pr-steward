import { run } from "../exec.js";
import { log } from "../log.js";
import { isTransientStatus, ProviderError, type Check, type Comment, type MergeMethod, type Provider, type PullRequest } from "../types.js";
import type { WatchConfig } from "../config.js";
import { gitHeaderEnv } from "./github.js";

/** Azure DevOps resource id used to mint Entra ID tokens via `az`. */
const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
/** Policy type id for "Build" (build validation) policies. */
const BUILD_POLICY_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
const API = "7.1";
const PAGE = 100;
const OPEN_THREAD_STATUSES = new Set(["active", "pending", "unknown", undefined as any]);

const NO_ONE = "00000000-0000-0000-0000-000000000000";
/** Reviewer votes: -10 rejected, -5 waiting for author. */
const BLOCKING_VOTES = new Set([-10, -5]);
const MERGE_STRATEGY: Record<MergeMethod, string> = { squash: "squash", merge: "noFastForward", rebase: "rebase" };

const stripRef = (r: string) => String(r ?? "").replace(/^refs\/heads\//, "");

/** PR status API -> neutral checks (latest status per context). Exported for tests. */
export function mapStatuses(values: any[]): Check[] {
  const latest = new Map<string, any>();
  for (const s of values ?? []) {
    const key = `${s.context?.genre ?? ""}/${s.context?.name ?? ""}`;
    const prev = latest.get(key);
    if (!prev || (s.id ?? 0) >= (prev.id ?? 0)) latest.set(key, s);
  }
  return [...latest.values()].map((s) => {
    const st = String(s.state ?? "").toLowerCase();
    const state = st === "pending" || st === "notset" ? "pending" : st === "failed" || st === "error" ? "failed" : "passed";
    const name = [s.context?.genre, s.context?.name].filter(Boolean).join("/") || "status";
    return { name, state, url: s.targetUrl ?? "" } as Check;
  });
}

/** Build-validation policy evaluations -> neutral checks. Exported for tests. */
export function mapEvaluations(values: any[], webBase: string): Check[] {
  const out: Check[] = [];
  for (const e of values ?? []) {
    if (e.configuration?.type?.id !== BUILD_POLICY_TYPE) continue;
    if (e.context?.isExpired) continue;
    const buildId = e.context?.buildId ? String(e.context.buildId) : undefined;
    const status = String(e.status ?? "").toLowerCase();
    // A queued evaluation with no build is a manually-triggered policy nobody started; don't wait on it.
    if (status === "queued" && !buildId) continue;
    const state = status === "queued" || status === "running" ? "pending" : status === "rejected" || status === "broken" ? "failed" : "passed";
    out.push({
      name: e.configuration?.settings?.displayName || "Build validation",
      state,
      url: buildId ? `${webBase}/_build/results?buildId=${buildId}` : "",
      logRef: buildId,
    });
  }
  return out;
}

/** PR threads -> neutral comments (skips system, deleted, and resolved threads). Exported for tests. */
export function mapThreads(threads: any[]): Comment[] {
  const out: Comment[] = [];
  for (const t of threads ?? []) {
    if (t.isDeleted) continue;
    if (!OPEN_THREAD_STATUSES.has(t.status)) continue;
    const path: string | undefined = t.threadContext?.filePath ?? undefined;
    const line: number | undefined = t.threadContext?.rightFileStart?.line ?? t.threadContext?.leftFileStart?.line ?? undefined;
    for (const c of t.comments ?? []) {
      if (c.isDeleted) continue;
      if (String(c.commentType ?? "text").toLowerCase() !== "text") continue;
      const display: string = c.author?.displayName ?? "?";
      const unique: string = c.author?.uniqueName ?? display;
      out.push({
        id: `${t.id}:${c.id}`,
        kind: path ? "inline" : "discussion",
        user: unique,
        isBot: /build service|project collection build/i.test(display),
        body: c.content ?? "",
        path,
        line,
        createdAt: c.publishedDate ?? undefined,
        ref: { threadId: t.id, commentId: c.id, displayName: display },
      });
    }
  }
  return out;
}

/** Map one ADO pull request (labels already resolved). Exported for tests. */
export function mapAdoPr(p: any, labels: string[], webBase: string, repo: string): PullRequest {
  const ms = String(p.mergeStatus ?? "").toLowerCase();
  const display: string = p.createdBy?.displayName ?? "";
  return {
    id: String(p.pullRequestId),
    title: p.title,
    url: `${webBase}/_git/${encodeURIComponent(repo)}/pullrequest/${p.pullRequestId}`,
    headBranch: stripRef(p.sourceRefName),
    baseBranch: stripRef(p.targetRefName),
    headSha: p.lastMergeSourceCommit?.commitId ?? "",
    isDraft: !!p.isDraft,
    isFork: !!p.forkSource,
    conflicting: ms === "conflicts" ? true : ms === "succeeded" ? false : null,
    labels,
    author: p.createdBy?.uniqueName ?? display,
    authorId: p.createdBy?.id ?? "",
    authorIsBot: /build service|project collection build/i.test(display),
    changesRequested: (p.reviewers ?? []).some((r: any) => BLOCKING_VOTES.has(Number(r.vote))),
    autoMerge: !!p.autoCompleteSetBy?.id && p.autoCompleteSetBy.id !== NO_ONE,
    // The list doesn't show comments or build results, so quiet PRs still need a full
    // read now and then (see adaptive polling).
    fingerprint: JSON.stringify([
      p.lastMergeSourceCommit?.commitId, p.lastMergeTargetCommit?.commitId, p.mergeStatus, !!p.isDraft, p.status,
      [...labels].sort(), (p.reviewers ?? []).map((r: any) => `${r.id}:${r.vote}`).sort(), p.autoCompleteSetBy?.id ?? "",
    ]),
    raw: p,
  };
}

export class AzureDevOpsProvider implements Provider {
  /** Longest any single request may take before it's abandoned and retried next poll. */
  static requestTimeoutMs = 30_000;
  readonly id: string;
  readonly marker = "[//]: # (mike-pr-steward)";
  /** Finding start commands means reading every open PR's threads, so do it every 5 minutes. */
  readonly startScanSeconds = 300;
  private me: string | null = null;
  private orgUrl: string;
  private project: string;
  private repo: string;
  private token: { header: string; expires: number } | null = null;
  /** Set when Azure DevOps rate-limits us; no requests go out before this time. */
  private backoffUntil = 0;
  private repoInfo: any = null;

  constructor(private cfg: WatchConfig) {
    const org = cfg.organization!;
    this.orgUrl = (/^https?:\/\//.test(org) ? org : `https://dev.azure.com/${org}`).replace(/\/+$/, "");
    this.project = cfg.project!;
    this.repo = cfg.repo!;
    this.id = `ado:${this.orgUrl.replace(/^https?:\/\//, "")}/${this.project}/${this.repo}`;
  }

  private get webBase(): string {
    return `${this.orgUrl}/${encodeURIComponent(this.project)}`;
  }

  private async authHeader(): Promise<string> {
    if (this.token && Date.now() < this.token.expires) return this.token.header;
    if (this.cfg.auth === "pat") {
      const pat = process.env[this.cfg.patEnv ?? "AZURE_DEVOPS_PAT"];
      if (!pat) throw new ProviderError(`Azure DevOps: env var ${this.cfg.patEnv} is not set`, false);
      this.token = { header: `Basic ${Buffer.from(`:${pat}`).toString("base64")}`, expires: Infinity };
    } else {
      const r = await run("az", [
        "account", "get-access-token", "--resource", ADO_RESOURCE, "--query", "accessToken", "-o", "tsv",
      ], { timeoutMs: 60_000, check: false });
      if (r.code !== 0 || !r.stdout.trim()) {
        throw new ProviderError(`Azure DevOps: couldn't get a token from az (run \`az login\`): ${r.stderr.trim().slice(-300)}`, false);
      }
      // Entra tokens last ~60-90 min; refresh well before that.
      this.token = { header: `Bearer ${r.stdout.trim()}`, expires: Date.now() + 40 * 60_000 };
    }
    return this.token.header;
  }

  private async api(
    path: string,
    init: { method?: string; body?: unknown; text?: boolean; preview?: boolean; orgLevel?: boolean } = {},
  ): Promise<any> {
    return this.request(path, init);
  }

  private async request(
    path: string,
    init: { method?: string; body?: unknown; text?: boolean; preview?: boolean; orgLevel?: boolean },
    retriedAuth = false,
  ): Promise<any> {
    const method = init.method ?? "GET";
    const what = `Azure DevOps ${method} ${path.split("?")[0]}`;
    const wait = this.backoffUntil - Date.now();
    if (wait > 0) throw new ProviderError(`${what}: rate limited, retrying in ${Math.ceil(wait / 1000)}s`, true, 429);

    const sep = path.includes("?") ? "&" : "?";
    const version = init.preview ? `${API}-preview.1` : API;
    const base = init.orgLevel ? this.orgUrl : this.webBase;
    const url = `${base}/_apis/${path}${sep}api-version=${version}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: await this.authHeader(),
          Accept: init.text ? "text/plain" : "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(AzureDevOpsProvider.requestTimeoutMs),
      });
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      const err = e as Error;
      const reason = err.name === "TimeoutError" ? `no response after ${AzureDevOpsProvider.requestTimeoutMs / 1000}s` : err.message;
      throw new ProviderError(`${what}: ${reason}`, true);
    }

    this.noteThrottling(res, what);
    if (res.status === 401 && !retriedAuth && this.cfg.auth !== "pat") {
      // The cached az token may have been revoked or expired early: get a fresh one once.
      this.token = null;
      return this.request(path, init, true);
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      const hint =
        res.status === 401 ? " (sign in again with `az login`, or check the PAT)" :
        res.status === 403 ? " (this account lacks access)" :
        res.status === 404 ? " (check organization, project and repo names)" : "";
      throw new ProviderError(`${what} -> ${res.status}${hint} ${detail}`.trim(), isTransientStatus(res.status), res.status);
    }
    if (res.status === 204) return null;
    return init.text ? res.text() : res.json();
  }

  /**
   * Slow down when Azure DevOps says to, before requests start failing: Retry-After on
   * any response, requests already being delayed, or the usage budget nearly spent.
   * (Its limit is a budget per user, shared with git traffic and everything else.)
   */
  private noteThrottling(res: Response, what: string): void {
    const now = Date.now();
    const h = (n: string) => res.headers.get(n);
    let until = 0;
    let why = "";
    const retryAfter = Number(h("retry-after"));
    if (retryAfter > 0) {
      until = now + Math.min(retryAfter, 3600) * 1000;
      why = `asked to wait ${retryAfter}s`;
    }
    const delay = Number(h("x-ratelimit-delay"));
    if (delay > 0 && until < now + 60_000) {
      until = now + 60_000;
      why = `requests are being delayed ${delay}s`;
    }
    const limit = Number(h("x-ratelimit-limit"));
    const remaining = Number(h("x-ratelimit-remaining"));
    if (h("x-ratelimit-remaining") !== null && limit > 0 && remaining < limit * 0.1) {
      const reset = Number(h("x-ratelimit-reset")) * 1000;
      const t = Math.min(reset > now ? reset : now + 60_000, now + 300_000);
      if (t > until) {
        until = t;
        why = `usage budget nearly spent (${remaining} of ${limit} left)`;
      }
    }
    if (until > this.backoffUntil) {
      if (this.backoffUntil < now) log.warn(`${this.id}: Azure DevOps ${why} (${what}); pausing requests for ${Math.ceil((until - now) / 1000)}s`);
      this.backoffUntil = until;
    }
  }

  /** GET a list endpoint and follow $skip paging until a short page comes back. */
  private async list(path: string): Promise<any[]> {
    const sep = path.includes("?") ? "&" : "?";
    const out: any[] = [];
    for (let skip = 0; ; skip += PAGE) {
      const page = (await this.api(`${path}${sep}$top=${PAGE}&$skip=${skip}`))?.value ?? [];
      out.push(...page);
      if (page.length < PAGE || skip >= 5000) return out;
    }
  }

  private repoPath(rest = ""): string {
    return `git/repositories/${encodeURIComponent(this.repo)}${rest}`;
  }

  async listOpen(onlyLabel?: string, onlyMine?: boolean): Promise<PullRequest[]> {
    const out: PullRequest[] = [];
    // Labels aren't in the list response, so each listed PR costs another request:
    // list only the signed-in user's PRs when that's all that's watched.
    const mine = onlyMine ? `&searchCriteria.creatorId=${encodeURIComponent(await this.currentUserId())}` : "";
    for (const p of await this.list(this.repoPath(`/pullrequests?searchCriteria.status=active${mine}`))) {
      let labels: string[] | undefined = p.labels?.filter((l: any) => l.active !== false).map((l: any) => l.name);
      if (!labels) {
        const l = await this.api(this.repoPath(`/pullrequests/${p.pullRequestId}/labels`));
        labels = (l.value ?? []).filter((x: any) => x.active !== false).map((x: any) => x.name);
      }
      if (onlyLabel && !labels!.some((n) => n.toLowerCase() === onlyLabel.toLowerCase())) continue;
      out.push(mapAdoPr(p, labels!, this.webBase, this.repo));
    }
    return out;
  }

  async authorCanWrite(): Promise<boolean> {
    // Anyone who can open a PR in an ADO repo already has contribute access.
    return true;
  }

  async currentUserId(): Promise<string> {
    if (!this.me) {
      const d = await this.api("connectionData", { orgLevel: true, preview: true });
      this.me = String(d.authenticatedUser?.id ?? "");
    }
    return this.me;
  }

  async ensureLabel(): Promise<void> {
    // ADO creates tags on first use.
  }

  async addLabel(pr: PullRequest, label: string): Promise<void> {
    await this.api(this.repoPath(`/pullrequests/${pr.id}/labels`), { method: "POST", body: { name: label } });
  }

  async removeLabel(pr: PullRequest, label: string): Promise<void> {
    await this.api(this.repoPath(`/pullrequests/${pr.id}/labels/${encodeURIComponent(label)}`), { method: "DELETE" });
  }

  async isOpen(pr: PullRequest): Promise<boolean> {
    try {
      const p = await this.api(this.repoPath(`/pullrequests/${pr.id}`));
      return String(p.status ?? "active").toLowerCase() === "active";
    } catch {
      return true; // can't tell: don't block (the push is still never forced)
    }
  }

  async checks(pr: PullRequest): Promise<Check[]> {
    const raw = pr.raw as any;
    const statuses = await this.api(this.repoPath(`/pullrequests/${pr.id}/statuses`));
    const projectId = raw.repository?.project?.id;
    let evals: any[] = [];
    if (projectId) {
      const artifact = `vstfs:///CodeReview/CodeReviewId/${projectId}/${pr.id}`;
      const e = await this.api(`policy/evaluations?artifactId=${encodeURIComponent(artifact)}`, { preview: true });
      evals = e.value ?? [];
    }
    const builds = mapEvaluations(evals, this.webBase);
    // A failed build-validation result can outlive the push it ran on when the policy
    // doesn't rebuild on every push. Don't hand the agent logs for code it has replaced.
    const current: Check[] = [];
    for (const c of builds) {
      if (c.state === "failed" && c.logRef && (await this.builtOtherCommit(c.logRef, pr.headSha))) continue;
      current.push(c);
    }
    return [...mapStatuses(statuses.value), ...current];
  }

  /** Did this PR build run on a commit other than `headSha`? Unknown counts as no. */
  private async builtOtherCommit(buildId: string, headSha: string): Promise<boolean> {
    try {
      const b = await this.api(`build/builds/${buildId}`);
      const built = String(b?.triggerInfo?.["pr.sourceSha"] ?? "");
      return !!built && !!headSha && built.toLowerCase() !== headSha.toLowerCase();
    } catch (e) {
      if (e instanceof ProviderError && e.transient) throw e;
      return false;
    }
  }

  async failedLogs(_pr: PullRequest, failing: Check[], tail: number): Promise<Record<string, string>> {
    const logs: Record<string, string> = {};
    for (const f of failing) {
      if (!f.logRef) continue;
      try {
        const tl = await this.api(`build/builds/${f.logRef}/timeline`);
        const failed = (tl.records ?? []).filter((r: any) => r.result === "failed" && r.log?.id && r.type === "Task");
        const chunks: string[] = [];
        for (const r of failed.slice(0, 3)) {
          const issues = (r.issues ?? []).map((i: any) => `${i.type}: ${i.message}`).join("\n");
          const text: string = await this.api(`build/builds/${f.logRef}/logs/${r.log.id}`, { text: true });
          chunks.push(`--- task: ${r.name} ---\n${issues}\n${text.split(/\r?\n/).slice(-tail).join("\n")}`);
        }
        logs[`${f.name} (build ${f.logRef})`] = chunks.join("\n\n") || "(no failed task logs found)";
      } catch (e) {
        logs[`${f.name} (build ${f.logRef})`] = `(could not fetch logs: ${(e as Error).message})`;
      }
    }
    return logs;
  }

  async comments(pr: PullRequest): Promise<Comment[]> {
    const data = await this.api(this.repoPath(`/pullrequests/${pr.id}/threads`));
    return mapThreads(data.value);
  }

  async recentComments(prs: PullRequest[], sinceIso: string): Promise<{ prId: string; comment: Comment }[]> {
    // ADO has no repo-wide comment feed, so read each PR's threads.
    const since = Date.parse(sinceIso);
    const out: { prId: string; comment: Comment }[] = [];
    for (const pr of prs) {
      for (const c of await this.comments(pr)) {
        if (c.createdAt && Date.parse(c.createdAt) > since) out.push({ prId: pr.id, comment: c });
      }
    }
    return out;
  }

  async isTrusted(c: Comment): Promise<boolean> {
    const display = (c.ref as any)?.displayName ?? "";
    const listed = this.cfg.trustedUsers.some(
      (u) => u.toLowerCase() === c.user.toLowerCase() || u.toLowerCase() === String(display).toLowerCase(),
    );
    if (listed) return true;
    if (c.isBot) return this.cfg.includeBots;
    return this.cfg.trust === "any";
  }

  async postComment(pr: PullRequest, body: string): Promise<void> {
    // status 4 = closed, so steward notes don't count as unresolved threads.
    await this.api(this.repoPath(`/pullrequests/${pr.id}/threads`), {
      method: "POST",
      body: { comments: [{ parentCommentId: 0, content: `${body}\n\n${this.marker}`, commentType: 1 }], status: 4 },
    });
  }

  async reply(pr: PullRequest, c: Comment, body: string): Promise<void> {
    const ref = c.ref as { threadId: number; commentId: number };
    await this.api(this.repoPath(`/pullrequests/${pr.id}/threads/${ref.threadId}/comments`), {
      method: "POST",
      body: { content: `${body}\n\n${this.marker}`, parentCommentId: ref.commentId, commentType: 1 },
    });
  }

  async resolveThread(pr: PullRequest, c: Comment): Promise<void> {
    const ref = c.ref as { threadId: number };
    // Thread status 2 = "fixed" (shown as Resolved).
    await this.api(this.repoPath(`/pullrequests/${pr.id}/threads/${ref.threadId}`), { method: "PATCH", body: { status: 2 } });
  }

  async enableAutoMerge(pr: PullRequest, method: MergeMethod): Promise<void> {
    // Auto-complete has no head-commit guard, so check the head right before setting it.
    const cur = await this.api(this.repoPath(`/pullrequests/${pr.id}`));
    const sha = String(cur?.lastMergeSourceCommit?.commitId ?? "");
    if (sha && pr.headSha && sha.toLowerCase() !== pr.headSha.toLowerCase()) {
      throw new ProviderError("Azure DevOps: the PR was pushed to since it was checked; not turning on auto-complete", false);
    }
    await this.api(this.repoPath(`/pullrequests/${pr.id}`), {
      method: "PATCH",
      body: {
        autoCompleteSetBy: { id: await this.currentUserId() },
        completionOptions: { mergeStrategy: MERGE_STRATEGY[method], deleteSourceBranch: false },
      },
    });
  }

  async rerunFailed(_pr: PullRequest, failing: Check[]): Promise<string[]> {
    // Build-validation results carry their build id; retrying the build re-runs its failed jobs.
    const done: string[] = [];
    for (const f of failing) {
      if (!f.logRef) continue;
      await this.api(`build/builds/${f.logRef}?retry=true`, { method: "PATCH", body: {} });
      done.push(f.name);
    }
    return done;
  }

  async disableAutoMerge(pr: PullRequest): Promise<void> {
    await this.api(this.repoPath(`/pullrequests/${pr.id}`), { method: "PATCH", body: { autoCompleteSetBy: { id: NO_ONE } } });
  }

  async cloneUrl(): Promise<string> {
    this.repoInfo ??= await this.api(this.repoPath());
    const u = new URL(this.repoInfo.remoteUrl);
    u.username = "";
    return u.toString();
  }

  async gitEnv(): Promise<Record<string, string>> {
    return gitHeaderEnv(`Authorization: ${await this.authHeader()}`);
  }
}

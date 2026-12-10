import { run } from "../exec.js";
import type { Check, Comment, Provider, PullRequest } from "../types.js";
import type { WatchConfig } from "../config.js";
import { gitHeaderEnv } from "./github.js";

/** Azure DevOps resource id used to mint Entra ID tokens via `az`. */
const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
/** Policy type id for "Build" (build validation) policies. */
const BUILD_POLICY_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
const API = "7.1";
const OPEN_THREAD_STATUSES = new Set(["active", "pending", "unknown", undefined as any]);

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
    raw: p,
  };
}

export class AzureDevOpsProvider implements Provider {
  readonly id: string;
  readonly marker = "[//]: # (mike-pr-steward)";
  private me: string | null = null;
  private orgUrl: string;
  private project: string;
  private repo: string;
  private token: { header: string; expires: number } | null = null;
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
      if (!pat) throw new Error(`Azure DevOps: env var ${this.cfg.patEnv} is not set`);
      this.token = { header: `Basic ${Buffer.from(`:${pat}`).toString("base64")}`, expires: Infinity };
    } else {
      const r = await run("az", [
        "account", "get-access-token", "--resource", ADO_RESOURCE, "--query", "accessToken", "-o", "tsv",
      ], { timeoutMs: 60_000 });
      // Entra tokens last ~60-90 min; refresh well before that.
      this.token = { header: `Bearer ${r.stdout.trim()}`, expires: Date.now() + 40 * 60_000 };
    }
    return this.token.header;
  }

  private async api(
    path: string,
    init: { method?: string; body?: unknown; text?: boolean; preview?: boolean; orgLevel?: boolean } = {},
  ): Promise<any> {
    const sep = path.includes("?") ? "&" : "?";
    const version = init.preview ? `${API}-preview.1` : API;
    const base = init.orgLevel ? this.orgUrl : this.webBase;
    const url = `${base}/_apis/${path}${sep}api-version=${version}`;
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        Authorization: await this.authHeader(),
        Accept: init.text ? "text/plain" : "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    if (!res.ok) {
      throw new Error(`Azure DevOps ${init.method ?? "GET"} ${path} -> ${res.status} ${(await res.text()).slice(0, 500)}`);
    }
    if (res.status === 204) return null;
    return init.text ? res.text() : res.json();
  }

  private repoPath(rest = ""): string {
    return `git/repositories/${encodeURIComponent(this.repo)}${rest}`;
  }

  async listOpen(onlyLabel?: string): Promise<PullRequest[]> {
    const data = await this.api(this.repoPath("/pullrequests?searchCriteria.status=active&$top=200"));
    const out: PullRequest[] = [];
    for (const p of data.value ?? []) {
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
    return [...mapStatuses(statuses.value), ...mapEvaluations(evals, this.webBase)];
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

import { CommandError, run } from "../exec.js";
import { ProviderError, type Check, type Comment, type MergeMethod, type Provider, type PullRequest } from "../types.js";
import type { WatchConfig } from "../config.js";

const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PR_FIELDS =
  "number,title,url,headRefName,baseRefName,headRefOid,isDraft,isCrossRepository,mergeable,statusCheckRollup,labels,author,reviewDecision,autoMergeRequest,updatedAt";

const TRANSIENT_GH = /HTTP (408|429|5\d\d)|rate limit|timed out|timeout|connection (reset|refused)|EOF|TLS handshake|i\/o|could not resolve host|no such host|network is unreachable/i;
/** After GitHub rate-limits us, no `gh` calls go out before this time. */
let backoffUntil = 0;

async function gh(args: string[], check = true) {
  const what = `gh ${args.slice(0, 2).join(" ")}`;
  const wait = backoffUntil - Date.now();
  if (wait > 0) throw new ProviderError(`${what}: GitHub rate limit, retrying in ${Math.ceil(wait / 1000)}s`, true, 429);
  try {
    return await run("gh", args, { check, timeoutMs: 60_000 });
  } catch (e) {
    if (!(e instanceof CommandError)) throw e;
    const err = e.result.stderr.trim();
    if (/rate limit/i.test(err)) backoffUntil = Date.now() + 120_000;
    const hint =
      /HTTP 401|authentication|gh auth login/i.test(err) ? " (sign in again with `gh auth login`)" :
      /HTTP 404|Could not resolve to a Repository/i.test(err) ? " (check the repo name and that this account can see it)" : "";
    throw new ProviderError(`${what} failed${hint}: ${err.slice(-500)}`, TRANSIENT_GH.test(err) || /timed out after/.test(err));
  }
}

async function ghJson<T>(args: string[]): Promise<T> {
  const out = (await gh(args)).stdout.trim();
  return (out ? JSON.parse(out) : null) as T;
}

/** GET a paginated array endpoint, one object per element. */
async function ghItems(path: string): Promise<any[]> {
  const out = (await gh(["api", "--paginate", path, "--jq", ".[]"])).stdout;
  return out
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

/** Map GitHub's statusCheckRollup entries to neutral checks. Exported for tests. */
export function mapRollup(rollup: any[] | null | undefined): Check[] {
  return (rollup ?? []).map((c): Check => {
    if (c.__typename === "CheckRun") {
      const url = c.detailsUrl ?? "";
      const runId = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
      const state =
        c.status !== "COMPLETED"
          ? "pending"
          : FAIL_CONCLUSIONS.has(String(c.conclusion ?? "").toUpperCase())
            ? "failed"
            : "passed";
      return { name: c.name ?? "check", state, url, logRef: runId };
    }
    const s = String(c.state ?? "").toUpperCase();
    const state = s === "PENDING" || s === "EXPECTED" ? "pending" : s === "FAILURE" || s === "ERROR" ? "failed" : "passed";
    return { name: c.context ?? "status", state, url: c.targetUrl ?? "" };
  });
}

/** Map one `gh pr list --json` entry. Exported for tests. */
export function mapPr(p: any): PullRequest {
  const login: string = p.author?.login ?? "";
  return {
    id: String(p.number),
    title: p.title,
    url: p.url,
    headBranch: p.headRefName,
    baseBranch: p.baseRefName,
    headSha: p.headRefOid,
    isDraft: !!p.isDraft,
    isFork: !!p.isCrossRepository,
    conflicting: p.mergeable === "CONFLICTING" ? true : p.mergeable === "MERGEABLE" ? false : null,
    labels: (p.labels ?? []).map((l: any) => l.name),
    author: login,
    authorId: login,
    authorIsBot: !!p.author?.is_bot || login.endsWith("[bot]"),
    changesRequested: p.reviewDecision === "CHANGES_REQUESTED",
    autoMerge: !!p.autoMergeRequest,
    // updatedAt moves on comments, reviews, pushes and label changes; check results don't
    // move it, so their states are included.
    fingerprint: JSON.stringify([
      p.updatedAt, p.headRefOid, p.mergeable, !!p.isDraft, p.reviewDecision, !!p.autoMergeRequest,
      (p.labels ?? []).map((l: any) => l.name).sort(),
      mapRollup(p.statusCheckRollup).map((c) => `${c.name}:${c.state}`).sort(),
    ]),
    raw: p,
  };
}

export class GitHubProvider implements Provider {
  readonly id: string;
  readonly marker = "<!-- mike-pr-steward -->";
  private repo: string;
  private permCache = new Map<string, boolean>();
  private me: string | null = null;

  constructor(private cfg: WatchConfig) {
    this.repo = cfg.repo!;
    this.id = `github:${this.repo}`;
  }

  async listOpen(onlyLabel?: string, onlyMine?: boolean): Promise<PullRequest[]> {
    const args = ["pr", "list", "--repo", this.repo, "--state", "open", "--limit", "1000", "--json", PR_FIELDS];
    if (onlyLabel) args.push("--label", onlyLabel);
    if (onlyMine) args.push("--author", "@me");
    return ((await ghJson<any[]>(args)) ?? []).map(mapPr);
  }

  async isOpen(pr: PullRequest): Promise<boolean> {
    const r = await gh(["api", `repos/${this.repo}/pulls/${pr.id}`, "--jq", ".state"], false);
    // If we can't tell, say open: the push itself is still never forced.
    return r.code !== 0 || r.stdout.trim() === "open";
  }

  async checks(pr: PullRequest): Promise<Check[]> {
    return mapRollup((pr.raw as any).statusCheckRollup);
  }

  async failedLogs(_pr: PullRequest, failing: Check[], tail: number): Promise<Record<string, string>> {
    const logs: Record<string, string> = {};
    const seen = new Set<string>();
    for (const f of failing) {
      if (!f.logRef || seen.has(f.logRef)) continue;
      seen.add(f.logRef);
      const r = await run("gh", ["run", "view", f.logRef, "--repo", this.repo, "--log-failed"], {
        check: false,
        timeoutMs: 180_000,
      });
      const text = r.code === 0 ? r.stdout : r.stderr;
      logs[`GitHub Actions run ${f.logRef}`] = text.split(/\r?\n/).slice(-tail).join("\n");
    }
    return logs;
  }

  async comments(pr: PullRequest): Promise<Comment[]> {
    const n = pr.id;
    const out: Comment[] = [];
    const sources: [string, string][] = [
      ["inline", `repos/${this.repo}/pulls/${n}/comments`],
      ["discussion", `repos/${this.repo}/issues/${n}/comments`],
      ["review", `repos/${this.repo}/pulls/${n}/reviews`],
    ];
    for (const [kind, path] of sources) {
      for (const it of await ghItems(path)) {
        const body: string = it.body ?? "";
        if (kind === "review" && !body.trim()) continue;
        out.push({
          id: `${kind}:${it.id}`,
          kind,
          user: it.user?.login ?? "?",
          isBot: it.user?.type === "Bot",
          body,
          path: it.path ?? undefined,
          line: it.line ?? it.original_line ?? undefined,
          diffHunk: it.diff_hunk ?? undefined,
          createdAt: it.created_at ?? it.submitted_at ?? undefined,
          ref: { kind, id: it.id, inReplyTo: it.in_reply_to_id ?? null },
        });
      }
    }
    return out;
  }

  async recentComments(prs: PullRequest[], sinceIso: string): Promise<{ prId: string; comment: Comment }[]> {
    // Two repo-wide calls cover every PR, instead of one call per PR.
    const wanted = new Set(prs.map((p) => p.id));
    const out: { prId: string; comment: Comment }[] = [];
    const since = encodeURIComponent(sinceIso);
    const feeds: [string, string, RegExp][] = [
      ["discussion", `repos/${this.repo}/issues/comments?since=${since}&per_page=100`, /\/issues\/(\d+)$/],
      ["inline", `repos/${this.repo}/pulls/comments?since=${since}&per_page=100`, /\/pulls\/(\d+)$/],
    ];
    for (const [kind, path, re] of feeds) {
      for (const it of await ghItems(path)) {
        const prId = re.exec(it.issue_url ?? it.pull_request_url ?? "")?.[1];
        if (!prId || !wanted.has(prId)) continue;
        out.push({
          prId,
          comment: {
            id: `${kind}:${it.id}`,
            kind,
            user: it.user?.login ?? "?",
            isBot: it.user?.type === "Bot",
            body: it.body ?? "",
            createdAt: it.created_at,
            ref: { kind, id: it.id, inReplyTo: it.in_reply_to_id ?? null },
          },
        });
      }
    }
    return out;
  }

  private async hasWrite(login: string): Promise<boolean> {
    if (!this.permCache.has(login)) {
      const r = await gh(["api", `repos/${this.repo}/collaborators/${login}/permission`, "--jq", ".permission"], false);
      this.permCache.set(login, r.code === 0 && ["admin", "maintain", "write"].includes(r.stdout.trim()));
    }
    return this.permCache.get(login)!;
  }

  async isTrusted(c: Comment): Promise<boolean> {
    if (this.cfg.trustedUsers.includes(c.user)) return true;
    if (c.isBot) return this.cfg.includeBots;
    if (this.cfg.trust === "any") return true;
    if (this.cfg.trust === "list") return false;
    return this.hasWrite(c.user);
  }

  async authorCanWrite(pr: PullRequest): Promise<boolean> {
    return this.hasWrite(pr.author);
  }

  async currentUserId(): Promise<string> {
    this.me ??= (await gh(["api", "user", "--jq", ".login"])).stdout.trim();
    return this.me;
  }

  async postComment(pr: PullRequest, body: string): Promise<void> {
    await gh(["pr", "comment", pr.id, "--repo", this.repo, "--body", `${body}\n\n${this.marker}`]);
  }

  async reply(pr: PullRequest, c: Comment, body: string): Promise<void> {
    const ref = c.ref as { kind: string; id: number; inReplyTo: number | null };
    if (ref.kind === "inline") {
      // GitHub only allows replies to the top-level comment of a thread.
      const root = ref.inReplyTo ?? ref.id;
      await gh([
        "api", "-X", "POST", `repos/${this.repo}/pulls/${pr.id}/comments/${root}/replies`,
        "-f", `body=${body}\n\n${this.marker}`,
      ]);
    } else {
      await this.postComment(pr, `@${c.user} ${body}`);
    }
  }

  async resolveThread(pr: PullRequest, c: Comment): Promise<void> {
    const ref = c.ref as { kind: string; id: number; inReplyTo: number | null };
    if (ref.kind !== "inline") return; // only inline review comments live in resolvable threads
    const root = ref.inReplyTo ?? ref.id;
    const [owner, name] = this.repo.split("/");
    const query = `query($owner: String!, $name: String!, $num: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) { pullRequest(number: $num) {
        reviewThreads(first: 100, after: $endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
        } } } }`;
    const out = (await gh([
      "api", "graphql", "--paginate", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `num=${pr.id}`,
      "--jq", `.data.repository.pullRequest.reviewThreads.nodes[] | select(.comments.nodes[0].databaseId == ${Number(root)} and (.isResolved | not)) | .id`,
    ])).stdout.trim().split(/\r?\n/)[0];
    if (!out) return; // already resolved, or the thread is gone
    await gh(["api", "graphql", "-f", "query=mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id } } }", "-F", `id=${out}`]);
  }

  async enableAutoMerge(pr: PullRequest, method: MergeMethod): Promise<void> {
    // --match-head-commit: GitHub refuses if anyone pushed after the commit we checked.
    // If nothing is left to wait for, gh merges right away instead.
    await gh(["pr", "merge", pr.id, "--repo", this.repo, "--auto", `--${method}`, "--match-head-commit", pr.headSha]);
  }

  async rerunFailed(_pr: PullRequest, failing: Check[]): Promise<string[]> {
    // Only GitHub Actions runs can be re-run from here; other status checks are left alone.
    const done: string[] = [];
    const runs = new Set<string>();
    for (const f of failing) {
      if (!f.logRef) continue;
      if (!runs.has(f.logRef)) {
        runs.add(f.logRef);
        await gh(["run", "rerun", f.logRef, "--failed", "--repo", this.repo]);
      }
      done.push(f.name);
    }
    return done;
  }

  async disableAutoMerge(pr: PullRequest): Promise<void> {
    await gh(["pr", "merge", pr.id, "--repo", this.repo, "--disable-auto"]);
  }

  async ensureLabel(label: string): Promise<void> {
    // Fails harmlessly if the label already exists.
    await gh(["label", "create", label, "--repo", this.repo, "--color", "8250df",
      "--description", "mike-pr-steward is working on this PR"], false);
  }

  async addLabel(pr: PullRequest, label: string): Promise<void> {
    await gh(["pr", "edit", pr.id, "--repo", this.repo, "--add-label", label]);
  }

  async removeLabel(pr: PullRequest, label: string): Promise<void> {
    await gh(["pr", "edit", pr.id, "--repo", this.repo, "--remove-label", label]);
  }

  async cloneUrl(): Promise<string> {
    return `https://github.com/${this.repo}.git`;
  }

  async gitEnv(): Promise<Record<string, string>> {
    // Reuse gh's login for git so no separate credential helper is needed.
    const r = await gh(["auth", "token"], false);
    const token = r.stdout.trim();
    if (r.code !== 0 || !token) return {};
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return gitHeaderEnv(`Authorization: Basic ${basic}`);
  }
}

/** Pass an HTTP header to git via env (keeps secrets out of the process list). */
export function gitHeaderEnv(header: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: header,
  };
}

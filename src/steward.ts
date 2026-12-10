import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTask, TASK_FILE, type Agent, type AgentResult } from "./agent.js";
import type { WatchConfig } from "./config.js";
import { run } from "./exec.js";
import { log } from "./log.js";
import type { State } from "./state.js";
import type { Comment, Provider, PullRequest } from "./types.js";

export interface Ctx {
  workdir: string;
  agent: Agent;
  state: State;
  dryRun: boolean;
}

export interface Watch {
  provider: Provider;
  cfg: WatchConfig;
}

const git = (args: string[], cwd: string, env: Record<string, string> = {}, check = true) =>
  run("git", args, { cwd, env, check, timeoutMs: 900_000 });

const hasLabel = (pr: PullRequest, label: string) => pr.labels.some((l) => l.toLowerCase() === label.toLowerCase());

function checkoutDir(workdir: string, providerId: string): string {
  return join(workdir, "repos", providerId.replace(/[^A-Za-z0-9._-]+/g, "__"));
}

async function ensureCheckout(ctx: Ctx, provider: Provider): Promise<string> {
  const dir = checkoutDir(ctx.workdir, provider.id);
  const env = await provider.gitEnv();
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(join(ctx.workdir, "repos"), { recursive: true });
    await git(["clone", await provider.cloneUrl(), dir], ctx.workdir, env);
  }
  await git(["fetch", "origin", "--prune"], dir, env);
  return dir;
}

async function resetToBranch(dir: string, branch: string): Promise<void> {
  if (existsSync(join(dir, ".git", "MERGE_HEAD"))) await git(["merge", "--abort"], dir, {}, false);
  await git(["checkout", "-B", branch, `origin/${branch}`], dir);
  await git(["reset", "--hard", `origin/${branch}`], dir);
  // -fd (not -fdx): keep ignored files like node_modules so test runs stay fast.
  await git(["clean", "-fd"], dir);
}

async function selectNewComments(provider: Provider, pr: PullRequest, st: { seen: string[] | null }, handleExisting: boolean) {
  const all = await provider.comments(pr);
  const allIds = all.map((c) => c.id);
  if (st.seen === null) st.seen = handleExisting ? [] : allIds;
  const seen = new Set(st.seen);
  const fresh: Comment[] = [];
  for (const c of all) {
    if (seen.has(c.id) || c.body.includes(provider.marker)) continue;
    if (await provider.isTrusted(c)) fresh.push(c);
  }
  return { fresh, allIds };
}

/** Should auto mode start stewarding this (unlabeled) PR? Mirrors PR Steward's defaults. */
async function eligibleForAuto(provider: Provider, cfg: WatchConfig, pr: PullRequest): Promise<boolean> {
  if (pr.isFork || pr.authorIsBot) return false;
  if (pr.isDraft && !cfg.includeDrafts) return false;
  if (cfg.authors.length) {
    const me = cfg.authors.includes("@me") ? await provider.currentUserId() : null;
    const ok = cfg.authors.some((a) =>
      a === "@me" ? pr.authorId === me : a.toLowerCase() === pr.author.toLowerCase() || a === pr.authorId,
    );
    if (!ok) return false;
  }
  return provider.authorCanWrite(pr);
}

type Outcome = "idle" | "worked" | "stopped";

export async function handlePr(ctx: Ctx, w: Watch, pr: PullRequest): Promise<Outcome> {
  const { provider, cfg } = w;
  const key = `${provider.id}#${pr.id}`;
  if (pr.isFork) {
    log.debug(`${key}: fork PR, skipping`);
    return "idle";
  }
  if (pr.isDraft && !cfg.includeDrafts) {
    log.debug(`${key}: draft, skipping`);
    return "idle";
  }
  const st = ctx.state.pr(key);

  const { fresh: comments, allIds } = await selectNewComments(provider, pr, st, cfg.handleExistingComments);

  // "@steward stop" from a trusted commenter: drop the label and step away.
  const stop = cfg.stopCommand.toLowerCase();
  const stopper = comments.find((c) => !c.isBot && c.body.toLowerCase().includes(stop));
  if (stopper) {
    log.info(`${key}: stop requested by @${stopper.user}`);
    if (!ctx.dryRun) {
      await provider.removeLabel(pr, cfg.label);
      await provider.reply(pr, stopper, "Stopped. I won't push to this PR again unless the label is added back.");
    }
    ctx.state.release(key);
    return "stopped";
  }

  if (st.gaveUp) return "idle";

  const sha = pr.headSha;
  const checks = await provider.checks(pr);
  const failing = checks.filter((c) => c.state === "failed");
  const pending = checks.filter((c) => c.state === "pending");
  const doChecks = failing.length > 0 && pending.length === 0 && !st.attempted.includes(`${sha}:checks`);
  const doConflict = pr.conflicting === true && !st.attempted.includes(`${sha}:conflict`);

  if (!doChecks && !doConflict && comments.length === 0) {
    st.seen = allIds;
    return "idle";
  }

  if (st.runs >= cfg.maxRunsPerPr) {
    log.warn(`${key}: reached max_runs_per_pr (${cfg.maxRunsPerPr}), stopping`);
    if (!ctx.dryRun) {
      await provider.postComment(
        pr,
        `mike-pr-steward paused after ${st.runs} runs on this PR. Remove and re-add the \`${cfg.label}\` label to start again.`,
      );
    }
    st.gaveUp = true;
    return "idle";
  }

  log.info(
    `${key}: work: checks=[${doChecks ? failing.map((f) => f.name).join(", ") : ""}] conflict=${doConflict} comments=${comments.length}`,
  );
  if (ctx.dryRun) return "idle";

  const dir = await ensureCheckout(ctx, provider);
  await resetToBranch(dir, pr.headBranch);
  const head = (await git(["rev-parse", "HEAD"], dir)).stdout.trim();
  if (head !== sha) {
    log.info(`${key}: branch moved (${head.slice(0, 8)} != ${sha.slice(0, 8)}), retrying next poll`);
    return "idle";
  }

  st.runs += 1;
  if (doChecks) st.attempted.push(`${sha}:checks`);
  if (doConflict) st.attempted.push(`${sha}:conflict`);
  st.seen = allIds;
  ctx.state.save();

  let conflictFiles: string[] = [];
  if (doConflict) {
    const m = await git(["merge", "--no-edit", `origin/${pr.baseBranch}`], dir, {}, false);
    if (m.code !== 0) {
      conflictFiles = (await git(["diff", "--name-only", "--diff-filter=U"], dir)).stdout.split(/\r?\n/).filter(Boolean);
      if (!conflictFiles.length) await git(["merge", "--abort"], dir, {}, false);
    }
  }

  let result: AgentResult | null = null;
  if (doChecks || conflictFiles.length || comments.length) {
    const logs = doChecks ? await provider.failedLogs(pr, failing, cfg.logTailLines) : {};
    const task = buildTask({
      providerId: provider.id,
      pr,
      failing: doChecks ? failing : [],
      logs,
      conflictFiles,
      comments,
    });
    writeFileSync(join(dir, ".git", TASK_FILE), task);
    result = await ctx.agent.run(dir, cfg.extraAllowedTools);
  }

  // Throw away anything the agent left half-done.
  if (existsSync(join(dir, ".git", "MERGE_HEAD"))) {
    log.warn(`${key}: merge was not completed, aborting it`);
    await git(["merge", "--abort"], dir, {}, false);
  }
  await git(["reset", "--hard", "HEAD"], dir);
  await git(["clean", "-fd"], dir);

  const newHead = (await git(["rev-parse", "HEAD"], dir)).stdout.trim();
  let pushed = false;
  if (newHead !== sha) {
    const anc = await git(["merge-base", "--is-ancestor", sha, newHead], dir, {}, false);
    if (anc.code !== 0) {
      log.error(`${key}: history was rewritten, refusing to push`);
    } else {
      // Never force-push: if someone pushed meanwhile, this fails and we retry next poll.
      const p = await git(["push", "origin", `HEAD:refs/heads/${pr.headBranch}`], dir, await provider.gitEnv(), false);
      pushed = p.code === 0;
      if (!pushed) log.error(`${key}: push failed: ${p.stderr.trim().slice(-500)}`);
    }
  }

  const summary = result?.summary.trim() ?? "";
  if (pushed) {
    const msg = `Pushed \`${newHead.slice(0, 8)}\`.`;
    await provider.postComment(pr, summary ? `${msg}\n\n${summary}` : msg);
  } else if (summary && (doChecks || doConflict)) {
    await provider.postComment(pr, summary);
  }

  const byId = new Map(comments.map((c) => [c.id, c]));
  for (const r of result?.replies ?? []) {
    const c = byId.get(r.id); // only reply to comments we actually handed to the agent
    if (!c || !r.body.trim()) continue;
    try {
      await provider.reply(pr, c, r.body.trim());
    } catch (e) {
      log.error(`${key}: reply to ${c.id} failed: ${(e as Error).message}`);
    }
  }
  log.info(`${key}: done (pushed=${pushed})`);
  return "worked";
}

export async function tick(ctx: Ctx, watches: Watch[]): Promise<void> {
  for (const w of watches) {
    const { provider, cfg } = w;
    let prs: PullRequest[];
    try {
      prs = await provider.listOpen(cfg.start === "label" ? cfg.label : undefined);
    } catch (e) {
      log.error(`${provider.id}: listing PRs failed: ${(e as Error).message}`);
      continue;
    }
    const open = new Set(prs.map((p) => `${provider.id}#${p.id}`));
    const watched = new Set<string>();
    for (const pr of prs) {
      const key = `${provider.id}#${pr.id}`;
      try {
        let labeled = hasLabel(pr, cfg.label);
        if (labeled) {
          ctx.state.unrelease(key);
        } else if (cfg.start === "auto" && !ctx.state.isReleased(key) && (await eligibleForAuto(provider, cfg, pr))) {
          log.info(`${key}: auto-starting`);
          if (!ctx.dryRun) {
            await provider.addLabel(pr, cfg.label);
            pr.labels.push(cfg.label);
          }
          labeled = true;
        }
        if (!labeled) continue;
        watched.add(key);
        if ((await handlePr(ctx, w, pr)) === "stopped") watched.delete(key);
      } catch (e) {
        log.error(`${key}: ${(e as Error).stack ?? e}`);
        watched.add(key); // keep state on transient errors
      }
      ctx.state.save();
    }
    for (const k of ctx.state.reconcile(provider.id, watched, open)) log.info(`${k}: no longer watched`);
    ctx.state.save();
  }
}

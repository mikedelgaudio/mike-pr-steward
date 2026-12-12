import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildTask, TASK_FILE, type Agent, type AgentResult } from "./agent.js";
import type { WatchConfig } from "./config.js";
import { run } from "./exec.js";
import { log } from "./log.js";
import type { Runner } from "./runner.js";
import type { State } from "./state.js";
import { ProviderError, type Check, type Comment, type Provider, type PullRequest } from "./types.js";

export interface Ctx {
  workdir: string;
  /** The agent to use for new jobs (may be swapped when settings change). */
  agent: Agent;
  state: State;
  dryRun: boolean;
  runner: Runner;
}

export interface Watch {
  provider: Provider;
  cfg: WatchConfig;
}

const git = (args: string[], cwd: string, env: Record<string, string> = {}, check = true) =>
  run("git", args, { cwd, env, check, timeoutMs: 900_000 });

const hasLabel = (pr: PullRequest, label: string) => pr.labels.some((l) => l.toLowerCase() === label.toLowerCase());
const mentions = (body: string, phrase: string) => !!phrase && body.toLowerCase().includes(phrase.toLowerCase());
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "__");

/** Last error logged per scope, so a problem that persists across polls is logged once, not every minute. */
const lastError = new Map<string, string>();

/**
 * Log a failed platform call. Temporary problems (timeouts, rate limits, outages) are
 * warnings that retry next poll; anything else is an error the owner needs to fix.
 */
function reportError(scope: string, what: string, e: unknown): void {
  const transient = e instanceof ProviderError && e.transient;
  const msg = e instanceof ProviderError ? e.message : ((e as Error)?.stack ?? String(e));
  const line = `${scope}: ${what}${transient ? " (will retry next poll)" : ""}: ${msg}`;
  if (lastError.get(scope) === msg) {
    log.debug(line);
    return;
  }
  lastError.set(scope, msg);
  if (transient) log.warn(line);
  else log.error(line);
}
const clearError = (scope: string) => lastError.delete(scope);

// ---------------------------------------------------------------------------
// checkouts: one shared clone per repo, one git worktree per PR
// ---------------------------------------------------------------------------

export const cloneDir = (workdir: string, providerId: string) => join(workdir, "repos", safe(providerId));
export const worktreeDir = (workdir: string, providerId: string, prId: string) =>
  join(workdir, "worktrees", safe(providerId), `pr-${safe(prId)}`);

async function gitPath(dir: string, name: string): Promise<string> {
  const out = (await git(["rev-parse", "--git-path", name], dir)).stdout.trim();
  return resolve(dir, out);
}

/** Fetch the repo and make sure this PR has a worktree. Fetching is serialized per repo. */
async function prepareWorktree(ctx: Ctx, provider: Provider, pr: PullRequest): Promise<string> {
  const main = cloneDir(ctx.workdir, provider.id);
  const wt = worktreeDir(ctx.workdir, provider.id, pr.id);
  await ctx.runner.withLock(`repo:${provider.id}`, async () => {
    const env = await provider.gitEnv();
    if (!existsSync(join(main, ".git"))) {
      mkdirSync(join(ctx.workdir, "repos"), { recursive: true });
      await git(["clone", "--no-checkout", await provider.cloneUrl(), main], ctx.workdir, env);
    }
    // The task file lives at each worktree's root; never let it be committed.
    const exclude = join(main, ".git", "info", "exclude");
    mkdirSync(join(main, ".git", "info"), { recursive: true });
    const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!cur.split(/\r?\n/).includes(TASK_FILE)) writeFileSync(exclude, `${cur}${cur.endsWith("\n") || !cur ? "" : "\n"}${TASK_FILE}\n`);

    await git(["fetch", "origin", "--prune"], main, env);
    if (!existsSync(join(wt, ".git"))) {
      await git(["worktree", "prune"], main, {}, false);
      mkdirSync(join(wt, ".."), { recursive: true });
      await git(["worktree", "add", "--detach", "--force", wt, `origin/${pr.headBranch}`], main);
    }
  });

  if (existsSync(await gitPath(wt, "MERGE_HEAD"))) await git(["merge", "--abort"], wt, {}, false);
  await git(["checkout", "--detach", "--force", `origin/${pr.headBranch}`], wt);
  await git(["reset", "--hard", `origin/${pr.headBranch}`], wt);
  // -fd (not -fdx): keep ignored files like node_modules so test runs stay fast.
  await git(["clean", "-fd"], wt);
  return wt;
}

async function removeWorktree(ctx: Ctx, providerId: string, prId: string): Promise<void> {
  const main = cloneDir(ctx.workdir, providerId);
  const wt = worktreeDir(ctx.workdir, providerId, prId);
  if (!existsSync(wt)) return;
  await ctx.runner.withLock(`repo:${providerId}`, async () => {
    await git(["worktree", "remove", "--force", wt], main, {}, false);
    rmSync(wt, { recursive: true, force: true });
    await git(["worktree", "prune"], main, {}, false);
  });
}

/** Resolve steward-side instructions, re-reading files every run so edits apply immediately. */
export function readOwnerInstructions(sources: WatchConfig["ownerInstructions"], key: string) {
  const out: { label: string; text: string }[] = [];
  for (const s of sources ?? []) {
    let text = s.text ?? "";
    if (s.file) {
      try {
        text = readFileSync(s.file, "utf8");
      } catch (e) {
        log.warn(`${key}: can't read instructions file ${s.file}: ${(e as Error).message}`);
        continue;
      }
    }
    if (text.trim()) out.push({ label: s.label, text: text.slice(0, MAX_INSTRUCTION_BYTES) });
  }
  return out;
}

const INSTRUCTION_FILE = /^(AGENTS\.md|CLAUDE\.md|\.github\/copilot-instructions\.md|\.github\/instructions\/[^/]+\.instructions\.md)$/;
const MAX_INSTRUCTION_BYTES = 20_000;

/** Read agent instruction files from the default branch, never from the PR branch. */
export async function readDefaultBranchInstructions(dir: string, fallbackBranch: string) {
  const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir, {}, false);
  const ref = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : `origin/${fallbackBranch}`;
  const files = (await git(["ls-tree", "-r", "--name-only", ref], dir, {}, false)).stdout
    .split(/\r?\n/)
    .filter((f) => INSTRUCTION_FILE.test(f));
  const out: { path: string; text: string }[] = [];
  for (const path of files) {
    const r = await git(["show", `${ref}:${path}`], dir, {}, false);
    if (r.code === 0) out.push({ path, text: r.stdout.slice(0, MAX_INSTRUCTION_BYTES) });
  }
  return { branch: ref.replace(/^origin\//, ""), files: out };
}

// ---------------------------------------------------------------------------
// assessing a PR (cheap, inline) and working on it (agent run, queued)
// ---------------------------------------------------------------------------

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

/**
 * Turn on the platform's auto-merge for a PR that is green with nothing left to do.
 * Tried once per commit, so a refusal isn't repeated every poll and a person who turns
 * it off isn't overridden until the next push.
 */
async function maybeAutoMerge(ctx: Ctx, w: Watch, pr: PullRequest, key: string): Promise<void> {
  const { provider, cfg } = w;
  const st = ctx.state.pr(key);
  const mark = `${pr.headSha}:automerge`;
  if (pr.autoMerge || pr.isDraft || pr.changesRequested || pr.conflicting !== false || st.attempted.includes(mark)) return;
  st.attempted.push(mark);
  if (ctx.dryRun) {
    log.info(`${key}: would turn on auto-merge (${cfg.mergeMethod})`);
    return;
  }
  try {
    await provider.enableAutoMerge(pr, cfg.mergeMethod);
  } catch (e) {
    log.warn(`${key}: couldn't turn on auto-merge: ${(e as Error).message}`);
    return;
  }
  st.autoMerged = true;
  log.info(`${key}: auto-merge on (${cfg.mergeMethod})`);
  await provider.postComment(
    pr,
    `Checks pass and nothing is left to address, so I turned on auto-merge (${cfg.mergeMethod}). ` +
      `It merges once the branch's required reviews and checks are met. Comment \`${cfg.stopCommand}\` to turn it off.`,
  );
}

/** Turn off auto-merge, but only if the steward was the one who turned it on. */
async function undoAutoMerge(ctx: Ctx, provider: Provider, pr: PullRequest, key: string, why: string): Promise<void> {
  const st = ctx.state.peek(key);
  if (!st?.autoMerged) return;
  st.autoMerged = false;
  if (ctx.dryRun) return;
  try {
    await provider.disableAutoMerge(pr);
    log.info(`${key}: auto-merge off (${why})`);
  } catch (e) {
    log.warn(`${key}: couldn't turn off auto-merge: ${(e as Error).message}`);
  }
}

export interface Plan {
  key: string;
  failing: Check[];
  doChecks: boolean;
  doConflict: boolean;
  comments: Comment[];
  allIds: string[];
}

/** Decide whether a labeled PR needs work. Handles stop commands and the run cap. */
export async function assessPr(ctx: Ctx, w: Watch, pr: PullRequest): Promise<Plan | "idle" | "stopped"> {
  const { provider, cfg } = w;
  const key = `${provider.id}#${pr.id}`;
  if (pr.isFork || (pr.isDraft && !cfg.includeDrafts)) return "idle";
  const st = ctx.state.pr(key);

  const { fresh, allIds } = await selectNewComments(provider, pr, st, cfg.handleExistingComments);

  // "@steward stop" from a trusted commenter: drop the label and step away.
  const stopper = fresh.find((c) => !c.isBot && mentions(c.body, cfg.stopCommand));
  if (stopper) {
    log.info(`${key}: stop requested by @${stopper.user}`);
    await undoAutoMerge(ctx, provider, pr, key, "stopped");
    if (!ctx.dryRun) {
      await provider.removeLabel(pr, cfg.label);
      await provider.reply(pr, stopper, "Stopped. I won't push to this PR again unless it's started again.");
    }
    ctx.state.release(key);
    return "stopped";
  }

  // Start/stop commands are instructions to the steward, not review feedback.
  const comments = fresh.filter((c) => !mentions(c.body, cfg.startCommand) && !mentions(c.body, cfg.stopCommand));
  if (st.gaveUp) return "idle";

  const sha = pr.headSha;
  // Failing checks are only acted on once per commit, so once that's happened there's
  // no need to read them again until the next push.
  const checksDone = st.attempted.includes(`${sha}:checks`);
  const checks = checksDone ? [] : await provider.checks(pr);
  const failing = checks.filter((c) => c.state === "failed");
  const pending = checks.filter((c) => c.state === "pending");
  const doChecks = failing.length > 0 && pending.length === 0 && !checksDone;
  const doConflict = pr.conflicting === true && !st.attempted.includes(`${sha}:conflict`);

  // Someone (or GitHub, after a push) turned it off: it's no longer ours to undo.
  if (st.autoMerged && !pr.autoMerge) st.autoMerged = false;
  // Never leave auto-merge on while something still needs fixing.
  if (failing.length || pr.conflicting === true || comments.length || pr.changesRequested) {
    await undoAutoMerge(ctx, provider, pr, key, "the PR needs work again");
  }

  if (!doChecks && !doConflict && comments.length === 0) {
    st.seen = allIds;
    // Green means every check was read for this commit and all passed.
    if (cfg.autoMerge && !checksDone && !failing.length && !pending.length) await maybeAutoMerge(ctx, w, pr, key);
    return "idle";
  }

  if (st.runs >= cfg.maxRunsPerPr) {
    log.warn(`${key}: reached max_runs_per_pr (${cfg.maxRunsPerPr}), pausing`);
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
  return { key, failing, doChecks, doConflict, comments, allIds };
}

/** Do the planned work in this PR's own worktree. Safe to run alongside other PRs. */
/** Put a cancelled PR's worktree back exactly as the branch was: no merge, no edits, no local commits. */
async function discardRun(dir: string, sha: string): Promise<void> {
  if (existsSync(await gitPath(dir, "MERGE_HEAD"))) await git(["merge", "--abort"], dir, {}, false);
  await git(["checkout", "--detach", "--force", sha], dir, {}, false);
  await git(["reset", "--hard", sha], dir, {}, false);
  await git(["clean", "-fd"], dir, {}, false);
  rmSync(join(dir, TASK_FILE), { force: true });
}

export async function workPr(
  ctx: Ctx,
  w: Watch,
  pr: PullRequest,
  plan: Plan,
  agent: Agent,
  signal?: AbortSignal,
): Promise<void> {
  const { provider, cfg } = w;
  const { key, failing, doChecks, doConflict, comments } = plan;
  const st = ctx.state.pr(key);
  const sha = pr.headSha;
  const cancelled = async (dir: string) => {
    if (!signal?.aborted) return false;
    await discardRun(dir, sha);
    log.info(`${key}: cancelled; changes discarded, nothing pushed. New activity on the PR will pick it up again.`);
    return true;
  };

  const dir = await prepareWorktree(ctx, provider, pr);
  if (await cancelled(dir)) return;
  const head = (await git(["rev-parse", "HEAD"], dir)).stdout.trim();
  if (head !== sha) {
    log.info(`${key}: branch moved (${head.slice(0, 8)} != ${sha.slice(0, 8)}), retrying next poll`);
    return;
  }

  st.runs += 1;
  if (doChecks) st.attempted.push(`${sha}:checks`);
  if (doConflict) st.attempted.push(`${sha}:conflict`);
  st.seen = plan.allIds;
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
    const instr = await readDefaultBranchInstructions(dir, pr.baseBranch);
    const task = buildTask({
      ownerInstructions: readOwnerInstructions(cfg.ownerInstructions, key),
      instructions: instr.files,
      defaultBranch: instr.branch,
      providerId: provider.id,
      pr,
      failing: doChecks ? failing : [],
      logs,
      conflictFiles,
      comments,
    });
    writeFileSync(join(dir, TASK_FILE), task);
    log.info(`${key}: running ${agent.name}`);
    result = await agent.run(dir, cfg.extraAllowedTools, signal);
  }
  // Last point to back out: once a push starts it can't be undone.
  if (await cancelled(dir)) return;
  if (!ctx.dryRun && !(await provider.isOpen(pr))) {
    await discardRun(dir, sha);
    log.info(`${key}: PR was merged or closed while the agent ran; changes discarded, nothing pushed`);
    return;
  }

  // Throw away anything the agent left half-done.
  if (existsSync(await gitPath(dir, "MERGE_HEAD"))) {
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
      continue;
    }
    // Only when the fix actually reached the PR, so a reviewer never sees a thread
    // resolved for a change that isn't there.
    if (pushed && r.fixed && cfg.resolveThreads) {
      try {
        await provider.resolveThread(pr, c);
      } catch (e) {
        log.warn(`${key}: couldn't resolve the thread for ${c.id}: ${(e as Error).message}`);
      }
    }
  }
  log.info(`${key}: done (pushed=${pushed})`);
}

// ---------------------------------------------------------------------------
// polling
// ---------------------------------------------------------------------------

/**
 * Look for "@steward start" comments on open, unlabeled PRs and opt them in.
 */
async function processStartCommands(ctx: Ctx, w: Watch, prs: PullRequest[]): Promise<void> {
  const { provider, cfg } = w;
  if (!cfg.startCommand) return;
  const now = new Date().toISOString();
  const last = ctx.state.lastStartScan(provider.id);
  // Providers without a repo-wide comment feed read every open PR's comments to find
  // start commands, so they scan less often than they poll.
  if (last && provider.startScanSeconds && Date.now() - Date.parse(last) < provider.startScanSeconds * 1000) return;
  // First run: only look back a few minutes so old comments don't trigger anything.
  const since = last ?? new Date(Date.now() - 10 * 60_000).toISOString();
  const candidates = prs.filter((p) => !hasLabel(p, cfg.label) && !p.isFork);
  if (candidates.length) {
    const byId = new Map(candidates.map((p) => [p.id, p]));
    for (const { prId, comment } of await provider.recentComments(candidates, since)) {
      const pr = byId.get(prId);
      const key = `${provider.id}#${prId}`;
      const handledId = `${key}|${comment.id}`;
      if (!pr || hasLabel(pr, cfg.label) || ctx.state.startHandled(handledId)) continue;
      if (comment.isBot || comment.body.includes(provider.marker) || !mentions(comment.body, cfg.startCommand)) continue;
      if (!(await provider.isTrusted(comment))) {
        log.info(`${key}: ignoring start request from untrusted @${comment.user}`);
        continue;
      }
      log.info(`${key}: start requested by @${comment.user}`);
      ctx.state.markStartHandled(handledId);
      if (ctx.dryRun) continue;
      await provider.addLabel(pr, cfg.label);
      pr.labels.push(cfg.label);
      ctx.state.unrelease(key);
      await provider.reply(
        pr,
        comment,
        `On it. I'll watch this PR for failing checks, merge conflicts, and review feedback. Comment \`${cfg.stopCommand}\` or remove the \`${cfg.label}\` label to stop me.`,
      );
    }
  }
  ctx.state.setStartScan(provider.id, now);
}

/**
 * One poll: discover PRs, handle start/stop and auto-labeling inline, and queue
 * agent work on the runner. Returns without waiting for queued work.
 */
export async function tick(ctx: Ctx, watches: Watch[]): Promise<void> {
  for (const w of watches) {
    const { provider, cfg } = w;
    let prs: PullRequest[];
    try {
      // Unlabeled PRs are needed too, for auto mode and start commands.
      const needAll = cfg.start === "auto" || !!cfg.startCommand;
      prs = await provider.listOpen(needAll ? undefined : cfg.label);
    } catch (e) {
      reportError(provider.id, "listing PRs failed", e);
      continue;
    }
    clearError(provider.id);
    const keyOf = (p: PullRequest) => `${provider.id}#${p.id}`;
    const open = new Set(prs.map(keyOf));


    // Auto mode, first run: remember what's already open so only new activity starts it.
    if (cfg.start === "auto" && !ctx.state.hasBaseline(provider.id)) {
      const entries: Record<string, { sha: string; draft: boolean }> = {};
      for (const p of prs) if (!hasLabel(p, cfg.label)) entries[keyOf(p)] = { sha: p.headSha, draft: p.isDraft };
      ctx.state.setBaseline(provider.id, entries);
      const n = Object.keys(entries).length;
      if (n) log.info(`${provider.id}: auto mode first run: ${n} existing PR(s) will start on their next push`);
    }

    try {
      await processStartCommands(ctx, w, prs);
      clearError(`${provider.id} start`);
    } catch (e) {
      reportError(`${provider.id} start`, "checking start commands failed", e);
    }

    const watched = new Set<string>();
    for (const pr of prs) {
      const key = keyOf(pr);
      try {
        let labeled = hasLabel(pr, cfg.label);
        if (labeled) {
          ctx.state.unrelease(key);
          ctx.state.forgetBaseline(provider.id, key);
        } else if (
          cfg.start === "auto" &&
          !ctx.state.isReleased(key) &&
          !ctx.state.isPreexisting(provider.id, key, pr.headSha, pr.isDraft) &&
          (await eligibleForAuto(provider, cfg, pr))
        ) {
          log.info(`${key}: auto-starting`);
          if (!ctx.dryRun) {
            await provider.addLabel(pr, cfg.label);
            pr.labels.push(cfg.label);
          }
          labeled = true;
        }
        if (!labeled) continue;
        watched.add(key);
        if (ctx.runner.isBusy(key)) continue; // already being worked on

        const plan = await assessPr(ctx, w, pr);
        clearError(key);
        if (plan === "stopped") watched.delete(key);
        if (typeof plan !== "object" || ctx.dryRun) continue;

        const agent = ctx.agent;
        ctx.runner.submit({ key, title: pr.title, url: pr.url }, async (signal) => {
          try {
            await workPr(ctx, w, pr, plan, agent, signal);
          } catch (e) {
            log.error(`${key}: ${(e as Error).stack ?? e}`);
          } finally {
            ctx.state.save();
          }
        });
      } catch (e) {
        reportError(key, "checking the PR failed", e);
        if (hasLabel(pr, cfg.label)) watched.add(key); // keep state on transient errors
      }
      ctx.state.save();
    }

    const prIdOf = (k: string) => k.slice(provider.id.length + 1);

    // A run whose PR was merged, closed, or unlabeled mid-run is cancelled so it can't push
    // afterwards; its worktree is removed once it has stopped.
    for (const j of ctx.runner.jobs()) {
      if (!j.key.startsWith(provider.id + "#") || watched.has(j.key) || j.cancelling) continue;
      log.info(`${j.key}: PR was ${open.has(j.key) ? "unlabeled" : "merged or closed"}; cancelling its run`);
      void ctx.runner.cancel(j.key).then(() => removeWorktree(ctx, provider.id, prIdOf(j.key)).catch(() => {}));
    }

    // Label removed while the PR is still open: the owner stepped in, so hand merging back.
    for (const p of prs) {
      const k = keyOf(p);
      if (!watched.has(k)) await undoAutoMerge(ctx, provider, p, k, "label removed");
    }

    for (const k of ctx.state.reconcile(provider.id, watched, open)) {
      log.info(`${k}: no longer watched`);
      if (!ctx.runner.isBusy(k)) await removeWorktree(ctx, provider.id, prIdOf(k)).catch(() => {});
    }
    ctx.state.save();
  }
}

/**
 * "Stop watching" from the settings page: cancel any run (discarding its
 * changes), remove the label, and leave the PR alone until it's started again.
 */
export async function stopWatching(ctx: Ctx, watches: Watch[], key: string, opts: { wait?: boolean } = {}): Promise<void> {
  const w = watches.find((x) => key.startsWith(x.provider.id + "#"));
  if (!w) throw new Error(`No watched repo for ${key}.`);
  const prId = key.slice(w.provider.id.length + 1);
  // Signal right away (the run checks before pushing), but don't block on its cleanup.
  const cancelling = ctx.runner.cancel(key);
  await undoAutoMerge(ctx, w.provider, { id: prId } as PullRequest, key, "stopped from the settings page");
  if (!ctx.dryRun) {
    // Providers only need the id to remove a label.
    await w.provider.removeLabel({ id: prId } as PullRequest, w.cfg.label);
  }
  ctx.state.release(key);
  ctx.state.save();
  log.info(`${key}: stopped watching from the settings page`);
  if (opts.wait) await cancelling;
}

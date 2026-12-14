import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";
import type { AgentConfig } from "./agent.js";
import type { MergeMethod } from "./types.js";

/** Instructions from the person running the steward: inline text or a file (re-read every run). */
export interface InstructionSource {
  label: string;
  text?: string;
  file?: string;
}

export interface WatchConfig {
  provider: "github" | "azure-devops";
  label: string;
  /** "auto": label eligible PRs automatically. "label": only PRs someone labels. */
  start: "auto" | "label";
  /** Only steward PRs by these authors ("@me" = the signed-in account). Empty = anyone. */
  authors: string[];
  /** A trusted comment containing this phrase removes the label and stops the steward. */
  stopCommand: string;
  /** A trusted comment containing this phrase adds the label and starts the steward ("" disables). */
  startCommand: string;
  includeDrafts: boolean;
  handleExistingComments: boolean;
  /** Safety cap on agent runs per PR. 0 = no cap: it keeps going until green or stuck. */
  maxRunsPerPr: number;
  /**
   * Longest gap between full reads of a quiet PR (comments, checks). PRs whose list
   * fingerprint hasn't changed for a while are read less often, up to this. 0 = read
   * every PR every poll.
   */
  maxIdlePollSeconds: number;
  /** Give up when the same checks still fail after this many pushed fixes in a row. */
  stuckAfter: number;
  /** A trusted comment starting with this gives the steward instructions for that PR. */
  mention: string;
  // What it works on (all on by default).
  fixCi: boolean;
  fixConflicts: boolean;
  /** Review comments from people (bot findings are `includeBots`). */
  addressComments: boolean;
  replyToComments: boolean;
  /** Ask for a re-run, once per commit, of failed jobs the agent says are flaky. */
  rerunFlaky: boolean;
  /** Regenerate conflicted lockfiles with the package manager instead of hand-merging them. */
  regenerateLockfiles: boolean;
  logTailLines: number;
  /** "write" (GitHub only), "any", or "list". */
  trust: "write" | "any" | "list";
  trustedUsers: string[];
  includeBots: boolean;
  /** Resolve a review thread once a pushed change fixed what it asked for. */
  resolveThreads: boolean;
  /** Turn on the platform's auto-merge once a PR is green with nothing left to address. Off by default. */
  autoMerge: boolean;
  mergeMethod: MergeMethod;
  extraAllowedTools: string[];
  /** Steward-side instructions for this repo (global ones are added by the settings layer). */
  ownerInstructions: InstructionSource[];
  // github
  repo?: string;
  // azure devops
  organization?: string;
  project?: string;
  auth?: "az" | "pat";
  patEnv?: string;
}

export interface Config {
  workdir: string;
  pollSeconds: number;
  /** How many PRs the agent may work on at once. 0 = no limit. */
  maxParallel: number;
  /** Port for the local settings page (127.0.0.1 only). 0 = off. */
  uiPort: number;
  /** Raw [defaults] table, used to fill in repos added from the settings page. */
  defaults: Record<string, any>;
  /** Steward-side instructions for every repo. */
  globalInstructions: InstructionSource[];
  agent: AgentConfig;
  watch: WatchConfig[];
}

type Raw = Record<string, any>;

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(1)) : p;
}

function pick<T>(...vals: (T | undefined)[]): T {
  for (const v of vals) if (v !== undefined) return v;
  throw new Error("no value");
}

function instructionSources(t: Raw, scope: string, baseDir: string): InstructionSource[] {
  const out: InstructionSource[] = [];
  if (t.instructions_file) {
    const f = String(t.instructions_file);
    out.push({ label: `${scope} (${f})`, file: resolve(baseDir, expandHome(f)) });
  }
  if (t.instructions) out.push({ label: scope, text: String(t.instructions) });
  return out;
}

export function parseConfig(text: string, baseDir = process.cwd()): Config {
  const raw = parse(text) as Raw;
  const d: Raw = raw.defaults ?? {};
  const a: Raw = raw.agent ?? {};

  const kind = a.kind ?? "copilot";
  if (kind !== "copilot" && kind !== "claude") throw new Error(`config: agent.kind must be "copilot" or "claude"`);
  const command = a.command ?? [kind];
  const agent: AgentConfig = {
    kind,
    command: Array.isArray(command) ? command.map(String) : [String(command)],
    model: a.model ?? "",
    timeoutSeconds: Number(a.timeout_seconds ?? 1800),
    extraAllowedTools: a.extra_allowed_tools ?? [],
    maxAiCredits: a.max_ai_credits ? Number(a.max_ai_credits) : undefined,
    maxBudgetUsd: a.max_budget_usd ? Number(a.max_budget_usd) : undefined,
  };

  if (agent.maxAiCredits !== undefined && agent.maxAiCredits < 30) {
    throw new Error("config: agent.max_ai_credits must be at least 30 (Copilot CLI minimum)");
  }

  // Repos can also be added from the settings page, so an empty list is allowed.
  const watches: Raw[] = raw.watch ?? [];
  const watch = watches.map((w, i) => buildWatch(w, d, `watch[${i}]`, baseDir));

  return {
    workdir: resolve(expandHome(raw.workdir ?? "~/.mike-pr-steward")),
    pollSeconds: Number(raw.poll_seconds ?? 60),
    maxParallel: Number(raw.max_parallel ?? 0),
    uiPort: Number(raw.ui_port ?? 4141),
    defaults: d,
    globalInstructions: instructionSources(raw, "All repos", baseDir),
    agent,
    watch,
  };
}

/** Build one watch from its raw TOML/JSON table plus [defaults]. */
export function buildWatch(w: Raw, d: Raw, where: string, baseDir = process.cwd()): WatchConfig {
  const provider = w.provider;
  if (provider !== "github" && provider !== "azure-devops") {
    throw new Error(`config: ${where}.provider must be "github" or "azure-devops"`);
  }
  const out: WatchConfig = {
    provider,
    label: pick(w.label, d.label, "mike-pr-steward-watching"),
    start: pick(w.start, d.start, "label"),
    authors: pick(w.authors, d.authors, []),
    stopCommand: pick(w.stop_command, d.stop_command, "@steward stop"),
    startCommand: pick(w.start_command, d.start_command, "@steward start"),
    includeDrafts: pick(w.include_drafts, d.include_drafts, false),
    handleExistingComments: pick(w.handle_existing_comments, d.handle_existing_comments, true),
    maxRunsPerPr: pick(w.max_runs_per_pr, d.max_runs_per_pr, 0),
    stuckAfter: pick(w.stuck_after, d.stuck_after, 3),
    maxIdlePollSeconds: pick(w.max_idle_poll_seconds, d.max_idle_poll_seconds, 900),
    mention: pick(w.mention, d.mention, "@steward"),
    fixCi: pick(w.fix_ci, d.fix_ci, true),
    fixConflicts: pick(w.fix_conflicts, d.fix_conflicts, true),
    addressComments: pick(w.address_comments, d.address_comments, true),
    replyToComments: pick(w.reply_to_comments, d.reply_to_comments, true),
    rerunFlaky: pick(w.rerun_flaky, d.rerun_flaky, true),
    regenerateLockfiles: pick(w.regenerate_lockfiles, d.regenerate_lockfiles, true),
    logTailLines: pick(w.log_tail_lines, d.log_tail_lines, 300),
    trust: pick(w.trust, d.trust, provider === "github" ? "write" : "any"),
    trustedUsers: pick(w.trusted_users, d.trusted_users, []),
    includeBots: pick(w.include_bots, d.include_bots, true),
    resolveThreads: pick(w.resolve_threads, d.resolve_threads, true),
    autoMerge: pick(w.auto_merge, d.auto_merge, false),
    mergeMethod: pick(w.merge_method, d.merge_method, "squash"),
    extraAllowedTools: w.extra_allowed_tools ?? [],
    ownerInstructions: instructionSources(w, "This repo", baseDir),
    repo: w.repo,
    organization: w.organization,
    project: w.project,
    auth: w.auth ?? "az",
    patEnv: w.pat_env ?? "AZURE_DEVOPS_PAT",
  };
  if (!out.repo) throw new Error(`config: ${where}.repo is required`);
  if (!Number.isInteger(out.stuckAfter) || out.stuckAfter < 1) throw new Error(`config: ${where}.stuck_after must be 1 or more`);
  if (!["squash", "merge", "rebase"].includes(out.mergeMethod)) {
    throw new Error(`config: ${where}.merge_method must be "squash", "merge" or "rebase"`);
  }
  if (out.start !== "auto" && out.start !== "label") throw new Error(`config: ${where}.start must be "auto" or "label"`);
  if (provider === "azure-devops" && (!out.organization || !out.project)) {
    throw new Error(`config: ${where} needs organization and project for azure-devops`);
  }
  if (provider === "azure-devops" && out.trust === "write") {
    throw new Error(`config: ${where} trust="write" is GitHub-only; use "any" or "list"`);
  }
  return out;
}

export function loadConfig(path: string): Config {
  return parseConfig(readFileSync(path, "utf8"), dirname(resolve(path)));
}

import { KICKOFF_PROMPT, parseResult, type Agent, type AgentConfig, type AgentResult } from "../agent.js";
import { run } from "../exec.js";
import { log } from "../log.js";

const ALLOW = [
  "Read", "Edit", "Write", "Glob", "Grep", "TodoWrite",
  "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  "Bash(git add:*)", "Bash(git commit:*)", "Bash(git rm:*)", "Bash(git mv:*)",
  "Bash(git merge-base:*)", "Bash(ls:*)",
];

const DENY = [
  "Bash(git push:*)", "Bash(git reset:*)", "Bash(git rebase:*)", "Bash(git checkout:*)",
  "Bash(git switch:*)", "Bash(git branch:*)", "Bash(git tag:*)", "Bash(git remote:*)",
  "Bash(git config:*)", "Bash(git fetch:*)", "Bash(gh:*)", "Bash(az:*)", "Bash(curl:*)",
  "Bash(wget:*)", "Bash(ssh:*)", "WebFetch", "WebSearch",
];

export class ClaudeAgent implements Agent {
  readonly name = "claude";
  constructor(private cfg: AgentConfig) {}

  versionArgs(): string[] {
    return [...this.cfg.command.slice(1), "--version"];
  }

  async run(cwd: string, extraAllowedTools: string[], signal?: AbortSignal): Promise<AgentResult | null> {
    const [bin, ...lead] = this.cfg.command;
    const args = [
      ...lead,
      "-p",
      "--output-format", "json",
      // dontAsk: anything not explicitly allowed is denied, never prompted.
      "--permission-mode", "dontAsk",
      // Ignore the PR branch's CLAUDE.md, hooks, skills and project settings; repo
      // instructions come from the default branch via the task file instead.
      "--safe-mode",
    ];
    if (this.cfg.maxBudgetUsd) args.push("--max-budget-usd", String(this.cfg.maxBudgetUsd));
    if (this.cfg.model) args.push("--model", this.cfg.model);
    args.push("--allowedTools", ...ALLOW, ...this.cfg.extraAllowedTools, ...extraAllowedTools);
    args.push("--disallowedTools", ...DENY);

    const r = await run(bin, args, { cwd, input: KICKOFF_PROMPT, check: false, timeoutMs: this.cfg.timeoutSeconds * 1000, signal });
    if (r.aborted) return null;
    let out: any;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      log.error(`claude returned non-JSON (exit ${r.code}): ${(r.stderr || r.stdout).slice(-2000)}`);
      return null;
    }
    if (out.total_cost_usd != null) {
      log.info(`claude finished: cost=$${Number(out.total_cost_usd).toFixed(4)} turns=${out.num_turns} error=${out.is_error}`);
    }
    return parseResult(String(out.result ?? ""));
  }
}

import { KICKOFF_PROMPT, parseResult, type Agent, type AgentConfig, type AgentResult } from "../agent.js";
import { run } from "../exec.js";
import { log } from "../log.js";

/** Allow rules: file edits plus the local git commands needed to commit. Read-only commands need no rule. */
const ALLOW = [
  "write",
  "shell(git add)", "shell(git commit)", "shell(git rm)", "shell(git mv)",
  "shell(git status)", "shell(git diff)", "shell(git log)", "shell(git show)", "shell(git merge-base)",
];

/** Deny rules win over every allow in Copilot CLI. */
const DENY = [
  "shell(git push)", "shell(git reset)", "shell(git rebase)", "shell(git checkout)", "shell(git switch)",
  "shell(git branch)", "shell(git tag)", "shell(git remote)", "shell(git config)", "shell(git fetch)",
  "shell(gh)", "shell(az)", "shell(curl)", "shell(wget)", "shell(ssh)", "shell(scp)",
];

export class CopilotAgent implements Agent {
  readonly name = "copilot";
  constructor(private cfg: AgentConfig) {}

  versionArgs(): string[] {
    return [...this.cfg.command.slice(1), "--version"];
  }

  async run(cwd: string, extraAllowedTools: string[], signal?: AbortSignal): Promise<AgentResult | null> {
    const [bin, ...lead] = this.cfg.command;
    const args = [
      ...lead,
      "-p", KICKOFF_PROMPT,
      "--silent",
      "--no-color",
      "--no-ask-user",
      "--no-auto-update",
      // The steward, not the agent, talks to GitHub: no built-in GitHub MCP tools.
      "--disable-builtin-mcps",
      // Repo instructions come from the default branch via the task file, never the PR branch.
      "--no-custom-instructions",
    ];
    if (this.cfg.model) args.push("--model", this.cfg.model);
    if (this.cfg.maxAiCredits) args.push("--max-ai-credits", String(this.cfg.maxAiCredits));
    for (const t of [...ALLOW, ...this.cfg.extraAllowedTools, ...extraAllowedTools]) args.push(`--allow-tool=${t}`);
    for (const t of DENY) args.push(`--deny-tool=${t}`);

    const r = await run(bin, args, { cwd, check: false, timeoutMs: this.cfg.timeoutSeconds * 1000, signal });
    if (r.aborted) return null;
    if (r.code !== 0 && !r.stdout.trim()) {
      log.error(`copilot exited ${r.code}: ${r.stderr.slice(-2000)}`);
      return null;
    }
    log.info(`copilot finished (exit ${r.code})`);
    return parseResult(r.stdout);
  }
}

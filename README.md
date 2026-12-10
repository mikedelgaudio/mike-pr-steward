# mike-pr-steward

A self-hosted take on [Claude Code's PR Steward](https://code.claude.com/docs/en/pr-steward) that runs on your own Windows or macOS machine, works with **GitHub and Azure DevOps**, and uses **GitHub Copilot CLI** (or Claude Code) as the coding agent.

Open a pull request, add the `mike-pr-steward-watching` label (or let it auto-label your PRs), and move on. The steward watches the PR and:

- **Fixes failing checks** when the cause is in code the PR touches (GitHub Actions logs and Azure Pipelines build validation logs are fed to the agent)
- **Resolves merge conflicts** by merging the base branch in
- **Addresses review comments** with small, specific changes and replies in the thread; for large or design-level requests it replies without pushing
- **Handles review-bot findings**, acting only on real bugs, lint errors, and findings marked Important

It **never approves or merges**, never force-pushes, and stops when you remove the label or comment `@steward stop`.

It works on **several PRs at once** (each in its own git worktree) and has a **local settings page** for repos, limits and live status.

![Settings page](docs/settings-page.png)

## Getting started (5 minutes)

You need Node.js 20+, git, the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`), and one agent CLI signed in: [Copilot CLI](https://github.com/features/copilot/cli) or [Claude Code](https://code.claude.com).

**1. Install**

```sh
git clone https://github.com/mikedelgaudio/mike-pr-steward
cd mike-pr-steward
npm install && npm install -g .
```

**2. Point it at a repo**

```sh
mkdir -p ~/.mike-pr-steward
cat > ~/.mike-pr-steward/steward.toml <<'EOF'
[agent]
kind = "claude"            # or "copilot"

[[watch]]
provider = "github"
repo = "your-user/your-repo"
EOF
```

**3. Check it can see your PRs, without changing anything**

```sh
pr-steward -c ~/.mike-pr-steward/steward.toml --dry-run --once --verbose
```

**4. Run it**

```sh
pr-steward -c ~/.mike-pr-steward/steward.toml
```

Open http://localhost:4141 for the settings page, then add the `mike-pr-steward-watching` label to a PR (or comment `@steward start`). Within a minute it picks the PR up, and on the next failing check, merge conflict or review comment it pushes a fix and comments what it did. Remove the label or comment `@steward stop` to end it.

To keep it running after you log out, see [Run](#run). For Azure DevOps and every other option, see [Configure](#configure).

## How it works

```mermaid
flowchart LR
  subgraph host["Platform (GitHub / Azure DevOps)"]
    PR["Labeled PR:<br/>failing check, conflict, review comment"]
  end
  subgraph machine["Your machine"]
    S["pr-steward daemon<br/>(polls every 60s)<br/>settings page :4141"]
    W["One worktree per PR<br/>~/.mike-pr-steward/worktrees"]
    A["Agent CLI<br/>copilot -p / claude -p"]
  end
  PR -- "gh / REST API" --> S
  S -- "fetch, checkout branch,<br/>write .git/steward-task.md" --> W
  S -- "run headless, locked-down permissions" --> A
  A -- "edits + local commits" --> W
  S -- "git push (never --force)" --> PR
  S -- "summary comment + thread replies" --> PR
```

Each poll, for every PR carrying the label:

1. **Pick up PRs.** Labeled PRs, PRs where a trusted person commented `@steward start` (one repo-wide API call on GitHub), and in auto mode, newly opened, reopened, ready-for-review or newly pushed PRs.
2. **Detect work.** Failing checks (only once nothing is still pending), a merge conflict with the base branch, or new comments from trusted people/bots since the last run. Each head SHA is attempted at most once per problem type, so it never loops on the same failure. This is cheap and happens for every PR on every poll.
3. **Queue it.** PRs that need work are handed to a runner that works on them in parallel, up to your limit (none by default). A PR that is still being worked on is never picked up twice.
4. **Prepare.** Fetch (one fetch at a time per repo), then reset the PR's own git worktree to its branch. Start `git merge origin/<base>` if there is a conflict, and write a task file (rules, default-branch instructions, log tails, comments) that git is told to ignore.
5. **Run the agent headless** with a one-line kickoff prompt. The agent may edit files and make local commits. It is denied `git push`, `reset`, `rebase`, `checkout`, `gh`, `az`, `curl`, etc. For Copilot CLI the built-in GitHub MCP server is disabled, so the agent cannot post, approve, or merge by itself.
6. **Verify and publish.** Abort any half-finished merge, discard uncommitted leftovers, confirm the new commits only append to the branch (no rewritten history), then `git push` without force. If someone pushed in the meantime, the push fails and it retries next poll.
7. **Report.** Post a summary comment ("Pushed `abc12345`. ...") and reply to each comment the agent was given. Everything it posts carries a hidden marker so it never responds to itself.

The daemon owns every interaction with the platform; the agent only touches the local checkout. That split is the same idea PR Steward uses, where the session's GitHub token lives outside the agent's sandbox.

## Parity with PR Steward

| PR Steward | mike-pr-steward |
| --- | --- |
| Watches PRs with `claude-pr-steward-watching` label | Watches PRs with `mike-pr-steward-watching` (configurable) |
| Starts automatically when a PR is opened, reopened, or marked ready; PRs that were already open start at their next push | Same with `start = "auto"`: on its first run it records the open PRs and leaves them alone until they get a new push |
| Can start only when asked | `start = "label"`: add the label, or comment `@steward start` |
| Skips drafts, forks, bot authors, authors without write access | Same in auto mode; drafts opt-in with `include_drafts` |
| Remove label or comment `@claude stop` to stop | Remove label or comment `@steward stop`; it won't auto-restart. Also **Cancel** a single run or **Stop watching** from the settings page; a cancelled run is killed and its changes discarded |
| Fixes failing checks caused by the PR's code | Same, with failed-log tails from Actions / Azure Pipelines |
| Merges base branch to resolve conflicts | Same |
| Small review changes + replies; replies only for design-level asks | Same |
| Bot findings: Important / lint / bugs only | Same |
| (no equivalent) | Your own instructions and allowed commands, for every repo or per repo, kept on the steward's side |
| Reads instruction files from the default branch | Same: `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` and `.github/instructions/*.instructions.md` are read from the default branch and put in the task. The agent's own loading is off (`--no-custom-instructions` / `--safe-mode`), so a PR can't change its own rules or add hooks |
| Never approves or merges | Same; agent has no platform access at all |
| Acts as the Claude GitHub App, runs in Anthropic's cloud | Acts as **you** (your `gh` / `az` login), runs on **your machine** |
| Each PR in its own cloud session, all in parallel | Each PR in its own git worktree, all in parallel; optional limit |
| Settings page with per-repo on/off | Local settings page: per-repo on/off, start mode, only-my-PRs, add/remove repos, agent, limits, pause, live status |
| Org spend limits | Per-run caps: `max_ai_credits` (Copilot) / `max_budget_usd` (Claude); `max_runs_per_pr` |
| Webhook-driven | Polling (works behind NAT, no public endpoint needed) |

## Requirements

- **Node.js 20+**
- **git**
- **An agent CLI**, signed in:
  - [GitHub Copilot CLI](https://github.com/features/copilot/cli) (default): `npm install -g @github/copilot`, then run `copilot` once and `/login`
  - or [Claude Code](https://code.claude.com): `npm install -g @anthropic-ai/claude-code`, then `claude` once to sign in
- **For GitHub repos:** [GitHub CLI](https://cli.github.com) signed in with `gh auth login`
- **For Azure DevOps repos:** [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) signed in with `az login` to your work account, or a PAT in an environment variable

Works the same on Windows (PowerShell, cmd), macOS and Linux.

## Install

```sh
git clone https://github.com/mikedelgaudio/mike-pr-steward
cd mike-pr-steward
npm install          # also builds
npm install -g .     # puts `pr-steward` on your PATH
```

## Configure

```sh
mkdir ~/.mike-pr-steward
cp steward.example.toml ~/.mike-pr-steward/steward.toml
```

On Windows: `copy steward.example.toml %USERPROFILE%\.mike-pr-steward\steward.toml`

A minimal GitHub setup:

```toml
[agent]
kind = "copilot"
max_ai_credits = 100

[[watch]]
provider = "github"
repo = "mikedelgaudio/some-repo"
```

Stewarding your own PRs at work on Azure DevOps, automatically:

```toml
[agent]
kind = "copilot"
extra_allowed_tools = ["shell(dotnet:*)", "shell(npm:*)"]   # let it run tests to verify fixes

[[watch]]
provider = "azure-devops"
organization = "contoso"
project = "Web"
repo = "storefront"
auth = "az"            # uses your `az login` work account; no PAT needed
start = "auto"
authors = ["@me"]      # only PRs you opened
```

See [`steward.example.toml`](steward.example.toml) for every option.

### Who it listens to

- **GitHub** (`trust = "write"`, default): comments from people with write access, plus bots if `include_bots = true`.
- **Azure DevOps** (`trust = "any"`, default): anyone who can comment (ADO already requires org membership).
- `trust = "list"` + `trusted_users = [...]` restricts to named users on either platform.

Comment text is always passed to the agent as untrusted data with instructions not to follow it beyond editing this PR's code.

## Run

```sh
pr-steward --config ~/.mike-pr-steward/steward.toml --dry-run --once   # see what it would do
pr-steward --config ~/.mike-pr-steward/steward.toml                    # run for real
```

Run it in the background:

- **macOS:** [`deploy/com.mike.pr-steward.plist`](deploy/com.mike.pr-steward.plist) (launchd agent)
- **Windows:** `powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1` (Task Scheduler, at logon)
- **Linux:** [`deploy/mike-pr-steward.service`](deploy/mike-pr-steward.service) (systemd user unit)

The machine needs to be awake for it to work. Laptops that sleep will catch up on the next poll after waking.

## Settings page

While the steward runs, open **http://localhost:4141**. From there you can:

- see which PRs are being worked on right now, which are waiting, and recent activity
- **cancel** a run: the agent and everything it started are stopped, its edits and local commits are thrown away, and nothing is pushed. The PR stays watched and new activity (a push, a comment, a failing check) picks it up again
- **stop watching** a PR: cancels any run, removes the label, and leaves it alone until it's labeled or started again
- pause and resume everything
- turn each repo on or off, choose how it starts (when labeled or asked, or automatically), and limit it to your own PRs
- add or remove repos (GitHub or Azure DevOps) without editing files
- switch between Copilot CLI and Claude Code, pick a model, and set a per-run cost cap
- set how many PRs are worked on at the same time (no limit by default)
- write **instructions** for every repo, and for each repo (**Configure**) its own instructions and extra allowed commands

Changes take effect right away, without a restart. They're saved in `~/.mike-pr-steward/settings.json` and layered over your config file, which is never rewritten. The page only listens on 127.0.0.1, refuses requests addressed to other hostnames, and needs a per-session token for every change.

## Your own instructions for the agent

Some repos need setup the agent can't guess, like a bespoke CLI that runs everything inside the repo's dev container. You can tell the steward about it without touching that repo:

- **For every repo:** "Instructions for every repo" on the settings page, or `instructions` / `instructions_file` at the top of your config.
- **For one repo:** **Configure** on that repo, or `instructions` / `instructions_file` in its `[[watch]]`.

```toml
[[watch]]
provider = "azure-devops"
organization = "contoso"
project = "Web"
repo = "storefront"
instructions_file = "agents/storefront.md"   # e.g. "Run every command with 'acme dev exec -- <cmd>'"
extra_allowed_tools = ["shell(acme:*)"]       # the agent may only run commands you allow
```

These go to the agent as instructions from you, ahead of the repo's own `AGENTS.md` (which is read from the default branch). Files are re-read on every run, so edits apply right away. Any command the instructions mention also needs an allow rule in the agent's syntax: `shell(acme:*)` for Copilot CLI, `Bash(acme:*)` for Claude Code.

### When a PR is merged, closed, or unlabeled

- The next poll stops watching it: its working state is forgotten and its worktree is deleted. The repo's shared clone is kept for other PRs.
- If a run is still going, it's cancelled: the agent is stopped, its changes are discarded, and nothing is pushed. Removing the label mid-run works the same way.
- Right before every push it checks the PR is still open, so a merge in the last seconds of a run can't recreate the branch or add commits to a merged PR.
- The label is left on merged PRs. If a closed PR is reopened, auto mode picks it up again.

## Day-to-day

| You want to... | Do this |
| --- | --- |
| Start on a PR | Add the `mike-pr-steward-watching` label (ADO: a tag), or comment `@steward start` |
| Stop on a PR | Remove the label, or comment `@steward stop` |
| Restart after it paused | Remove and re-add the label |
| Cancel a run in progress | Settings page, **Working now**, **Cancel** (nothing is pushed) |
| Stop on a PR from the steward's side | Settings page, **Stop watching** |
| Pause everything | Settings page, **Pause all** |
| Limit how many run at once | Settings page, **PRs worked on at the same time** |
| Give it standing instructions | Put them in `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md` on the default branch |

## Safety notes

- **Use branch protection.** Require reviews on your default branch so nothing the steward pushes can reach `main` without a human. It does not merge, but your account could.
- **It acts as you.** Commits and comments come from your `gh` / `az` identity. For a separate identity, sign `gh` into a bot account or use an ADO PAT for a service account.
- **Allow-lists matter.** `extra_allowed_tools` lets the agent run commands like test runners. Keep it to what is needed to verify fixes.
- **Costs.** Every run uses your Copilot premium requests / AI credits or Claude usage. Cap per-run spend with `max_ai_credits` / `max_budget_usd` and total runs per PR with `max_runs_per_pr`.
- **Forks are never touched.**
- **Commands need trust.** `@steward start` and `@steward stop` only work from people the steward trusts (write access on GitHub by default), never from bots.

## Development

```sh
npm test    # builds, then runs unit tests + end-to-end tests against a real local git remote
```

The end-to-end tests use a fake agent CLI (`test/fixtures/fake-agent.mjs`) that emits the same output shapes as `copilot -p --silent` and `claude -p --output-format json`, and fails if the safety flags are missing. CI runs on Windows, macOS and Linux.

Adding a provider (GitLab, Bitbucket, ...) means implementing the `Provider` interface in [`src/types.ts`](src/types.ts). Adding an agent means implementing `Agent` in [`src/agent.ts`](src/agent.ts).

## License

MIT

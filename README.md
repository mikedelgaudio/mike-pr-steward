# mike-pr-steward

A self-hosted version of [Claude Code's PR Steward](https://code.claude.com/docs/en/pr-steward). It runs on your own machine, watches labeled pull requests on GitHub or Azure DevOps, and uses Claude Code or GitHub Copilot CLI to fix failing checks (re-running flaky ones), resolve merge conflicts (regenerating lockfiles), and address review comments, until the PR is green or it gets stuck. It pushes fixes as you, replies to each comment, and resolves the threads its fixes address. It never approves or force-pushes, and it only merges if you opt in with `auto_merge = true`, which turns on the platform's auto-merge once a PR is green.

![Settings page](docs/settings-page.png)

## Getting started

You need Node.js 20+, git, the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`), and [Claude Code](https://code.claude.com) or [Copilot CLI](https://github.com/features/copilot/cli) signed in.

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

**3. Try it without changing anything**

```sh
pr-steward -c ~/.mike-pr-steward/steward.toml --dry-run --once --verbose
```

**4. Run it**

```sh
pr-steward -c ~/.mike-pr-steward/steward.toml
```

Add the `mike-pr-steward-watching` label to a PR, or comment `@steward start`. Comment `@steward <instructions>` to steer it on that PR, for example `@steward only fix the lint failures`. Remove the label or comment `@steward stop` to end it. Manage repos, what it works on, limits and running work at http://localhost:4141. It also follows the repo's `AGENTS.md`, `CLAUDE.md`, `.claude/rules/` and `.claude/skills/steward/SKILL.md` from the default branch.

For Azure DevOps and every other option, see [`steward.example.toml`](steward.example.toml). To run it in the background, see [`deploy/`](deploy).

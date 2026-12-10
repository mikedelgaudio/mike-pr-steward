#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createAgent } from "./agents/index.js";
import { loadConfig } from "./config.js";
import { run } from "./exec.js";
import { log, setVerbose } from "./log.js";
import { createProvider } from "./providers/index.js";
import { State } from "./state.js";
import { tick, type Watch } from "./steward.js";

const HELP = `pr-steward: a self-hosted PR steward for GitHub and Azure DevOps

Watches pull requests carrying a label (or auto-labels eligible ones) and uses a
coding agent CLI (GitHub Copilot CLI by default, or Claude Code) to fix failing
checks, resolve merge conflicts, and address review feedback.

Usage: pr-steward [--config steward.toml] [--once] [--dry-run] [--verbose]

  -c, --config    path to config file (default: steward.toml)
      --once      poll once and exit
      --dry-run   log what would be done; never runs the agent, pushes, labels, or comments
  -v, --verbose   debug logging
  -h, --help      show this help
`;

async function have(cmd: string, args: string[]): Promise<boolean> {
  try {
    return (await run(cmd, args, { check: false, timeoutMs: 60_000 })).code === 0;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string", short: "c", default: "steward.toml" },
      once: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      verbose: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  setVerbose(!!values.verbose);
  const cfg = loadConfig(values.config!);
  const dryRun = !!values["dry-run"];
  const agent = createAgent(cfg.agent);

  const needed: [string, string[]][] = [["git", ["--version"]]];
  if (cfg.watch.some((w) => w.provider === "github")) needed.push(["gh", ["--version"]]);
  if (cfg.watch.some((w) => w.provider === "azure-devops" && w.auth === "az")) needed.push(["az", ["--version"]]);
  if (!dryRun) needed.push([cfg.agent.command[0], agent.versionArgs()]);
  const missing: string[] = [];
  for (const [cmd, args] of needed) if (!(await have(cmd, args))) missing.push(cmd);
  if (missing.length) {
    console.error(`Missing or not working on PATH: ${missing.join(", ")}`);
    process.exit(1);
  }

  mkdirSync(cfg.workdir, { recursive: true });
  const state = new State(join(cfg.workdir, "state.json"));
  const watches: Watch[] = cfg.watch.map((w) => ({ provider: createProvider(w), cfg: w }));
  const ctx = { workdir: cfg.workdir, agent, state, dryRun };

  for (const { provider, cfg: w } of watches) {
    log.info(`watching ${provider.id} (start=${w.start}, label "${w.label}", agent ${agent.name})`);
    if (w.start === "auto" && !dryRun) await provider.ensureLabel(w.label).catch(() => {});
  }

  let stopping = false;
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));

  while (!stopping) {
    await tick(ctx, watches);
    if (values.once) break;
    for (let i = 0; i < cfg.pollSeconds && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

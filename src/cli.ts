#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Agent } from "./agent.js";
import { createAgent } from "./agents/index.js";
import { loadConfig } from "./config.js";
import { killAll, run } from "./exec.js";
import { log, setVerbose } from "./log.js";
import { createProvider } from "./providers/index.js";
import { Runner } from "./runner.js";
import { SettingsStore, type Effective } from "./settings.js";
import { State } from "./state.js";
import { stopWatching, tick, type Ctx, type Watch } from "./steward.js";
import { startUi } from "./ui.js";

const HELP = `pr-steward: a self-hosted PR steward for GitHub and Azure DevOps

Watches pull requests carrying a label (or auto-labels eligible ones) and uses a
coding agent CLI (GitHub Copilot CLI by default, or Claude Code) to fix failing
checks, resolve merge conflicts, and address review feedback.

Usage: pr-steward [--config steward.toml] [--once] [--dry-run] [--verbose]

  -c, --config    path to config file (default: steward.toml)
      --once      poll once, wait for running work, and exit
      --dry-run   log what would be done; never runs the agent, pushes, labels, or comments
      --port      settings page port (default from config, 4141; 0 picks a free port)
      --no-ui     don't serve the settings page
  -v, --verbose   debug logging
  -h, --help      show this help
`;

function version(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")).version;
  } catch {
    return "dev";
  }
}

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
      port: { type: "string" },
      "no-ui": { type: "boolean", default: false },
      verbose: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  setVerbose(!!values.verbose);
  const configPath = resolve(values.config!);
  const base = loadConfig(configPath);
  const dryRun = !!values["dry-run"];

  mkdirSync(base.workdir, { recursive: true });
  const settings = new SettingsStore(join(base.workdir, "settings.json"), base);
  const state = new State(join(base.workdir, "state.json"));
  let eff = settings.get();

  const needed: [string, string[]][] = [["git", ["--version"]]];
  if (eff.repos.some((r) => r.cfg.provider === "github")) needed.push(["gh", ["--version"]]);
  if (eff.repos.some((r) => r.cfg.provider === "azure-devops" && r.cfg.auth === "az")) needed.push(["az", ["--version"]]);
  if (!dryRun) {
    const a = createAgent(eff.agent);
    needed.push([eff.agent.command[0], a.versionArgs()]);
  }
  const missing: string[] = [];
  for (const [cmd, args] of needed) if (!(await have(cmd, args))) missing.push(cmd);
  if (missing.length) {
    console.error(`Missing or not working on PATH: ${missing.join(", ")}`);
    process.exit(1);
  }

  const runner = new Runner(eff.maxParallel);
  const ctx: Ctx = { workdir: base.workdir, agent: createAgent(eff.agent), state, dryRun, runner };

  // Rebuild agents/providers only when their settings actually change, so caches survive.
  let agentKey = JSON.stringify(eff.agent);
  const providers = new Map<string, { key: string; watch: Watch }>();
  const labelsEnsured = new Set<string>();

  function apply(next: Effective): Watch[] {
    runner.maxParallel = next.maxParallel;
    const ak = JSON.stringify(next.agent);
    if (ak !== agentKey) {
      ctx.agent = createAgent(next.agent);
      agentKey = ak;
      log.info(`agent is now ${ctx.agent.name}${next.agent.model ? ` (${next.agent.model})` : ""}`);
    }
    const watches: Watch[] = [];
    for (const r of next.repos) {
      if (!r.enabled) continue;
      const key = JSON.stringify(r.cfg);
      let entry = providers.get(r.id);
      if (!entry || entry.key !== key) {
        entry = { key, watch: { provider: createProvider(r.cfg), cfg: r.cfg } };
        providers.set(r.id, entry);
      }
      watches.push(entry.watch);
    }
    return watches;
  }

  let watches: Watch[] = [];
  let lastPoll: number | null = null;
  let wake: (() => void) | null = null;
  settings.onChange(() => wake?.());

  if (!values["no-ui"] && !values.once) {
    const port = values.port !== undefined ? Number(values.port) : base.uiPort;
    if (port > 0 || values.port !== undefined) {
      try {
        const ui = await startUi(port, {
          settings, runner, state, configPath, version: version(), lastPoll: () => lastPoll,
          stopWatching: (key) => stopWatching(ctx, watches, key),
        });
        log.info(`settings page: ${ui.url}`);
      } catch (e) {
        log.warn(`settings page not started: ${(e as Error).message}`);
      }
    }
  }

  watches = apply(eff);
  if (!eff.repos.length) log.warn("no repositories configured yet; add one in your config file or on the settings page");
  for (const r of eff.repos) log.info(`watching ${r.id} (start=${r.cfg.start}, label "${r.cfg.label}")${r.enabled ? "" : " [off]"}`);
  log.info(`agent ${ctx.agent.name}, parallel limit: ${eff.maxParallel > 0 ? eff.maxParallel : "none"}`);

  // Agent processes run in their own process groups; never leave them behind.
  process.on("exit", killAll);

  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // second Ctrl+C: don't wait
    stopping = true;
    wake?.();
    log.info("stopping: waiting for running work to finish (Ctrl+C again to quit now)");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    eff = settings.get();
    watches = apply(eff);
    if (eff.paused) {
      log.debug("paused");
    } else {
      for (const w of watches) {
        if (!dryRun && !labelsEnsured.has(w.provider.id)) {
          labelsEnsured.add(w.provider.id);
          await w.provider.ensureLabel(w.cfg.label).catch(() => {});
        }
      }
      await tick(ctx, watches);
      lastPoll = Date.now();
    }
    if (values.once) break;
    await new Promise<void>((r) => {
      const t = setTimeout(r, eff.pollSeconds * 1000);
      wake = () => {
        clearTimeout(t);
        wake = null;
        r();
      };
    });
  }
  await runner.idle();
  log.info("stopped");
  process.exit(0); // the settings page server would otherwise keep the process alive
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

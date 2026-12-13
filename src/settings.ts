import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentConfig } from "./agent.js";
import { buildWatch, type Config, type InstructionSource, type WatchConfig } from "./config.js";
import { createProvider } from "./providers/index.js";

/**
 * Settings changed from the settings page. Stored next to state.json and laid
 * over the TOML config, so the config file is never rewritten.
 */
export interface Overlay {
  paused?: boolean;
  pollSeconds?: number;
  maxParallel?: number;
  agent?: {
    kind?: "copilot" | "claude";
    model?: string;
    maxAiCredits?: number | null;
    maxBudgetUsd?: number | null;
  };
  /** Instructions for every repo, written on the settings page. */
  globalInstructions?: string;
  /** Per-repo overrides keyed by repo id ("github:owner/repo", "ado:..."). */
  repos?: Record<string, RepoOverride>;
  /** Repos added from the settings page, as raw tables (same keys as [[watch]] in TOML). */
  added?: Record<string, any>[];
}

export interface RepoOverride {
  enabled?: boolean;
  start?: "auto" | "label";
  onlyMine?: boolean;
  /** Extra instructions for this repo, written on the settings page. */
  instructions?: string;
  /** Extra allowed commands for this repo, in the agent's rule syntax. */
  allowedTools?: string[];
  /** Switches changed from the settings page; unset ones come from the config file. */
  work?: Partial<Record<WorkSwitch, boolean>>;
}

const MAX_INSTRUCTIONS = 20_000;

/** On/off switches for what the steward works on, settable per repo from the settings page. */
export const WORK_SWITCHES = [
  "fixCi", "rerunFlaky", "fixConflicts", "regenerateLockfiles", "addressComments", "includeBots",
  "replyToComments", "resolveThreads", "includeDrafts", "autoMerge",
] as const;
export type WorkSwitch = (typeof WORK_SWITCHES)[number];

export interface EffectiveRepo {
  id: string;
  cfg: WatchConfig;
  enabled: boolean;
  source: "config" | "settings";
}

export interface Effective {
  paused: boolean;
  pollSeconds: number;
  maxParallel: number;
  agent: AgentConfig;
  repos: EffectiveRepo[];
  globalInstructions: string;
}

export const repoId = (w: WatchConfig): string => createProvider(w).id;

export function effective(base: Config, ov: Overlay): Effective {
  const a = ov.agent ?? {};
  const kind = a.kind ?? base.agent.kind;
  const agent: AgentConfig = {
    ...base.agent,
    kind,
    // Switching agents without an explicit command: use that agent's default executable.
    command: a.kind && a.kind !== base.agent.kind ? [a.kind] : base.agent.command,
    model: a.model ?? base.agent.model,
    maxAiCredits: a.maxAiCredits === null ? undefined : (a.maxAiCredits ?? base.agent.maxAiCredits),
    maxBudgetUsd: a.maxBudgetUsd === null ? undefined : (a.maxBudgetUsd ?? base.agent.maxBudgetUsd),
  };

  const all: { cfg: WatchConfig; source: "config" | "settings" }[] = [
    ...base.watch.map((cfg) => ({ cfg, source: "config" as const })),
    ...(ov.added ?? []).map((raw, i) => ({ cfg: buildWatch(raw, base.defaults, `added[${i}]`), source: "settings" as const })),
  ];
  const global: InstructionSource[] = [...base.globalInstructions];
  if (ov.globalInstructions?.trim()) global.push({ label: "All repos (settings page)", text: ov.globalInstructions });

  const seen = new Set<string>();
  const repos: EffectiveRepo[] = [];
  for (const { cfg, source } of all) {
    const id = repoId(cfg);
    if (seen.has(id)) continue;
    seen.add(id);
    const o = ov.repos?.[id] ?? {};
    const repoInstr = [...cfg.ownerInstructions];
    if (o.instructions?.trim()) repoInstr.push({ label: "This repo (settings page)", text: o.instructions });
    const merged: WatchConfig = {
      ...cfg,
      start: o.start ?? cfg.start,
      authors: o.onlyMine === undefined ? cfg.authors : o.onlyMine ? ["@me"] : [],
      extraAllowedTools: [...cfg.extraAllowedTools, ...(o.allowedTools ?? [])],
      ownerInstructions: [...global, ...repoInstr],
    };
    for (const k of WORK_SWITCHES) if (typeof o.work?.[k] === "boolean") merged[k] = o.work[k]!;
    repos.push({ id, cfg: merged, enabled: o.enabled ?? true, source });
  }

  return {
    paused: !!ov.paused,
    pollSeconds: ov.pollSeconds ?? base.pollSeconds,
    maxParallel: ov.maxParallel ?? base.maxParallel,
    agent,
    repos,
    globalInstructions: ov.globalInstructions ?? "",
  };
}

/** Validation errors are thrown as plain Errors with a user-facing message. */
export class SettingsStore {
  data: Overlay;
  private listeners: (() => void)[] = [];

  constructor(private path: string, private base: Config) {
    this.data = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    effective(base, this.data); // fail fast on a broken file
  }

  get(): Effective {
    return effective(this.base, this.data);
  }

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  private commit(next: Overlay): Effective {
    const eff = effective(this.base, next); // throws if invalid
    this.data = next;
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(next, null, 2));
    renameSync(tmp, this.path);
    this.listeners.forEach((l) => l());
    return eff;
  }

  updateGeneral(p: {
    paused?: unknown;
    pollSeconds?: unknown;
    maxParallel?: unknown;
    globalInstructions?: unknown;
    agent?: Record<string, unknown>;
  }): Effective {
    const next: Overlay = structuredClone(this.data);
    if (p.paused !== undefined) next.paused = !!p.paused;
    if (p.globalInstructions !== undefined) next.globalInstructions = checkInstructions(p.globalInstructions);
    if (p.pollSeconds !== undefined) {
      const n = Number(p.pollSeconds);
      if (!Number.isInteger(n) || n < 10 || n > 3600) throw new Error("Poll interval must be 10 to 3600 seconds.");
      next.pollSeconds = n;
    }
    if (p.maxParallel !== undefined) {
      const n = Number(p.maxParallel);
      if (!Number.isInteger(n) || n < 0 || n > 64) throw new Error("Parallel limit must be 0 (no limit) to 64.");
      next.maxParallel = n;
    }
    if (p.agent) {
      const a = (next.agent ??= {});
      const g = p.agent;
      if (g.kind !== undefined) {
        if (g.kind !== "copilot" && g.kind !== "claude") throw new Error("Agent must be copilot or claude.");
        a.kind = g.kind;
      }
      if (g.model !== undefined) a.model = String(g.model).trim();
      if (g.maxAiCredits !== undefined) {
        if (g.maxAiCredits === null || g.maxAiCredits === "") a.maxAiCredits = null;
        else {
          const n = Number(g.maxAiCredits);
          if (!Number.isFinite(n) || n < 30) throw new Error("Copilot per-run AI credits must be at least 30, or empty for no cap.");
          a.maxAiCredits = n;
        }
      }
      if (g.maxBudgetUsd !== undefined) {
        if (g.maxBudgetUsd === null || g.maxBudgetUsd === "") a.maxBudgetUsd = null;
        else {
          const n = Number(g.maxBudgetUsd);
          if (!Number.isFinite(n) || n <= 0) throw new Error("Claude per-run budget must be above 0, or empty for no cap.");
          a.maxBudgetUsd = n;
        }
      }
    }
    return this.commit(next);
  }

  updateRepo(
    id: string,
    p: { enabled?: unknown; start?: unknown; onlyMine?: unknown; instructions?: unknown; allowedTools?: unknown; work?: unknown },
  ): Effective {
    if (!this.get().repos.some((r) => r.id === id)) throw new Error(`Unknown repo ${id}.`);
    const next: Overlay = structuredClone(this.data);
    const o = ((next.repos ??= {})[id] ??= {});
    if (p.enabled !== undefined) o.enabled = !!p.enabled;
    if (p.start !== undefined) {
      if (p.start !== "auto" && p.start !== "label") throw new Error("Start mode must be auto or label.");
      o.start = p.start;
    }
    if (p.onlyMine !== undefined) o.onlyMine = !!p.onlyMine;
    if (p.instructions !== undefined) o.instructions = checkInstructions(p.instructions);
    if (p.allowedTools !== undefined) o.allowedTools = checkAllowedTools(p.allowedTools);
    if (p.work !== undefined) {
      if (!p.work || typeof p.work !== "object") throw new Error("Switches must be an object.");
      for (const [k, v] of Object.entries(p.work as Record<string, unknown>)) {
        if (!(WORK_SWITCHES as readonly string[]).includes(k)) throw new Error(`Unknown switch ${k}.`);
        if (typeof v !== "boolean") throw new Error(`Switch ${k} must be on or off.`);
        (o.work ??= {})[k as WorkSwitch] = v;
      }
    }
    return this.commit(next);
  }

  addRepo(p: Record<string, unknown>): Effective {
    const provider = p.provider;
    const raw: Record<string, any> = { provider };
    const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string).trim() : "");
    raw.repo = str("repo");
    if (provider === "github") {
      raw.repo = raw.repo.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
      if (!/^[\w.-]+\/[\w.-]+$/.test(raw.repo)) throw new Error("GitHub repo must look like owner/name.");
    } else if (provider === "azure-devops") {
      raw.organization = str("organization");
      raw.project = str("project");
      raw.auth = p.auth === "pat" ? "pat" : "az";
      if (!raw.organization || !raw.project || !raw.repo) throw new Error("Organization, project and repo are required.");
    } else {
      throw new Error("Provider must be github or azure-devops.");
    }
    if (p.start === "auto" || p.start === "label") raw.start = p.start;
    if (p.onlyMine !== undefined) raw.authors = p.onlyMine ? ["@me"] : [];
    const id = repoId(buildWatch(raw, this.base.defaults, "new repo"));
    if (this.get().repos.some((r) => r.id === id)) throw new Error("That repo is already being watched.");
    const next: Overlay = structuredClone(this.data);
    (next.added ??= []).push(raw);
    return this.commit(next);
  }

  removeRepo(id: string): Effective {
    const repo = this.get().repos.find((r) => r.id === id);
    if (!repo) throw new Error(`Unknown repo ${id}.`);
    if (repo.source === "config") throw new Error("This repo is in your config file; turn it off here or remove it from the file.");
    const next: Overlay = structuredClone(this.data);
    next.added = (next.added ?? []).filter((raw, i) => repoId(buildWatch(raw, this.base.defaults, `added[${i}]`)) !== id);
    if (next.repos) delete next.repos[id];
    return this.commit(next);
  }
}

function checkInstructions(v: unknown): string {
  const s = String(v ?? "");
  if (s.length > MAX_INSTRUCTIONS) throw new Error(`Instructions are limited to ${MAX_INSTRUCTIONS} characters.`);
  return s;
}

/** Accepts an array or newline/comma separated text of agent permission rules. */
function checkAllowedTools(v: unknown): string[] {
  const items = (Array.isArray(v) ? v.map(String) : String(v ?? "").split(/[\n,]+/))
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length > 50) throw new Error("Up to 50 allowed commands per repo.");
  for (const t of items) {
    if (t.length > 200) throw new Error("Each allowed command rule must be under 200 characters.");
    if (!/^[A-Za-z][\w-]*(\(.*\))?$/.test(t)) {
      throw new Error(`"${t}" isn't a permission rule. Use the agent's syntax, like shell(npm:*) for Copilot or Bash(npm test:*) for Claude Code.`);
    }
  }
  return items;
}

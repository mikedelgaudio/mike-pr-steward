import { basename, dirname, join } from "node:path";
import { run } from "./exec.js";

/**
 * Lockfiles the steward regenerates instead of hand-merging, and the commands that
 * rewrite each one from its manifest without running the project's install scripts.
 * Alternatives are tried in order (e.g. Yarn Berry, then Yarn classic).
 */
const COMMANDS: Record<string, string[][]> = {
  "package-lock.json": [["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]],
  "npm-shrinkwrap.json": [["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]],
  "pnpm-lock.yaml": [["pnpm", "install", "--lockfile-only", "--ignore-scripts"]],
  "yarn.lock": [["yarn", "install", "--mode=update-lockfile"], ["yarn", "install", "--ignore-scripts", "--no-progress"]],
  "Cargo.lock": [["cargo", "update", "--workspace"]],
  "go.sum": [["go", "mod", "tidy"]],
};

export const isLockfile = (path: string) => basename(path) in COMMANDS;

/**
 * Rewrite one lockfile (repo-relative path) in `repoDir`. Returns null on success,
 * otherwise what went wrong with the last command tried.
 */
export async function regenerate(repoDir: string, path: string, timeoutMs = 600_000): Promise<string | null> {
  const cwd = join(repoDir, dirname(path));
  let err = "no command for this lockfile";
  for (const [bin, ...args] of COMMANDS[basename(path)] ?? []) {
    try {
      const r = await run(bin, args, { cwd, check: false, timeoutMs });
      if (r.code === 0) return null;
      err = `\`${bin} ${args.join(" ")}\` exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-400)}`;
    } catch (e) {
      err = `\`${bin}\` couldn't run: ${(e as Error).message}`;
    }
  }
  return err;
}

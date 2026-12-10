import type { ChildProcess } from "node:child_process";
import spawn from "cross-spawn";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  check?: boolean;
  /** Aborting kills the command and everything it started. */
  signal?: AbortSignal;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True if the command was stopped by the signal. */
  aborted?: boolean;
}

export class CommandError extends Error {
  constructor(public cmd: string[], public result: RunResult) {
    super(`command failed (${result.code}): ${redact(cmd).join(" ")}\n${result.stderr.trim().slice(-2000)}`);
  }
}

function redact(cmd: string[]): string[] {
  return cmd.map((a) => (/authorization:/i.test(a) ? "<redacted>" : a));
}

const isWindows = process.platform === "win32";
const live = new Set<ChildProcess>();

/**
 * Kill a command and every process it started. On macOS/Linux children run in
 * their own process group so the whole group can be signalled; on Windows
 * taskkill /T walks the tree.
 */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (isWindows) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }, 3000).unref();
}

/** Kill every command still running (used when the steward exits). */
export function killAll(): void {
  for (const c of live) killTree(c);
}

/**
 * Run a command without a shell. cross-spawn resolves .cmd/.exe shims on
 * Windows (copilot.cmd, az.cmd, gh.exe) so the same call works everywhere.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { cwd, env, input, timeoutMs = 600_000, check = true, signal } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ code: -1, stdout: "", stderr: "aborted", aborted: true });
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWindows, // own process group, so the whole tree can be killed
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let aborted = false;
    child.stdout?.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      stderr += `\n[timed out after ${timeoutMs}ms]`;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      live.delete(child);
    };
    child.on("error", (err) => {
      done();
      reject(err);
    });
    child.on("close", (code) => {
      done();
      const result: RunResult = { code: code ?? -1, stdout, stderr, aborted };
      if (check && result.code !== 0 && !aborted) reject(new CommandError([cmd, ...args], result));
      else resolve(result);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

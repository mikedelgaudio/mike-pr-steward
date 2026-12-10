import spawn from "cross-spawn";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  check?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CommandError extends Error {
  constructor(public cmd: string[], public result: RunResult) {
    super(`command failed (${result.code}): ${redact(cmd).join(" ")}\n${result.stderr.trim().slice(-2000)}`);
  }
}

function redact(cmd: string[]): string[] {
  return cmd.map((a) => (/authorization:/i.test(a) ? "<redacted>" : a));
}

/**
 * Run a command without a shell. cross-spawn resolves .cmd/.exe shims on
 * Windows (claude.cmd, az.cmd, gh.exe) so the same call works everywhere.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const { cwd, env, input, timeoutMs = 600_000, check = true } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      stderr += `\n[timed out after ${timeoutMs}ms]`;
      child.kill();
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const result = { code: code ?? -1, stdout, stderr };
      if (check && result.code !== 0) reject(new CommandError([cmd, ...args], result));
      else resolve(result);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

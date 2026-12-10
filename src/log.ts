let verbose = false;

export function setVerbose(v: boolean): void {
  verbose = v;
}

function emit(level: string, msg: string, extra: unknown[]): void {
  if (level !== "DEBUG") remember(level, msg);
  const line = `${new Date().toISOString()} ${level} ${msg}`;
  if (level === "ERROR" || level === "WARN") console.error(line, ...extra);
  else console.log(line, ...extra);
}

export const log = {
  debug: (m: string, ...x: unknown[]) => verbose && emit("DEBUG", m, x),
  info: (m: string, ...x: unknown[]) => emit("INFO", m, x),
  warn: (m: string, ...x: unknown[]) => emit("WARN", m, x),
  error: (m: string, ...x: unknown[]) => emit("ERROR", m, x),
};

// ---- recent lines for the settings page --------------------------------------
export interface LogLine {
  t: string;
  level: string;
  msg: string;
}
const recent: LogLine[] = [];
const MAX_RECENT = 300;

export function remember(level: string, msg: string): void {
  recent.push({ t: new Date().toISOString(), level, msg });
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);
}

export function recentLines(): LogLine[] {
  return recent.slice();
}

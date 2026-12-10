let verbose = false;

export function setVerbose(v: boolean): void {
  verbose = v;
}

function emit(level: string, msg: string, extra: unknown[]): void {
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

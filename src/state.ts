import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface PrState {
  /** "<sha>:checks" / "<sha>:conflict" keys already attempted. */
  attempted: string[];
  /** Comment ids already seen; null until the PR is first observed. */
  seen: string[] | null;
  runs: number;
  gaveUp: boolean;
}

interface Data {
  prs: Record<string, PrState>;
  /** Open PRs whose label was removed (or stopped): auto mode must not re-label them. */
  released: string[];
}

export class State {
  private data: Data;

  constructor(private path: string) {
    const loaded = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    this.data = { prs: loaded.prs ?? {}, released: loaded.released ?? [] };
  }

  pr(key: string): PrState {
    return (this.data.prs[key] ??= { attempted: [], seen: null, runs: 0, gaveUp: false });
  }

  isReleased(key: string): boolean {
    return this.data.released.includes(key);
  }

  release(key: string): void {
    if (!this.isReleased(key)) this.data.released.push(key);
  }

  /** Someone labeled it again by hand: it's watched again. */
  unrelease(key: string): void {
    this.data.released = this.data.released.filter((k) => k !== key);
  }

  /**
   * Reconcile after a poll: PRs no longer watched lose their working state;
   * those still open are remembered as released so auto mode leaves them alone.
   */
  reconcile(prefix: string, watched: Set<string>, open: Set<string>): string[] {
    const dropped: string[] = [];
    for (const k of Object.keys(this.data.prs)) {
      if (k.startsWith(prefix + "#") && !watched.has(k)) {
        delete this.data.prs[k];
        dropped.push(k);
        if (open.has(k)) this.release(k);
      }
    }
    this.data.released = this.data.released.filter((k) => !k.startsWith(prefix + "#") || open.has(k));
    return dropped;
  }

  save(): void {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }
}

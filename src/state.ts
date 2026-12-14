import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface PrState {
  /** "<sha>:checks" / "<sha>:conflict" / "<sha>:automerge" keys already attempted. */
  attempted: string[];
  /** Comment ids already seen; null until the PR is first observed. */
  seen: string[] | null;
  runs: number;
  gaveUp: boolean;
  /** Checks were still running at the last read: keep reading every poll. */
  checksPending?: boolean;
  /** Failing checks after the steward's last pushed fixes, and how many fixes in a row left them failing. */
  ciStreak?: { sig: string; count: number };
  /** "@steward ..." instructions left on this PR, oldest first. They apply to every later run. */
  instructions?: { id: string; user: string; text: string }[];
  /** The steward turned auto-merge on and hasn't turned it off (never set for a person's auto-merge). */
  autoMerged?: boolean;
}

/** An open PR that existed before auto mode first ran, and what it looked like then. */
interface BaselineEntry {
  sha: string;
  draft: boolean;
}

interface Data {
  prs: Record<string, PrState>;
  /** Open PRs whose label was removed (or stopped): auto mode must not re-label them. */
  released: string[];
  /** Per provider: PRs already open when auto mode first ran. They start on their next push. */
  baseline: Record<string, Record<string, BaselineEntry>>;
  /** Per provider: ISO time of the last scan for start commands. */
  startScan: Record<string, string>;
  /** Start-command comments already acted on ("<pr key>|<comment id>"). */
  handledStarts: string[];
}

export class State {
  private data: Data;

  constructor(private path: string) {
    const l = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    this.data = {
      prs: l.prs ?? {},
      released: l.released ?? [],
      baseline: l.baseline ?? {},
      startScan: l.startScan ?? {},
      handledStarts: l.handledStarts ?? [],
    };
  }

  pr(key: string): PrState {
    return (this.data.prs[key] ??= { attempted: [], seen: null, runs: 0, gaveUp: false });
  }

  /** This PR's state if it has any, without creating it. */
  peek(key: string): PrState | undefined {
    return this.data.prs[key];
  }

  isReleased(key: string): boolean {
    return this.data.released.includes(key);
  }

  release(key: string): void {
    if (!this.isReleased(key)) this.data.released.push(key);
  }

  /** Someone labeled it again by hand or asked it to start: it's watched again. */
  unrelease(key: string): void {
    this.data.released = this.data.released.filter((k) => k !== key);
  }

  // ---- auto-mode baseline -------------------------------------------------

  hasBaseline(providerId: string): boolean {
    return providerId in this.data.baseline;
  }

  setBaseline(providerId: string, entries: Record<string, BaselineEntry>): void {
    this.data.baseline[providerId] = entries;
  }

  /**
   * True if this PR predates auto mode and hasn't changed since: no new push,
   * and not newly marked ready for review.
   */
  isPreexisting(providerId: string, key: string, sha: string, draft: boolean): boolean {
    const e = this.data.baseline[providerId]?.[key];
    if (!e) return false;
    if (e.sha !== sha || (e.draft && !draft)) {
      delete this.data.baseline[providerId][key];
      return false;
    }
    return true;
  }

  forgetBaseline(providerId: string, key: string): void {
    delete this.data.baseline[providerId]?.[key];
  }

  // ---- start commands -----------------------------------------------------

  lastStartScan(providerId: string): string | undefined {
    return this.data.startScan[providerId];
  }

  setStartScan(providerId: string, iso: string): void {
    this.data.startScan[providerId] = iso;
  }

  startHandled(id: string): boolean {
    return this.data.handledStarts.includes(id);
  }

  markStartHandled(id: string): void {
    this.data.handledStarts.push(id);
    if (this.data.handledStarts.length > 500) this.data.handledStarts.splice(0, this.data.handledStarts.length - 500);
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
    const base = this.data.baseline[prefix];
    if (base) for (const k of Object.keys(base)) if (!open.has(k)) delete base[k];
    return dropped;
  }

  /** Per-PR status for the settings page. */
  summary(): { key: string; runs: number; paused: boolean }[] {
    return Object.entries(this.data.prs).map(([key, s]) => ({ key, runs: s.runs, paused: s.gaveUp }));
  }

  save(): void {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }
}

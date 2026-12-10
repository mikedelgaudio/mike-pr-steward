/** Runs PR jobs concurrently with an optional limit, never the same PR twice at once. */

export interface JobInfo {
  key: string;
  title: string;
  url: string;
  queuedAt: number;
  startedAt?: number;
  /** Cancel was requested and the job is cleaning up. */
  cancelling?: boolean;
}

type JobFn = (signal: AbortSignal) => Promise<void>;

interface Entry {
  info: JobInfo;
  fn: JobFn;
  controller: AbortController;
}

export class Runner {
  private running = new Map<string, Entry>();
  private queue: Entry[] = [];
  private idleWaiters: (() => void)[] = [];
  private locks = new Map<string, Promise<void>>();

  /** 0 = no limit. */
  constructor(public maxParallel = 0) {}

  isBusy(key: string): boolean {
    return this.running.has(key) || this.queue.some((q) => q.info.key === key);
  }

  jobs(): JobInfo[] {
    return [...this.running.values(), ...this.queue].map((e) => ({ ...e.info }));
  }

  /** Queue a job unless that PR is already running or queued. Returns false if skipped. */
  submit(info: Omit<JobInfo, "queuedAt">, fn: JobFn): boolean {
    if (this.isBusy(info.key)) return false;
    this.queue.push({ info: { ...info, queuedAt: Date.now() }, fn, controller: new AbortController() });
    this.pump();
    return true;
  }

  /**
   * Cancel a PR's job. A queued job is dropped; a running one is signalled and
   * cleans up after itself. Resolves when the job is gone.
   */
  async cancel(key: string): Promise<"dropped" | "cancelled" | "none"> {
    const qi = this.queue.findIndex((q) => q.info.key === key);
    if (qi >= 0) {
      this.queue.splice(qi, 1);
      this.maybeIdle();
      return "dropped";
    }
    const e = this.running.get(key);
    if (!e) return "none";
    e.info.cancelling = true;
    const gone = new Promise<void>((r) => this.waitFor(key, r));
    e.controller.abort();
    await gone;
    return "cancelled";
  }

  private finishWaiters = new Map<string, (() => void)[]>();
  private waitFor(key: string, r: () => void) {
    const list = this.finishWaiters.get(key) ?? [];
    list.push(r);
    this.finishWaiters.set(key, list);
  }

  private pump(): void {
    while (this.queue.length && (this.maxParallel <= 0 || this.running.size < this.maxParallel)) {
      const e = this.queue.shift()!;
      e.info.startedAt = Date.now();
      this.running.set(e.info.key, e);
      e.fn(e.controller.signal)
        .catch(() => {})
        .finally(() => {
          this.running.delete(e.info.key);
          this.finishWaiters.get(e.info.key)?.splice(0).forEach((r) => r());
          this.finishWaiters.delete(e.info.key);
          this.pump();
          this.maybeIdle();
        });
    }
  }

  private maybeIdle() {
    if (!this.running.size && !this.queue.length) this.idleWaiters.splice(0).forEach((r) => r());
  }

  /** Resolves when nothing is running or queued. */
  idle(): Promise<void> {
    if (!this.running.size && !this.queue.length) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** Serialize work on a shared resource (e.g. fetching one repo). */
  async withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => next);
    this.locks.set(name, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(name) === chained) this.locks.delete(name);
    }
  }
}

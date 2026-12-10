/** Runs PR jobs concurrently with an optional limit, never the same PR twice at once. */

export interface JobInfo {
  key: string;
  title: string;
  url: string;
  queuedAt: number;
  startedAt?: number;
}

export class Runner {
  private running = new Map<string, JobInfo>();
  private queue: { info: JobInfo; fn: () => Promise<void> }[] = [];
  private idleWaiters: (() => void)[] = [];
  private locks = new Map<string, Promise<void>>();

  /** 0 = no limit. */
  constructor(public maxParallel = 0) {}

  isBusy(key: string): boolean {
    return this.running.has(key) || this.queue.some((q) => q.info.key === key);
  }

  jobs(): JobInfo[] {
    return [...this.running.values(), ...this.queue.map((q) => q.info)];
  }

  /** Queue a job unless that PR is already running or queued. Returns false if skipped. */
  submit(info: Omit<JobInfo, "queuedAt">, fn: () => Promise<void>): boolean {
    if (this.isBusy(info.key)) return false;
    this.queue.push({ info: { ...info, queuedAt: Date.now() }, fn });
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.queue.length && (this.maxParallel <= 0 || this.running.size < this.maxParallel)) {
      const { info, fn } = this.queue.shift()!;
      info.startedAt = Date.now();
      this.running.set(info.key, info);
      fn()
        .catch(() => {})
        .finally(() => {
          this.running.delete(info.key);
          this.pump();
          if (!this.running.size && !this.queue.length) this.idleWaiters.splice(0).forEach((r) => r());
        });
    }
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

export class LocalConcurrencyPool {
  private active = 0;
  private peak = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be a positive integer, got ${maxConcurrency}`);
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get peakConcurrency(): number {
    return this.peak;
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new Error("Pool task aborted before start");
    }

    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(wake);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(new Error("Pool task aborted while queued"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.queue.push(wake);
      });
    }

    this.active += 1;
    if (this.active > this.peak) {
      this.peak = this.active;
    }

    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) {
        next();
      }
    }
  }
}

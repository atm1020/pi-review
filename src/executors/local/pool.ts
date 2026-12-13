import {
  DEFAULT_PILOT_CEILINGS,
  type LaunchCounts,
  type TokenUsage,
  type WorkerRole,
} from "../../contracts/index.js";
import { addTokenUsage, emptyTokenUsage } from "../../engine/index.js";

export type PoolCeilingErrorCode =
  | "DISCOVERY_CEILING_EXCEEDED"
  | "VALIDATION_CEILING_EXCEEDED"
  | "TOKEN_BUDGET_EXCEEDED"
  | "COST_BUDGET_EXCEEDED"
  | "ABORTED";

export class PoolCeilingError extends Error {
  constructor(
    public readonly code: PoolCeilingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PoolCeilingError";
  }
}

export interface LocalConcurrencyPoolOptions {
  maxConcurrency?: number;
  maxDiscoveryTasks?: number;
  maxValidationLaunches?: number;
  maxTotalTokens?: number;
  maxCostTotal?: number;
}

export interface PoolRunOptions {
  role?: WorkerRole;
  signal?: AbortSignal;
}

type QueueBucket = "tie_breaker" | "validation_pair" | "validation" | "investigator";

interface QueuedWaiter {
  bucket: QueueBucket;
  slotsNeeded: number;
  wake: () => void;
  cancel: (err: Error) => void;
}

const BUCKET_PRIORITY: readonly QueueBucket[] = [
  "tie_breaker",
  "validation_pair",
  "validation",
  "investigator",
];

function isValidationRole(role: WorkerRole): boolean {
  return (
    role === "evidence_validator" ||
    role === "adversarial_validator" ||
    role === "tie_breaker"
  );
}

function roleToBucket(role: WorkerRole): QueueBucket {
  if (role === "tie_breaker") return "tie_breaker";
  if (role === "investigator") return "investigator";
  return "validation";
}

export class LocalConcurrencyPool {
  public readonly maxConcurrency: number;
  public readonly maxDiscoveryTasks: number;
  public readonly maxValidationLaunches: number;
  public readonly maxTotalTokens?: number;
  public readonly maxCostTotal?: number;

  private active = 0;
  private peak = 0;
  private discoveryLaunches = 0;
  private validationLaunches = 0;

  private readonly activeByRoleMap: Record<WorkerRole, number> = {
    investigator: 0,
    evidence_validator: 0,
    adversarial_validator: 0,
    tie_breaker: 0,
  };

  private readonly queues: Record<QueueBucket, QueuedWaiter[]> = {
    tie_breaker: [],
    validation_pair: [],
    validation: [],
    investigator: [],
  };

  private readonly attemptUsage = new Map<string, TokenUsage>();

  constructor(maxConcurrencyOrOptions: number | LocalConcurrencyPoolOptions = DEFAULT_PILOT_CEILINGS.maxConcurrency) {
    const opts: LocalConcurrencyPoolOptions =
      typeof maxConcurrencyOrOptions === "number"
        ? { maxConcurrency: maxConcurrencyOrOptions }
        : maxConcurrencyOrOptions;

    const maxConcurrency = opts.maxConcurrency ?? DEFAULT_PILOT_CEILINGS.maxConcurrency;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be a positive integer, got ${maxConcurrency}`);
    }
    this.maxConcurrency = maxConcurrency;

    const maxDiscoveryTasks = opts.maxDiscoveryTasks ?? DEFAULT_PILOT_CEILINGS.maxDiscoveryTasks;
    if (!Number.isInteger(maxDiscoveryTasks) || maxDiscoveryTasks < 1) {
      throw new Error(`maxDiscoveryTasks must be a positive integer, got ${maxDiscoveryTasks}`);
    }
    this.maxDiscoveryTasks = maxDiscoveryTasks;

    const maxValidationLaunches =
      opts.maxValidationLaunches ?? DEFAULT_PILOT_CEILINGS.maxValidationLaunches;
    if (!Number.isInteger(maxValidationLaunches) || maxValidationLaunches < 1) {
      throw new Error(
        `maxValidationLaunches must be a positive integer, got ${maxValidationLaunches}`,
      );
    }
    this.maxValidationLaunches = maxValidationLaunches;

    if (opts.maxTotalTokens !== undefined) {
      if (!Number.isInteger(opts.maxTotalTokens) || opts.maxTotalTokens < 1) {
        throw new Error(`maxTotalTokens must be a positive integer, got ${opts.maxTotalTokens}`);
      }
      this.maxTotalTokens = opts.maxTotalTokens;
    }

    if (opts.maxCostTotal !== undefined) {
      if (typeof opts.maxCostTotal !== "number" || opts.maxCostTotal <= 0) {
        throw new Error(`maxCostTotal must be a positive number, got ${opts.maxCostTotal}`);
      }
      this.maxCostTotal = opts.maxCostTotal;
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get peakConcurrency(): number {
    return this.peak;
  }

  get activeByRole(): Readonly<Record<WorkerRole, number>> {
    return { ...this.activeByRoleMap };
  }

  get queuedByRole(): Readonly<Record<QueueBucket, number>> {
    return {
      tie_breaker: this.queues.tie_breaker.length,
      validation_pair: this.queues.validation_pair.length,
      validation: this.queues.validation.length,
      investigator: this.queues.investigator.length,
    };
  }

  get launchCounts(): LaunchCounts {
    return {
      discovery: this.discoveryLaunches,
      validation: this.validationLaunches,
      total: this.discoveryLaunches + this.validationLaunches,
    };
  }

  get totalUsage(): TokenUsage {
    let total = emptyTokenUsage();
    for (const usage of this.attemptUsage.values()) {
      total = addTokenUsage(total, usage);
    }
    return total;
  }

  /**
   * Record or update usage for a specific task attempt (e.g. `${taskId}#${attempt}`).
   * Streaming updates for the same attempt replace the prior value; retries use a new
   * attempt key so retry token/cost usage always accumulates toward the budget ceiling.
   */
  setAttemptUsage(attemptKey: string, usage: TokenUsage): void {
    this.attemptUsage.set(attemptKey, usage);
  }

  checkBudget(): { ok: true } | { ok: false; code: PoolCeilingErrorCode; reason: string } {
    const usage = this.totalUsage;
    if (this.maxTotalTokens !== undefined && usage.totalTokens >= this.maxTotalTokens) {
      return {
        ok: false,
        code: "TOKEN_BUDGET_EXCEEDED",
        reason: `Token budget exhausted (${usage.totalTokens} / ${this.maxTotalTokens} tokens).`,
      };
    }
    if (this.maxCostTotal !== undefined && usage.costTotal >= this.maxCostTotal) {
      return {
        ok: false,
        code: "COST_BUDGET_EXCEEDED",
        reason: `Cost budget exhausted ($${usage.costTotal.toFixed(6)} / $${this.maxCostTotal.toFixed(6)}).`,
      };
    }
    return { ok: true };
  }

  private assertCanLaunch(kind: "discovery" | "validation", count: number): void {
    const budget = this.checkBudget();
    if (!budget.ok) {
      throw new PoolCeilingError(budget.code, budget.reason);
    }
    if (kind === "discovery") {
      if (this.discoveryLaunches + count > this.maxDiscoveryTasks) {
        throw new PoolCeilingError(
          "DISCOVERY_CEILING_EXCEEDED",
          `Discovery launch ceiling reached (${this.discoveryLaunches}/${this.maxDiscoveryTasks}, requested +${count}).`,
        );
      }
    } else {
      if (this.validationLaunches + count > this.maxValidationLaunches) {
        throw new PoolCeilingError(
          "VALIDATION_CEILING_EXCEEDED",
          `Validation launch ceiling reached (${this.validationLaunches}/${this.maxValidationLaunches}, requested +${count}).`,
        );
      }
    }
  }

  private reserveLaunches(kind: "discovery" | "validation", count: number): void {
    this.assertCanLaunch(kind, count);
    if (kind === "discovery") {
      this.discoveryLaunches += count;
    } else {
      this.validationLaunches += count;
    }
  }

  private refundLaunches(kind: "discovery" | "validation", count: number): void {
    if (kind === "discovery") {
      this.discoveryLaunches = Math.max(0, this.discoveryLaunches - count);
    } else {
      this.validationLaunches = Math.max(0, this.validationLaunches - count);
    }
  }

  private canAcquireImmediately(bucket: QueueBucket, slotsNeeded: number): boolean {
    const available = this.maxConcurrency - this.active;
    if (available < slotsNeeded) {
      return false;
    }
    // Respect priority order: do not let a lower-priority task jump ahead of a
    // higher-priority waiter (especially a validation_pair waiting for 2 slots).
    for (const higher of BUCKET_PRIORITY) {
      if (higher === bucket) {
        return this.queues[bucket].length === 0;
      }
      if (this.queues[higher].length > 0) {
        return false;
      }
    }
    return true;
  }

  private acquireSlots(
    bucket: QueueBucket,
    slotsNeeded: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        new PoolCeilingError("ABORTED", "Pool task aborted before start"),
      );
    }

    if (this.canAcquireImmediately(bucket, slotsNeeded)) {
      this.active += slotsNeeded;
      if (this.active > this.peak) {
        this.peak = this.active;
      }
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        bucket,
        slotsNeeded,
        wake: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        cancel: (err: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        const list = this.queues[bucket];
        const idx = list.indexOf(waiter);
        if (idx !== -1) {
          list.splice(idx, 1);
        }
        // Removing a head-of-line waiter might unblock lower-priority waiters
        this.drainQueues();
        reject(new PoolCeilingError("ABORTED", "Pool task aborted while queued"));
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.queues[bucket].push(waiter);
    });
  }

  private releaseSlots(count: number): void {
    this.active = Math.max(0, this.active - count);
    this.drainQueues();
  }

  private drainQueues(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const available = this.maxConcurrency - this.active;
      if (available <= 0) {
        return;
      }

      for (const bucket of BUCKET_PRIORITY) {
        const queue = this.queues[bucket];
        if (queue.length === 0) continue;

        const head = queue[0]!;
        if (available >= head.slotsNeeded) {
          queue.shift();
          this.active += head.slotsNeeded;
          if (this.active > this.peak) {
            this.peak = this.active;
          }
          head.wake();
          progressed = true;
          break;
        }

        // A validation_pair needs 2 slots; block lower-priority buckets so
        // investigators cannot starve waiting validation pairs.
        if (bucket === "validation_pair") {
          return;
        }
      }
    }
  }

  async run<T>(
    fn: () => Promise<T>,
    signalOrOptions?: AbortSignal | PoolRunOptions,
  ): Promise<T> {
    const opts: PoolRunOptions =
      signalOrOptions && "aborted" in signalOrOptions
        ? { signal: signalOrOptions }
        : (signalOrOptions ?? {});
    const role: WorkerRole = opts.role ?? "investigator";
    return this.runForRole(role, fn, opts.signal);
  }

  async runForRole<T>(
    role: WorkerRole,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new PoolCeilingError("ABORTED", "Pool task aborted before start");
    }

    const launchKind = isValidationRole(role) ? "validation" : "discovery";
    const bucket = roleToBucket(role);

    this.reserveLaunches(launchKind, 1);

    try {
      await this.acquireSlots(bucket, 1, signal);
    } catch (err) {
      this.refundLaunches(launchKind, 1);
      throw err;
    }

    // Re-check token/cost budget right before starting in case peer tasks exhausted it while queued
    const budgetAfterWait = this.checkBudget();
    if (!budgetAfterWait.ok) {
      this.refundLaunches(launchKind, 1);
      this.releaseSlots(1);
      throw new PoolCeilingError(budgetAfterWait.code, budgetAfterWait.reason);
    }

    this.activeByRoleMap[role] += 1;
    try {
      return await fn();
    } finally {
      this.activeByRoleMap[role] = Math.max(0, this.activeByRoleMap[role] - 1);
      this.releaseSlots(1);
    }
  }

  /**
   * Atomically reserves capacity AND launch budget for BOTH validators in a pair
   * before starting either validator, preventing half-validated pairs from starving
   * or consuming budget when only 1 launch remains.
   */
  async runValidationPair<A, B>(
    fnA: () => Promise<A>,
    fnB: () => Promise<B>,
    options?: { signal?: AbortSignal },
  ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new PoolCeilingError("ABORTED", "Validation pair aborted before start");
    }

    // Reserve both validation launches atomically; refuses half-pairs if only 1 launch remains.
    this.reserveLaunches("validation", 2);

    const slotsNeeded = Math.min(2, this.maxConcurrency);
    try {
      await this.acquireSlots("validation_pair", slotsNeeded, signal);
    } catch (err) {
      this.refundLaunches("validation", 2);
      throw err;
    }

    const budgetAfterWait = this.checkBudget();
    if (!budgetAfterWait.ok) {
      this.refundLaunches("validation", 2);
      this.releaseSlots(slotsNeeded);
      throw new PoolCeilingError(budgetAfterWait.code, budgetAfterWait.reason);
    }

    if (slotsNeeded === 2) {
      this.activeByRoleMap.evidence_validator += 1;
      this.activeByRoleMap.adversarial_validator += 1;

      const runA = Promise.resolve()
        .then(() => fnA())
        .finally(() => {
          this.activeByRoleMap.evidence_validator = Math.max(
            0,
            this.activeByRoleMap.evidence_validator - 1,
          );
          this.releaseSlots(1);
        });

      const runB = Promise.resolve()
        .then(() => fnB())
        .finally(() => {
          this.activeByRoleMap.adversarial_validator = Math.max(
            0,
            this.activeByRoleMap.adversarial_validator - 1,
          );
          this.releaseSlots(1);
        });

      return Promise.allSettled([runA, runB]);
    }

    // Fallback when maxConcurrency === 1: run sequentially under the single reserved slot
    // so both validators complete without deadlocking.
    try {
      this.activeByRoleMap.evidence_validator += 1;
      let resA: PromiseSettledResult<A>;
      try {
        resA = { status: "fulfilled", value: await fnA() };
      } catch (reason) {
        resA = { status: "rejected", reason };
      } finally {
        this.activeByRoleMap.evidence_validator = Math.max(
          0,
          this.activeByRoleMap.evidence_validator - 1,
        );
      }

      this.activeByRoleMap.adversarial_validator += 1;
      let resB: PromiseSettledResult<B>;
      try {
        resB = { status: "fulfilled", value: await fnB() };
      } catch (reason) {
        resB = { status: "rejected", reason };
      } finally {
        this.activeByRoleMap.adversarial_validator = Math.max(
          0,
          this.activeByRoleMap.adversarial_validator - 1,
        );
      }

      return [resA, resB];
    } finally {
      this.releaseSlots(1);
    }
  }
}

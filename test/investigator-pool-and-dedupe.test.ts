import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcceptedTaskResultSchema,
  SCHEMA_VERSION,
  type DiffAnchor,
  type InvestigatorSubmission,
  type ValidatorSubmission,
  type WorkerProcessResult,
  type WorkerTaskInput,
} from "../src/contracts/index.js";
import { freezeGitSnapshot } from "../src/context/git-snapshot.js";
import {
  deduplicateFindings,
  emptyTokenUsage,
} from "../src/engine/index.js";
import { TrustedResultAcceptor } from "../src/executors/local/acceptance.js";
import {
  LocalConcurrencyPool,
  PoolCeilingError,
} from "../src/executors/local/pool.js";
import { runLocalReview } from "../src/executors/local/runner.js";
import type {
  WorkerProcessAdapter,
  WorkerRunOptions,
} from "../src/executors/local/types.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function createThreeModuleRepo(): Promise<string> {
  const dir = await createTempDir("pi-review-m4-six-tasks-");
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);

  await mkdir(path.join(dir, "src", "alpha"), { recursive: true });
  await mkdir(path.join(dir, "src", "beta"), { recursive: true });
  await mkdir(path.join(dir, "src", "gamma"), { recursive: true });

  for (const mod of ["alpha", "beta", "gamma"]) {
    await writeFile(
      path.join(dir, "src", mod, "service.ts"),
      [
        `export interface ${mod}Item { id: string; value: string; }`,
        `export function get${mod}(id: string): ${mod}Item {`,
        `  return { id, value: '${mod}' };`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "initial"]);

  for (const mod of ["alpha", "beta", "gamma"]) {
    await writeFile(
      path.join(dir, "src", mod, "service.ts"),
      [
        `export interface ${mod}Item { id: string; value: string; }`,
        `export function get${mod}(id: string): ${mod}Item | null {`,
        `  if (!id) return null;`,
        `  return { id, value: '${mod}' };`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  return dir;
}

async function createSingleModuleRepo(): Promise<string> {
  const dir = await createTempDir("pi-review-m4-single-");
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);

  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(
    path.join(dir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer {",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(dir, "src", "invoice.ts"),
    [
      "import { findCustomer } from './customer.js';",
      "export function buildInvoiceAddress(customerId: string): string {",
      "  const customer = findCustomer(customerId);",
      "  return customer.address.toUpperCase();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "initial"]);

  await writeFile(
    path.join(dir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer | null {",
      "  if (!id) return null;",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  return dir;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function firstAddAnchorFromTask(task: WorkerTaskInput): DiffAnchor {
  const anchors = (task.contextPacket.anchors as DiffAnchor[] | undefined) ?? [];
  return anchors.find((a) => a.kind === "add") ?? anchors[0]!;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Milestone 4 Exit Check: 6 tasks with pool of 4, isolation of failed & malformed tasks", () => {
  it("keeps peak concurrency at 4 across 6 tasks, progresses queued tasks, and isolates 1 failed task from 5 successful results", async () => {
    const repoDir = await createThreeModuleRepo();

    let inFlight = 0;
    let peakInFlight = 0;
    const startedOrder: string[] = [];
    let failedTaskId: string | null = null;

    const adapter: WorkerProcessAdapter = {
      async runTask(
        task: WorkerTaskInput,
        options?: WorkerRunOptions,
      ): Promise<WorkerProcessResult> {
        const startedAt = Date.now();
        await mkdir(task.attemptDir, { recursive: true });
        await writeFile(
          path.join(task.attemptDir, "task.json"),
          JSON.stringify(task, null, 2),
          "utf8",
        );

        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        startedOrder.push(task.taskId);

        try {
          await sleep(60, options?.signal);

          // Fail task #2 to verify 1 failed task cannot discard 5 successful peer results
          if (task.role === "investigator" && task.taskId.startsWith("inv-02-")) {
            failedTaskId = task.taskId;
            const stderrPath = path.join(task.attemptDir, "stderr.log");
            await writeFile(stderrPath, "Simulated worker crash (exit 1)\n", "utf8");
            return {
              taskId: task.taskId,
              attempt: task.attempt,
              role: task.role,
              status: "failed",
              usage: emptyTokenUsage(),
              exitCode: 1,
              signal: null,
              startedAt,
              finishedAt: Date.now(),
              durationMs: Date.now() - startedAt,
              eventsPath: path.join(task.attemptDir, "events.jsonl"),
              stderrPath,
              error: "Worker exited with code 1",
            };
          }

          const usage = {
            input: 80,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 100,
            costTotal: 0.001,
          };

          if (task.role === "investigator") {
            const anchor = firstAddAnchorFromTask(task);
            const scopePath = (task.contextPacket.scopes as string[])[0]!;
            const modName = scopePath.split("/")[1]!;
            const submission: InvestigatorSubmission = {
              schemaVersion: SCHEMA_VERSION,
              kind: "investigation",
              taskId: task.taskId,
              reviewedScopes: [scopePath],
              status: "complete",
              findings: [
                {
                  fingerprint: `${modName}-null-return-${task.taskId}`,
                  title: `${modName} newly returns null`,
                  severity: "high",
                  anchorId: anchor.id,
                  location: {
                    oldPath: scopePath,
                    newPath: scopePath,
                    side: "RIGHT",
                    startLine: anchor.newLine ?? 2,
                    endLine: (anchor.newLine ?? 2) + 1,
                  },
                  symbol: `get${modName}`,
                  trigger: `empty id passed to get${modName}`,
                  effect: `null dereference in caller of get${modName}`,
                  body: `get${modName} now returns null when id is empty.`,
                  evidence: [
                    { revision: "target", path: scopePath, line: 3 },
                  ],
                },
              ],
            };
            await writeFile(
              task.submissionPath,
              JSON.stringify(submission, null, 2),
              "utf8",
            );
            return {
              taskId: task.taskId,
              attempt: task.attempt,
              role: task.role,
              status: "succeeded",
              submission,
              usage,
              exitCode: 0,
              signal: null,
              startedAt,
              finishedAt: Date.now(),
              durationMs: Date.now() - startedAt,
              eventsPath: path.join(task.attemptDir, "events.jsonl"),
              stderrPath: path.join(task.attemptDir, "stderr.log"),
            };
          }

          const submission: ValidatorSubmission = {
            schemaVersion: SCHEMA_VERSION,
            kind: "validation",
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: task.role,
            status: "confirmed",
            introducedByChange: true,
            evidence: [
              {
                revision: "target",
                path: task.candidate!.location.newPath,
                line: 3,
              },
            ],
            counterevidence: [],
            rationale: "Verified against frozen snapshot.",
          };
          return {
            taskId: task.taskId,
            attempt: task.attempt,
            role: task.role,
            status: "succeeded",
            submission,
            usage,
            exitCode: 0,
            signal: null,
            startedAt,
            finishedAt: Date.now(),
            durationMs: Date.now() - startedAt,
            eventsPath: path.join(task.attemptDir, "events.jsonl"),
            stderrPath: path.join(task.attemptDir, "stderr.log"),
          };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      planningLimits: { maxFilesPerBundle: 1 },
      ceilings: { maxConcurrency: 4 },
    });

    // 6 investigation tasks planned across 3 bundles
    expect(outcome.plan.tasks).toHaveLength(6);

    // Peak concurrency stayed strictly at 4
    expect(peakInFlight).toBe(4);
    expect(outcome.manifest.peakConcurrency).toBe(4);

    // All 6 investigators ran (queued tasks 5 and 6 progressed)
    const invResults = outcome.workerResults.filter((r) => r.role === "investigator");
    expect(invResults).toHaveLength(6);
    expect(invResults.filter((r) => r.status === "succeeded")).toHaveLength(5);
    expect(invResults.filter((r) => r.status === "failed")).toHaveLength(1);

    // Failed attempt preserved in tasks/<failedTaskId>/attempt-1/, no accepted file written
    expect(failedTaskId).not.toBeNull();
    expect(
      await fileExists(
        path.join(outcome.runDir, "tasks", failedTaskId!, "attempt-1", "stderr.log"),
      ),
    ).toBe(true);
    expect(
      await fileExists(
        path.join(outcome.runDir, "accepted", `${failedTaskId!}.json`),
      ),
    ).toBe(false);

    // All 5 successful peer tasks were atomically accepted
    const succeededInvIds = invResults
      .filter((r) => r.status === "succeeded")
      .map((r) => r.taskId);
    for (const id of succeededInvIds) {
      const acceptedPath = path.join(outcome.runDir, "accepted", `${id}.json`);
      expect(await fileExists(acceptedPath)).toBe(true);
      const parsed = AcceptedTaskResultSchema.parse(
        JSON.parse(await readFile(acceptedPath, "utf8")),
      );
      expect(parsed.taskId).toBe(id);
    }

    // 5 successful tasks collapsed into 3 module candidates (alpha, beta, gamma) and all 3 were accepted!
    expect(outcome.report.candidates).toHaveLength(3);
    expect(outcome.report.comments).toHaveLength(3);
    expect(outcome.report.status).toBe("incomplete");
    expect(outcome.manifest.errors.some((e) => e.includes(failedTaskId!))).toBe(true);
  });

  it("isolates malformed investigator results (invalid anchor / bad line) without discarding successful peers", async () => {
    const repoDir = await createThreeModuleRepo();

    const adapter: WorkerProcessAdapter = {
      async runTask(task: WorkerTaskInput): Promise<WorkerProcessResult> {
        const startedAt = Date.now();
        await mkdir(task.attemptDir, { recursive: true });
        const usage = emptyTokenUsage();

        if (task.role === "investigator") {
          const anchor = firstAddAnchorFromTask(task);
          const scopePath = (task.contextPacket.scopes as string[])[0]!;
          const modName = scopePath.split("/")[1]!;

          // Task 3 returns a fabricated anchorId not in snapshot.anchorById
          const anchorId =
            task.taskId === "inv-03-correctness" ? "A_FABRICATED_999" : anchor.id;

          const submission: InvestigatorSubmission = {
            schemaVersion: SCHEMA_VERSION,
            kind: "investigation",
            taskId: task.taskId,
            reviewedScopes: [scopePath],
            status: "complete",
            findings: [
              {
                fingerprint: `${modName}-bug`,
                title: `${modName} null bug`,
                severity: "high",
                anchorId,
                location: {
                  oldPath: scopePath,
                  newPath: scopePath,
                  side: "RIGHT",
                  startLine: anchor.newLine ?? 2,
                  endLine: anchor.newLine ?? 2,
                },
                symbol: `get${modName}`,
                trigger: `empty id for ${modName}`,
                effect: `null dereference in ${modName}`,
                body: `get${modName} returns null on empty id.`,
                evidence: [{ revision: "target", path: scopePath, line: 3 }],
              },
            ],
          };

          return {
            taskId: task.taskId,
            attempt: task.attempt,
            role: task.role,
            status: "succeeded",
            submission,
            usage,
            exitCode: 0,
            signal: null,
            startedAt,
            finishedAt: Date.now(),
            durationMs: 1,
            eventsPath: path.join(task.attemptDir, "events.jsonl"),
            stderrPath: path.join(task.attemptDir, "stderr.log"),
          };
        }

        const submission: ValidatorSubmission = {
          schemaVersion: SCHEMA_VERSION,
          kind: "validation",
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: task.role,
          status: "confirmed",
          introducedByChange: true,
          evidence: [
            { revision: "target", path: task.candidate!.location.newPath, line: 3 },
          ],
          counterevidence: [],
          rationale: "Confirmed.",
        };
        return {
          taskId: task.taskId,
          attempt: task.attempt,
          role: task.role,
          status: "succeeded",
          submission,
          usage,
          exitCode: 0,
          signal: null,
          startedAt,
          finishedAt: Date.now(),
          durationMs: 1,
          eventsPath: path.join(task.attemptDir, "events.jsonl"),
          stderrPath: path.join(task.attemptDir, "stderr.log"),
        };
      },
    };

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      planningLimits: { maxFilesPerBundle: 1 },
      ceilings: { maxConcurrency: 4 },
    });

    const invResults = outcome.workerResults.filter((r) => r.role === "investigator");
    const invalidTask = invResults.find((r) => r.taskId === "inv-03-correctness");
    expect(invalidTask?.status).toBe("invalid_submission");
    expect(invalidTask?.error).toContain("A_FABRICATED_999");

    // Diagnostic error file preserved in attempt dir, no accepted file written
    expect(
      await fileExists(
        path.join(
          outcome.runDir,
          "tasks",
          "inv-03-correctness",
          "attempt-1",
          "verification-error.json",
        ),
      ),
    ).toBe(true);
    expect(
      await fileExists(
        path.join(outcome.runDir, "accepted", "inv-03-correctness.json"),
      ),
    ).toBe(false);

    // 5 healthy peer tasks succeeded and produced all 3 module candidates
    expect(invResults.filter((r) => r.status === "succeeded")).toHaveLength(5);
    expect(outcome.report.candidates).toHaveLength(3);
    expect(outcome.report.comments).toHaveLength(3);
  });
});

describe("Milestone 4: Role-aware concurrency pool, validator pair reservation & pilot ceilings", () => {
  it("reserves capacity for BOTH validators atomically without starvation in a pool of 2", async () => {
    const pool = new LocalConcurrencyPool({ maxConcurrency: 2 });
    const events: string[] = [];

    let releaseInv1!: () => void;
    const inv1Held = new Promise<void>((resolve) => {
      releaseInv1 = resolve;
    });

    // Occupy 1 slot with an investigator (leaving 1 slot free)
    const inv1 = pool.runForRole("investigator", async () => {
      events.push("inv1:start");
      await inv1Held;
      events.push("inv1:end");
    });

    // Yield so inv1 is active
    await sleep(10);
    expect(pool.activeCount).toBe(1);

    let evStart = 0;
    let evEnd = 0;
    let advStart = 0;
    let advEnd = 0;

    // Enqueue a validation pair (needs 2 slots) AND a second investigator (needs 1 slot)
    const pairPromise = pool.runValidationPair(
      async () => {
        evStart = Date.now();
        events.push("valA:start");
        await sleep(40);
        evEnd = Date.now();
        events.push("valA:end");
        return "ev-ok";
      },
      async () => {
        advStart = Date.now();
        events.push("valB:start");
        await sleep(40);
        advEnd = Date.now();
        events.push("valB:end");
        return "adv-ok";
      },
    );

    const inv2 = pool.runForRole("investigator", async () => {
      events.push("inv2:start");
      await sleep(10);
      events.push("inv2:end");
    });

    // inv2 MUST NOT steal the 1 free slot while the validation pair is waiting
    await sleep(20);
    expect(events).toEqual(["inv1:start"]);
    expect(pool.queuedByRole.validation_pair).toBe(1);
    expect(pool.queuedByRole.investigator).toBe(1);

    // Release inv1 -> 2 slots become free -> BOTH validators start simultaneously!
    releaseInv1();
    const [pairRes] = await Promise.all([pairPromise, inv1, inv2]);

    expect(pairRes[0].status).toBe("fulfilled");
    expect(pairRes[1].status).toBe("fulfilled");
    expect(pool.peakConcurrency).toBe(2);

    // Both validators overlapped in wall-clock time
    expect(Math.max(evStart, advStart)).toBeLessThan(Math.min(evEnd, advEnd));
    // Validation pair started BEFORE inv2
    expect(events.indexOf("valA:start")).toBeLessThan(events.indexOf("inv2:start"));
    expect(events.indexOf("valB:start")).toBeLessThan(events.indexOf("inv2:start"));
  });

  it("refuses half-validated pairs when only 1 validation launch remains in ceiling", async () => {
    const pool = new LocalConcurrencyPool({
      maxConcurrency: 4,
      maxValidationLaunches: 3,
    });

    // Pair 1 consumes 2 of 3 validation launches
    const pair1 = await pool.runValidationPair(
      async () => "a",
      async () => "b",
    );
    expect(pair1[0].status).toBe("fulfilled");
    expect(pool.launchCounts.validation).toBe(2);

    // Pair 2 needs 2 launches, only 1 remains -> must reject cleanly without launching either
    let launchedAny = false;
    await expect(
      pool.runValidationPair(
        async () => {
          launchedAny = true;
          return "c";
        },
        async () => {
          launchedAny = true;
          return "d";
        },
      ),
    ).rejects.toMatchObject({
      name: "PoolCeilingError",
      code: "VALIDATION_CEILING_EXCEEDED",
    });

    expect(launchedAny).toBe(false);
    expect(pool.launchCounts.validation).toBe(2);

    // A single tie-breaker CAN still use the 3rd launch
    const tb = await pool.runForRole("tie_breaker", async () => "tb-ok");
    expect(tb).toBe("tb-ok");
    expect(pool.launchCounts.validation).toBe(3);
  });

  it("counts retries against launch ceilings and token/cost budgets", async () => {
    const repoDir = await createSingleModuleRepo();
    let inv1Attempts = 0;

    const flakyAdapter: WorkerProcessAdapter = {
      async runTask(task: WorkerTaskInput): Promise<WorkerProcessResult> {
        const startedAt = Date.now();
        await mkdir(task.attemptDir, { recursive: true });
        const usage = {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          costTotal: 0.002,
        };

        if (task.role === "investigator" && task.taskId === "inv-01-correctness") {
          inv1Attempts += 1;
          if (task.attempt === 1) {
            return {
              taskId: task.taskId,
              attempt: task.attempt,
              role: task.role,
              status: "failed",
              usage,
              exitCode: 1,
              signal: null,
              startedAt,
              finishedAt: Date.now(),
              durationMs: 1,
              eventsPath: path.join(task.attemptDir, "events.jsonl"),
              stderrPath: path.join(task.attemptDir, "stderr.log"),
              error: "Transient model error on attempt 1",
            };
          }
        }

        const anchor = firstAddAnchorFromTask(task);
        if (task.role === "investigator") {
          return {
            taskId: task.taskId,
            attempt: task.attempt,
            role: task.role,
            status: "succeeded",
            submission: {
              schemaVersion: SCHEMA_VERSION,
              kind: "investigation",
              taskId: task.taskId,
              reviewedScopes: ["src/customer.ts"],
              status: "complete",
              findings: [],
            },
            usage,
            exitCode: 0,
            signal: null,
            startedAt,
            finishedAt: Date.now(),
            durationMs: 1,
            eventsPath: path.join(task.attemptDir, "events.jsonl"),
            stderrPath: path.join(task.attemptDir, "stderr.log"),
          };
        }

        return {
          taskId: task.taskId,
          attempt: task.attempt,
          role: task.role,
          status: "succeeded",
          submission: {
            schemaVersion: SCHEMA_VERSION,
            kind: "validation",
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: task.role,
            status: "confirmed",
            introducedByChange: true,
            evidence: [{ revision: "target", path: anchor.newPath, line: 3 }],
            counterevidence: [],
            rationale: "ok",
          },
          usage,
          exitCode: 0,
          signal: null,
          startedAt,
          finishedAt: Date.now(),
          durationMs: 1,
          eventsPath: path.join(task.attemptDir, "events.jsonl"),
          stderrPath: path.join(task.attemptDir, "stderr.log"),
        };
      },
    };

    // Case 1: maxDiscoveryTasks = 2, maxTaskRetries = 1 -> retry is blocked because
    // attempt 1 of inv-01 + attempt 1 of inv-02 already consumed 2/2 discovery launches!
    const blocked = await runLocalReview({
      repoRoot: repoDir,
      adapter: flakyAdapter,
      ceilings: {
        maxConcurrency: 2,
        maxDiscoveryTasks: 2,
        maxTaskRetries: 1,
      },
    });
    expect(inv1Attempts).toBe(1);
    expect(blocked.manifest.launchCounts?.discovery).toBe(2);
    expect(
      blocked.manifest.errors.some((e) => e.includes("Discovery launch ceiling reached")),
    ).toBe(true);

    // Case 2: maxDiscoveryTasks = 3, maxTaskRetries = 1 -> retry succeeds and consumes 3rd launch
    // and accumulates retry token usage (150 * 3 = 450 tokens).
    inv1Attempts = 0;
    const retried = await runLocalReview({
      repoRoot: repoDir,
      adapter: flakyAdapter,
      ceilings: {
        maxConcurrency: 2,
        maxDiscoveryTasks: 3,
        maxTaskRetries: 1,
      },
    });
    expect(inv1Attempts).toBe(2);
    expect(retried.manifest.launchCounts?.discovery).toBe(3);
    expect(retried.report.usage.totalTokens).toBe(450);

    // Case 3: Token & cost budget enforcement directly on the pool
    const budgetPool = new LocalConcurrencyPool({
      maxConcurrency: 2,
      maxTotalTokens: 300,
      maxCostTotal: 0.005,
    });
    budgetPool.setAttemptUsage("inv-01#1", {
      input: 150,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 200,
      costTotal: 0.002,
    });
    budgetPool.setAttemptUsage("inv-01#2", {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      costTotal: 0.002,
    });
    await expect(
      budgetPool.runForRole("investigator", async () => "should-not-run"),
    ).rejects.toBeInstanceOf(PoolCeilingError);
    await expect(
      budgetPool.runForRole("investigator", async () => "should-not-run"),
    ).rejects.toMatchObject({ code: "TOKEN_BUDGET_EXCEEDED" });
  });

  it("enforces runTimeoutMs ceiling and marks the run incomplete", async () => {
    const repoDir = await createSingleModuleRepo();
    const slowAdapter: WorkerProcessAdapter = {
      async runTask(
        task: WorkerTaskInput,
        options?: WorkerRunOptions,
      ): Promise<WorkerProcessResult> {
        const startedAt = Date.now();
        await mkdir(task.attemptDir, { recursive: true });
        try {
          await sleep(1000, options?.signal);
        } catch {
          return {
            taskId: task.taskId,
            attempt: task.attempt,
            role: task.role,
            status: "aborted",
            usage: emptyTokenUsage(),
            exitCode: null,
            signal: "SIGTERM",
            startedAt,
            finishedAt: Date.now(),
            durationMs: Date.now() - startedAt,
            eventsPath: path.join(task.attemptDir, "events.jsonl"),
            stderrPath: path.join(task.attemptDir, "stderr.log"),
            error: "Aborted by run timeout",
          };
        }
        throw new Error("Should have timed out");
      },
    };

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: slowAdapter,
      ceilings: { runTimeoutMs: 70 },
    });

    expect(outcome.report.status).toBe("incomplete");
    expect(
      outcome.manifest.errors.some((e) => e.includes("Run timed out after 70ms")),
    ).toBe(true);
  });
});

describe("Milestone 4: Trusted parent acceptance & verification (TrustedResultAcceptor)", () => {
  it("verifies anchor membership, cited file & line bounds, and rejects duplicate, stale, and late submissions", async () => {
    const repoDir = await createSingleModuleRepo();
    const runDir = await createTempDir("pi-review-m4-accept-");
    const snapshot = await freezeGitSnapshot({
      repoRoot: repoDir,
      runDir,
      target: { kind: "working" },
    });

    const validAnchor = snapshot.parsedDiff.anchors.find((a) => a.kind === "add")!;
    expect(validAnchor).toBeDefined();

    const acceptor = new TrustedResultAcceptor({
      runId: "run-accept-test",
      runDir,
      snapshot,
    });

    const makeTask = (taskId: string, attempt: number): WorkerTaskInput => ({
      schemaVersion: SCHEMA_VERSION,
      runId: "run-accept-test",
      taskId,
      attempt,
      role: "investigator",
      snapshotRoot: snapshot.snapshotRoot,
      attemptDir: path.join(runDir, "tasks", taskId, `attempt-${attempt}`),
      submissionPath: path.join(runDir, "tasks", taskId, `attempt-${attempt}`, "submission.json"),
      startupCheckPath: path.join(runDir, "tasks", taskId, `attempt-${attempt}`, "startup-check.json"),
      allowedFiles: snapshot.allTargetFiles,
      expectedTools: ["review_context", "review_read", "review_search", "review_submit"],
      instructions: "Investigate.",
      contextPacket: {},
    });

    const validSubmission = (taskId: string): InvestigatorSubmission => ({
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId,
      reviewedScopes: ["src/customer.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "null-customer",
          title: "Nullable customer dereference",
          severity: "high",
          anchorId: validAnchor.id,
          location: {
            oldPath: "src/customer.ts",
            newPath: "src/customer.ts",
            side: "RIGHT",
            startLine: validAnchor.newLine ?? 2,
            endLine: validAnchor.newLine ?? 2,
          },
          symbol: "findCustomer",
          body: "findCustomer returns null without caller check.",
          evidence: [
            { revision: "target", path: "src/customer.ts", line: 3 },
            { revision: "target", path: "src/invoice.ts", line: 4 },
          ],
        },
      ],
    });

    // 1. Unknown anchorId rejected
    const badAnchorTask = makeTask("inv-bad-anchor", 1);
    acceptor.registerAttempt(badAnchorTask.taskId, 1);
    const badAnchorSub = validSubmission(badAnchorTask.taskId);
    badAnchorSub.findings[0]!.anchorId = "A99999";
    const badAnchorRes = await acceptor.verifyAndAccept(badAnchorTask, badAnchorSub);
    expect(badAnchorRes.accepted).toBe(false);
    if (!badAnchorRes.accepted) {
      expect(badAnchorRes.rejectionKind).toBe("invalid_anchor");
    }
    expect(
      await fileExists(path.join(runDir, "accepted", `${badAnchorTask.taskId}.json`)),
    ).toBe(false);

    // 2. Out-of-bounds cited line rejected
    const badLineTask = makeTask("inv-bad-line", 1);
    acceptor.registerAttempt(badLineTask.taskId, 1);
    const badLineSub = validSubmission(badLineTask.taskId);
    badLineSub.findings[0]!.evidence[0]!.line = 999;
    const badLineRes = await acceptor.verifyAndAccept(badLineTask, badLineSub);
    expect(badLineRes.accepted).toBe(false);
    if (!badLineRes.accepted) {
      expect(badLineRes.rejectionKind).toBe("invalid_evidence");
      expect(badLineRes.reason).toContain("out of bounds");
    }

    // 3. Path traversal in evidence rejected
    const badPathTask = makeTask("inv-bad-path", 1);
    acceptor.registerAttempt(badPathTask.taskId, 1);
    const badPathSub = validSubmission(badPathTask.taskId);
    badPathSub.findings[0]!.evidence[0]!.path = "../outside.ts";
    const badPathRes = await acceptor.verifyAndAccept(badPathTask, badPathSub);
    expect(badPathRes.accepted).toBe(false);
    if (!badPathRes.accepted) {
      expect(badPathRes.rejectionKind).toBe("invalid_evidence");
    }

    // 4. Stale attempt rejected, current attempt accepted, duplicate rejected
    const retryTaskA1 = makeTask("inv-retry", 1);
    const retryTaskA2 = makeTask("inv-retry", 2);
    acceptor.registerAttempt("inv-retry", 1);
    acceptor.registerAttempt("inv-retry", 2);

    const staleRes = await acceptor.verifyAndAccept(
      retryTaskA1,
      validSubmission("inv-retry"),
    );
    expect(staleRes.accepted).toBe(false);
    if (!staleRes.accepted) {
      expect(staleRes.rejectionKind).toBe("stale");
    }

    const okRes = await acceptor.verifyAndAccept(
      retryTaskA2,
      validSubmission("inv-retry"),
    );
    expect(okRes.accepted).toBe(true);
    if (okRes.accepted) {
      const disk = AcceptedTaskResultSchema.parse(
        JSON.parse(await readFile(okRes.acceptedPath, "utf8")),
      );
      expect(disk.attempt).toBe(2);
    }

    const dupRes = await acceptor.verifyAndAccept(
      retryTaskA2,
      validSubmission("inv-retry"),
    );
    expect(dupRes.accepted).toBe(false);
    if (!dupRes.accepted) {
      expect(dupRes.rejectionKind).toBe("duplicate");
    }

    // 5. Late submission after close / timeout rejected
    const lateTask = makeTask("inv-late", 1);
    acceptor.registerAttempt("inv-late", 1);
    acceptor.closeTask("inv-late");
    const lateRes = await acceptor.verifyAndAccept(
      lateTask,
      validSubmission("inv-late"),
    );
    expect(lateRes.accepted).toBe(false);
    if (!lateRes.accepted) {
      expect(lateRes.rejectionKind).toBe("late");
    }
    expect(
      await fileExists(path.join(runDir, "accepted", "inv-late.json")),
    ).toBe(false);
  });
});

describe("Milestone 4: Conservative semantic deduplication", () => {
  it("collapses identical defects with different free-form fingerprints and preserves full provenance & citations", () => {
    const sub1: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-01-correctness",
      reviewedScopes: ["src/customer.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "findCustomer-null-deref",
          title: "Nullable customer dereferenced in invoice generation",
          severity: "high",
          anchorId: "A0002",
          location: {
            oldPath: "src/customer.ts",
            newPath: "src/customer.ts",
            side: "RIGHT",
            startLine: 2,
            endLine: 3,
          },
          symbol: "findCustomer",
          trigger: "empty customer id",
          effect: "null dereference of customer.address in buildInvoiceAddress",
          body: "findCustomer returns null for empty IDs, causing an unguarded customer.address dereference.",
          evidence: [
            { revision: "target", path: "src/customer.ts", line: 3, snippet: "if (!id) return null;" },
          ],
        },
      ],
    };

    const sub2: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-02-regression",
      reviewedScopes: ["src/customer.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "invoice-address-null-crash",
          title: "Null dereference on customer.address when id is empty",
          severity: "critical",
          anchorId: "A0003",
          location: {
            oldPath: "src/customer.ts",
            newPath: "src/customer.ts",
            side: "RIGHT",
            startLine: 3,
            endLine: 3,
          },
          symbol: "findCustomer",
          trigger: "empty id passed to findCustomer",
          effect: "TypeError dereferencing customer.address when customer is null",
          body: "When id is empty, findCustomer returns null and buildInvoiceAddress crashes on customer.address.",
          evidence: [
            { revision: "target", path: "src/invoice.ts", line: 4, snippet: "return customer.address.toUpperCase();" },
          ],
        },
      ],
    };

    const candidates = deduplicateFindings([sub2, sub1]);
    expect(candidates).toHaveLength(1);

    const candidate = candidates[0]!;
    expect(candidate.id).toBe("C001");
    expect(candidate.severity).toBe("critical"); // Keeps highest severity
    expect(candidate.originatingTaskIds).toEqual([
      "inv-01-correctness",
      "inv-02-regression",
    ]);
    expect(candidate.mergedFingerprints).toEqual([
      "findCustomer-null-deref",
      "invoice-address-null-crash",
    ]);
    expect(candidate.claims).toHaveLength(2);
    expect(candidate.evidence).toHaveLength(2);
    expect(candidate.evidence.map((e) => `${e.path}:${e.line}`)).toEqual([
      "src/customer.ts:3",
      "src/invoice.ts:4",
    ]);
  });

  it("collapses identical null-dereference defects with differing fingerprints even without explicit trigger/effect fields", () => {
    const sub1: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-01-correctness",
      reviewedScopes: ["src/customer.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "null-customer-dereference",
          title: "Nullable customer dereferenced in invoice",
          severity: "high",
          anchorId: "A0002",
          location: {
            oldPath: "src/customer.ts",
            newPath: "src/customer.ts",
            side: "RIGHT",
            startLine: 2,
            endLine: 3,
          },
          symbol: "findCustomer",
          body: "findCustomer returns null for empty IDs and buildInvoiceAddress dereferences customer.address without a null check.",
          evidence: [{ revision: "target", path: "src/customer.ts", line: 3 }],
        },
      ],
    };

    const sub2: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-02-regression",
      reviewedScopes: ["src/customer.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "unguarded-null-return-findCustomer",
          title: "Null dereference on customer.address",
          severity: "high",
          anchorId: "A0003",
          location: {
            oldPath: "src/customer.ts",
            newPath: "src/customer.ts",
            side: "RIGHT",
            startLine: 3,
            endLine: 3,
          },
          symbol: "findCustomer",
          body: "When id is empty, findCustomer returns null causing a TypeError when accessing customer.address.",
          evidence: [{ revision: "target", path: "src/invoice.ts", line: 4 }],
        },
      ],
    };

    const candidates = deduplicateFindings([sub1, sub2]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.originatingTaskIds).toEqual([
      "inv-01-correctness",
      "inv-02-regression",
    ]);
    expect(candidates[0]!.mergedFingerprints).toEqual([
      "null-customer-dereference",
      "unguarded-null-return-findCustomer",
    ]);
  });

  it("keeps two distinct defects at the EXACT SAME line strictly separate", () => {
    const sub: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-01-correctness",
      reviewedScopes: ["src/order.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "order-null-deref",
          title: "Null dereference on customer.address",
          severity: "high",
          anchorId: "A0042",
          location: {
            oldPath: "src/order.ts",
            newPath: "src/order.ts",
            side: "RIGHT",
            startLine: 42,
            endLine: 42,
          },
          symbol: "processOrder",
          trigger: "empty customer id",
          effect: "null dereference TypeError on customer.address",
          body: "When customer id is empty, customer is null and dereferencing customer.address throws.",
          evidence: [{ revision: "target", path: "src/order.ts", line: 42 }],
        },
        {
          fingerprint: "order-negative-quantity",
          title: "Negative quantity produces negative total price",
          severity: "critical",
          anchorId: "A0042",
          location: {
            oldPath: "src/order.ts",
            newPath: "src/order.ts",
            side: "RIGHT",
            startLine: 42,
            endLine: 42,
          },
          symbol: "processOrder",
          trigger: "negative quantity in order payload",
          effect: "negative total price allows free or credited checkout",
          body: "A negative quantity is multiplied directly into total price without validation.",
          evidence: [{ revision: "target", path: "src/order.ts", line: 42 }],
        },
      ],
    };

    const candidates = deduplicateFindings([sub]);
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.fingerprint)).toEqual([
      "order-null-deref",
      "order-negative-quantity",
    ]);
  });

  it("keeps distinct defects separate when only trigger OR only effect differs on the same line", () => {
    const sameTriggerDiffEffect: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-01-correctness",
      reviewedScopes: ["src/auth.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "auth-null-crash",
          title: "Crash on missing session token",
          severity: "medium",
          anchorId: "A0010",
          location: {
            oldPath: "src/auth.ts",
            newPath: "src/auth.ts",
            side: "RIGHT",
            startLine: 10,
            endLine: 10,
          },
          symbol: "verifySession",
          trigger: "missing session token header",
          effect: "unhandled null dereference crash",
          body: "Missing token causes null dereference.",
          evidence: [{ revision: "target", path: "src/auth.ts", line: 10 }],
        },
        {
          fingerprint: "auth-bypass",
          title: "Authentication bypass on missing session token",
          severity: "critical",
          anchorId: "A0010",
          location: {
            oldPath: "src/auth.ts",
            newPath: "src/auth.ts",
            side: "RIGHT",
            startLine: 10,
            endLine: 10,
          },
          symbol: "verifySession",
          trigger: "missing session token header",
          effect: "bypasses authorization check and grants admin access",
          body: "Missing token falls through and grants admin privileges.",
          evidence: [{ revision: "target", path: "src/auth.ts", line: 10 }],
        },
      ],
    };

    expect(deduplicateFindings([sameTriggerDiffEffect])).toHaveLength(2);

    const diffTriggerSameEffect: InvestigatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "investigation",
      taskId: "inv-02-regression",
      reviewedScopes: ["src/math.ts"],
      status: "complete",
      findings: [
        {
          fingerprint: "div-zero-empty-array",
          title: "Division by zero on empty items array",
          severity: "high",
          anchorId: "A0020",
          location: {
            oldPath: "src/math.ts",
            newPath: "src/math.ts",
            side: "RIGHT",
            startLine: 20,
            endLine: 20,
          },
          symbol: "weightedAverage",
          trigger: "empty items array input",
          effect: "division by zero returns NaN",
          body: "Empty items array results in division by zero.",
          evidence: [{ revision: "target", path: "src/math.ts", line: 20 }],
        },
        {
          fingerprint: "div-zero-weight-config",
          title: "Division by zero on zero weight configuration",
          severity: "high",
          anchorId: "A0020",
          location: {
            oldPath: "src/math.ts",
            newPath: "src/math.ts",
            side: "RIGHT",
            startLine: 20,
            endLine: 20,
          },
          symbol: "weightedAverage",
          trigger: "zero weight configuration flag",
          effect: "division by zero returns NaN",
          body: "Zero weight config causes division by zero.",
          evidence: [{ revision: "target", path: "src/math.ts", line: 20 }],
        },
      ],
    };

    expect(deduplicateFindings([diffTriggerSameEffect])).toHaveLength(2);
  });
});

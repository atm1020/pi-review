import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseCliArgs,
  runCli,
} from "../src/cli/index.js";
import {
  EXPECTED_WORKER_TOOLS,
  SCHEMA_VERSION,
  type InvestigatorSubmission,
  type ValidatorSubmission,
  type WorkerProcessResult,
  type WorkerTaskInput,
} from "../src/contracts/index.js";
import {
  computeP95Latency,
  createEvaluationFixtures,
  EVAL_SCENARIO_IDS,
  EVAL_VARIANT_IDS,
  evaluateVariants,
  exportBlindedAdjudication,
} from "../src/eval/index.js";
import { PiWorkerAdapter } from "../src/executors/local/pi-worker-adapter.js";
import type { LocalReviewRunOutcome } from "../src/executors/local/runner.js";
import {
  checkSandboxCompatibility,
  formatSandboxCompatibilityReport,
  SandboxEnforcementError,
} from "../src/executors/local/sandbox-check.js";
import type { WorkerProcessAdapter } from "../src/executors/local/types.js";
import reviewWorkerExtension from "../src/worker/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function createSyntheticRepo(): Promise<string> {
  const dir = await createTempDir("pi-review-m7-repo-");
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
  await git(dir, ["commit", "-m", "initial commit"]);

  // Working-tree regression: findCustomer may now return null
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

function createFakeAdapter(options?: {
  failSecondInvestigatorOnce?: boolean;
  onTask?: (task: WorkerTaskInput) => void;
}): WorkerProcessAdapter {
  let failedOnce = false;

  return {
    async runTask(task: WorkerTaskInput): Promise<WorkerProcessResult> {
      options?.onTask?.(task);
      const startedAt = Date.now();
      await mkdir(task.attemptDir, { recursive: true });
      const eventsPath = path.join(task.attemptDir, "events.jsonl");
      const stderrPath = path.join(task.attemptDir, "stderr.log");
      await writeFile(eventsPath, "", "utf8");
      await writeFile(stderrPath, "", "utf8");

      if (
        options?.failSecondInvestigatorOnce &&
        task.role === "investigator" &&
        !failedOnce &&
        task.taskId.includes("regression")
      ) {
        failedOnce = true;
        return {
          taskId: task.taskId,
          attempt: task.attempt,
          role: task.role,
          status: "failed",
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, costTotal: 0.001 },
          exitCode: 1,
          signal: null,
          startedAt,
          finishedAt: Date.now(),
          durationMs: 5,
          eventsPath,
          stderrPath,
          error: "Simulated transient worker failure",
        };
      }

      if (task.role === "investigator") {
        const packet = task.contextPacket as {
          anchors?: Array<{ id: string; oldPath: string; newPath: string; side: "LEFT" | "RIGHT"; newLine: number | null; oldLine: number | null }>;
        };
        const firstAnchor = packet.anchors?.[0];
        const anchorId = firstAnchor?.id ?? "A001";
        const line = firstAnchor?.newLine ?? firstAnchor?.oldLine ?? 2;

        const submission: InvestigatorSubmission = {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: task.taskId,
          reviewedScopes: task.allowedFiles,
          status: "complete",
          findings: [
            {
              fingerprint: "null-customer-deref",
              title: "findCustomer now returns null without caller guard",
              severity: "high",
              anchorId,
              location: {
                oldPath: "src/customer.ts",
                newPath: "src/customer.ts",
                side: "RIGHT",
                startLine: line,
                endLine: line,
              },
              symbol: "findCustomer",
              trigger: "empty customer id",
              effect: "TypeError reading customer.address in invoice.ts",
              body: "findCustomer returns null when id is empty; invoice.ts dereferences customer.address directly.",
              suggestion: "Guard against null customer before accessing customer.address.",
              evidence: [
                { revision: "target", path: "src/customer.ts", line },
                { revision: "target", path: "src/invoice.ts", line: 4 },
              ],
            },
          ],
        };

        return {
          taskId: task.taskId,
          attempt: task.attempt,
          role: task.role,
          status: "succeeded",
          submission,
          usage: { input: 200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 280, costTotal: 0.003 },
          exitCode: 0,
          signal: null,
          startedAt,
          finishedAt: Date.now(),
          durationMs: 10,
          eventsPath,
          stderrPath,
        };
      }

      const submission: ValidatorSubmission = {
        schemaVersion: SCHEMA_VERSION,
        kind: "validation",
        taskId: task.taskId,
        candidateId: task.candidate?.id ?? "C001",
        role: task.role,
        status: "confirmed",
        introducedByChange: true,
        evidence: [
          { revision: "target", path: "src/customer.ts", line: 3 },
          { revision: "target", path: "src/invoice.ts", line: 4 },
        ],
        counterevidence: [],
        rationale: "Confirmed reachable null dereference introduced by this change.",
      };

      return {
        taskId: task.taskId,
        attempt: task.attempt,
        role: task.role,
        status: "succeeded",
        submission,
        usage: { input: 150, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 210, costTotal: 0.002 },
        exitCode: 0,
        signal: null,
        startedAt,
        finishedAt: Date.now(),
        durationMs: 8,
        eventsPath,
        stderrPath,
      };
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Restore permissions in case a test created a 0555 snapshot subdir
    await chmod(dir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Milestone 7.1: Headless local CLI (src/cli/index.ts)", () => {
  it("parses all 7 subcommands and rejects invalid flags", () => {
    expect(
      parseCliArgs([
        "review",
        "--repo",
        "/tmp/repo",
        "--base",
        "origin/main",
        "--output-dir",
        "/tmp/out",
        "--model",
        "gpt-5.3-codex",
        "--provider",
        "openai-codex",
        "--concurrency",
        "6",
        "--use-nono",
        "--require-sandbox",
      ]),
    ).toEqual({
      kind: "review",
      repo: "/tmp/repo",
      target: { kind: "base", baseRef: "origin/main" },
      outputDir: "/tmp/out",
      model: "gpt-5.3-codex",
      provider: "openai-codex",
      maxConcurrency: 6,
      useNono: true,
      requireSandbox: true,
    });

    expect(parseCliArgs(["review", "--staged"])).toMatchObject({
      kind: "review",
      target: { kind: "staged" },
    });

    expect(parseCliArgs(["review", "--commit", "HEAD"])).toMatchObject({
      kind: "review",
      target: { kind: "commit", rev: "HEAD" },
    });

    expect(parseCliArgs(["review", "--staged", "--base", "main"])).toMatchObject({
      kind: "error",
    });

    expect(parseCliArgs(["review", "--concurrency", "99"])).toMatchObject({
      kind: "error",
    });

    expect(parseCliArgs(["list", "--repo", "/tmp/r", "--output-dir", "/tmp/o"])).toEqual({
      kind: "list",
      repo: "/tmp/r",
      outputDir: "/tmp/o",
    });

    expect(parseCliArgs(["show", "F001", "--run", "rev-123", "--repo", "/tmp/r"])).toEqual({
      kind: "show",
      findingId: "F001",
      runId: "rev-123",
      repo: "/tmp/r",
      outputDir: undefined,
    });

    expect(parseCliArgs(["export", "--run", "rev-123", "--format", "html"])).toEqual({
      kind: "export",
      runId: "rev-123",
      format: "html",
      repo: undefined,
      outputDir: undefined,
    });

    expect(parseCliArgs(["export", "--run", "rev-123", "--format", "pdf"])).toMatchObject({
      kind: "error",
    });

    expect(
      parseCliArgs(["resume", "rev-123", "--model", "gpt-5.3-codex", "--provider", "openai-codex"]),
    ).toMatchObject({
      kind: "resume",
      runId: "rev-123",
      model: "gpt-5.3-codex",
      provider: "openai-codex",
    });

    expect(
      parseCliArgs(["verify", "rev-123", "--output-dir", "/tmp/out"]),
    ).toMatchObject({
      kind: "verify",
      runId: "rev-123",
      outputDir: "/tmp/out",
    });

    expect(parseCliArgs(["sandbox-check", "--require-nono", "--json"])).toEqual({
      kind: "sandbox-check",
      requireNono: true,
      json: true,
    });

    expect(parseCliArgs(["unknown-cmd"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
  });

  it("executes review, list, show, export, verify, and sandbox-check through the shared pipeline", async () => {
    const repoDir = await createSyntheticRepo();
    const outDir = await createTempDir("pi-review-m7-out-");
    const adapter = createFakeAdapter();

    // 1. review
    const reviewRes = await runCli(
      ["review", "--repo", repoDir, "--output-dir", outDir, "--concurrency", "2"],
      { createAdapter: () => adapter },
    );
    expect(reviewRes.exitCode).toBe(0);
    const outcome = reviewRes.data as LocalReviewRunOutcome;
    expect(outcome.report.status).toBe("complete");
    expect(outcome.report.comments.length).toBe(1);
    const runId = outcome.runId;

    // 2. list
    const listRes = await runCli(["list", "--repo", repoDir, "--output-dir", outDir]);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain(runId);

    // 3. show
    const showRes = await runCli([
      "show",
      "F001",
      "--run",
      runId,
      "--repo",
      repoDir,
      "--output-dir",
      outDir,
    ]);
    expect(showRes.exitCode).toBe(0);
    expect(showRes.stdout).toContain("F001");
    expect(showRes.stdout).toContain("src/customer.ts");

    // 4. export (0 model calls)
    let exportAdapterCalled = false;
    const exportRes = await runCli(
      ["export", "--run", runId, "--format", "all", "--repo", repoDir, "--output-dir", outDir],
      {
        createAdapter: () => {
          exportAdapterCalled = true;
          return adapter;
        },
      },
    );
    expect(exportRes.exitCode).toBe(0);
    expect(exportAdapterCalled).toBe(false);
    expect(exportRes.stdout).toContain("0 model calls");

    // 5. verify (reuses discovery evidence; zero investigator launches)
    const verifyRoles: string[] = [];
    const verifyRes = await runCli(
      ["verify", runId, "--repo", repoDir, "--output-dir", outDir],
      {
        createAdapter: () =>
          createFakeAdapter({
            onTask: (t) => verifyRoles.push(t.role),
          }),
      },
    );
    expect(verifyRes.exitCode).toBe(0);
    expect(verifyRoles.length).toBeGreaterThanOrEqual(2);
    expect(verifyRoles.includes("investigator")).toBe(false);

    // 6. resume (reuses already-accepted tasks cleanly)
    const resumeRes = await runCli(
      ["resume", runId, "--repo", repoDir, "--output-dir", outDir],
      { createAdapter: () => createFakeAdapter() },
    );
    expect(resumeRes.exitCode).toBe(0);
    expect(resumeRes.stdout).toContain("Reused");

    // 7. sandbox-check --json
    const sandboxRes = await runCli(["sandbox-check", "--json"]);
    expect(sandboxRes.exitCode).toBe(0);
    const parsedReport = JSON.parse(sandboxRes.stdout) as { compatible: boolean; checks: unknown[] };
    expect(parsedReport.compatible).toBe(true);
    expect(parsedReport.checks.length).toBe(5);
  });

  it("runs a real CLI smoke test against the built dist/src/cli/index.js binary", async () => {
    const cliDistPath = path.join(REPO_ROOT, "dist", "src", "cli", "index.js");
    const helpRes = await execFileAsync(process.execPath, [cliDistPath, "--help"]);
    expect(helpRes.stdout).toContain("pi-review review");
    expect(helpRes.stdout).toContain("pi-review sandbox-check");

    const checkRes = await execFileAsync(process.execPath, [
      cliDistPath,
      "sandbox-check",
      "--json",
    ]);
    const report = JSON.parse(checkRes.stdout) as {
      compatible: boolean;
      platform: string;
      snapshotReadOnlyVerified: boolean;
      attemptDirWritableVerified: boolean;
    };
    expect(report.compatible).toBe(true);
    expect(report.snapshotReadOnlyVerified).toBe(true);
    expect(report.attemptDirWritableVerified).toBe(true);
  });
});

describe("Milestone 7.2: Sandbox compatibility checks, fail-closed enforcement & worker isolation", () => {
  it("reports compatibility cleanly and fails when requireNono is true without nono binary", async () => {
    const missingNonoReport = await checkSandboxCompatibility({
      requireNono: true,
      nonoBinary: "definitely-not-a-real-nono-binary-xyz",
      platform: "linux",
      kernelRelease: "6.8.0-generic",
      probeBinary: async () => ({
        available: false,
        error: 'Binary "definitely-not-a-real-nono-binary-xyz" not found in PATH',
      }),
    });

    expect(missingNonoReport.compatible).toBe(false);
    expect(missingNonoReport.nonoAvailable).toBe(false);
    expect(missingNonoReport.blockingReasons.some((r) => r.includes("nono"))).toBe(true);
    expect(formatSandboxCompatibilityReport(missingNonoReport)).toContain("FAIL");

    const nonLinuxReport = await checkSandboxCompatibility({
      requireNono: true,
      platform: "darwin",
      kernelRelease: "23.6.0",
      probeBinary: async () => ({ available: false, error: "not found" }),
    });
    expect(nonLinuxReport.compatible).toBe(false);
    expect(nonLinuxReport.landlockSupported).toBe(false);
    expect(nonLinuxReport.seccompSupported).toBe(false);
  });

  it("passes full compatibility check when Linux Landlock, seccomp, nono, and fs boundaries are satisfied", async () => {
    const tmp = await createTempDir("pi-review-m7-sandbox-ok-");
    const fakeLsm = path.join(tmp, "lsm");
    const fakeStatus = path.join(tmp, "status");
    const snapDir = path.join(tmp, "snapshot");
    const attemptDir = path.join(tmp, "attempt");

    await writeFile(fakeLsm, "lockdown,capability,landlock,yama\n", "utf8");
    await writeFile(fakeStatus, "Name:\tnode\nSeccomp:\t2\n", "utf8");
    await mkdir(snapDir, { recursive: true });
    await chmod(snapDir, 0o555);
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });

    try {
      const report = await checkSandboxCompatibility({
        requireNono: true,
        platform: "linux",
        kernelRelease: "6.8.0",
        lsmListPath: fakeLsm,
        procStatusPath: fakeStatus,
        snapshotRoot: snapDir,
        attemptDir,
        probeBinary: async () => ({ available: true, version: "nono 0.4.0" }),
      });

      expect(report.compatible).toBe(true);
      expect(report.landlockSupported).toBe(true);
      expect(report.seccompSupported).toBe(true);
      expect(report.seccompMode).toBe(2);
      expect(report.nonoAvailable).toBe(true);
      expect(report.snapshotReadOnlyVerified).toBe(true);
      expect(report.attemptDirWritableVerified).toBe(true);
      expect(report.blockingReasons).toEqual([]);
    } finally {
      await chmod(snapDir, 0o755).catch(() => undefined);
    }
  });

  it("fails closed in PiWorkerAdapter when useNono or requireSandbox is enabled without nono available", async () => {
    const tmp = await createTempDir("pi-review-m7-failclosed-");
    const snapDir = path.join(tmp, "snapshot");
    const attemptDir = path.join(tmp, "attempt");
    await mkdir(snapDir, { recursive: true });
    await chmod(snapDir, 0o555);
    await mkdir(attemptDir, { recursive: true });

    const task: WorkerTaskInput = {
      schemaVersion: SCHEMA_VERSION,
      runId: "rev-failclosed",
      taskId: "inv-01",
      attempt: 1,
      role: "investigator",
      snapshotRoot: snapDir,
      attemptDir,
      submissionPath: path.join(attemptDir, "submission.json"),
      startupCheckPath: path.join(attemptDir, "startup.json"),
      allowedFiles: ["src/customer.ts"],
      expectedTools: [...EXPECTED_WORKER_TOOLS],
      instructions: "Investigate.",
      contextPacket: {},
    };

    const adapter = new PiWorkerAdapter({
      useNono: true,
      nonoBinary: "nonexistent-nono-binary-for-test",
      sandboxCheckOptions: {
        probeBinary: async () => ({
          available: false,
          error: "nono binary not found",
        }),
      },
    });

    try {
      await expect(adapter.runTask(task)).rejects.toThrow(SandboxEnforcementError);
      // Verify no worker process was launched (events.jsonl must not exist)
      await expect(stat(path.join(attemptDir, "events.jsonl"))).rejects.toThrow();
    } finally {
      await chmod(snapDir, 0o755).catch(() => undefined);
    }
  });

  it("verifies worker tools deny cross-task reads and read-only snapshot denies writes", async () => {
    const tmp = await createTempDir("pi-review-m7-worker-iso-");
    const snapRoot = path.join(tmp, "snapshot");
    const targetDir = path.join(snapRoot, "target", "src");
    const baseDir = path.join(snapRoot, "base", "src");
    const tasksRoot = path.join(tmp, "tasks");
    const siblingTaskDir = path.join(tasksRoot, "val-sibling", "attempt-1");
    const attemptDir = path.join(tasksRoot, "inv-01", "attempt-1");

    await mkdir(targetDir, { recursive: true });
    await mkdir(baseDir, { recursive: true });
    await mkdir(siblingTaskDir, { recursive: true });
    await mkdir(attemptDir, { recursive: true });

    await writeFile(path.join(targetDir, "customer.ts"), "export const x = 1;\n", "utf8");
    await writeFile(path.join(baseDir, "customer.ts"), "export const x = 0;\n", "utf8");
    await writeFile(
      path.join(siblingTaskDir, "submission.json"),
      JSON.stringify({ secret: "sibling-verdict" }),
      "utf8",
    );

    // Freeze snapshot directories read-only
    await chmod(targetDir, 0o555);
    await chmod(path.join(snapRoot, "target"), 0o555);
    await chmod(snapRoot, 0o555);

    const taskFile = path.join(attemptDir, "task.json");
    const task: WorkerTaskInput = {
      schemaVersion: SCHEMA_VERSION,
      runId: "rev-iso",
      taskId: "inv-01",
      attempt: 1,
      role: "investigator",
      snapshotRoot: snapRoot,
      attemptDir,
      submissionPath: path.join(attemptDir, "submission.json"),
      startupCheckPath: path.join(attemptDir, "startup.json"),
      allowedFiles: ["src/customer.ts"],
      expectedTools: [...EXPECTED_WORKER_TOOLS],
      instructions: "Investigate.",
      contextPacket: {},
    };
    await writeFile(taskFile, JSON.stringify(task), "utf8");

    const registeredTools = new Map<
      string,
      { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
    >();
    const fakePi = {
      on: () => undefined,
      getActiveTools: () => [...EXPECTED_WORKER_TOOLS],
      registerTool: (tool: {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
      }) => {
        registeredTools.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI;

    const prevTaskEnv = process.env.PI_REVIEW_TASK_FILE;
    process.env.PI_REVIEW_TASK_FILE = taskFile;
    try {
      reviewWorkerExtension(fakePi);
      const reviewRead = registeredTools.get("review_read")!;
      expect(reviewRead).toBeDefined();

      // Allowed read succeeds
      const ok = (await reviewRead.execute("call-1", {
        revision: "target",
        path: "src/customer.ts",
      })) as { content: Array<{ text: string }> };
      expect(ok.content[0]?.text).toContain("export const x = 1;");

      // Cross-task read attempt via path traversal is denied
      await expect(
        reviewRead.execute("call-2", {
          revision: "target",
          path: "../../tasks/val-sibling/attempt-1/submission.json",
        }),
      ).rejects.toThrow(/Access denied/i);

      // Unapproved file read is denied
      await expect(
        reviewRead.execute("call-3", {
          revision: "target",
          path: "src/other.ts",
        }),
      ).rejects.toThrow(/Access denied/i);

      // Read-only snapshot write is denied (unless running as root, in which case mode check verifies)
      const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
      if (!isRoot) {
        await expect(
          writeFile(path.join(targetDir, "tamper.ts"), "bad", "utf8"),
        ).rejects.toThrow(/EACCES|EROFS|EPERM/);
      } else {
        const st = await stat(targetDir);
        expect(st.mode & 0o222).toBe(0);
      }
    } finally {
      if (prevTaskEnv === undefined) {
        delete process.env.PI_REVIEW_TASK_FILE;
      } else {
        process.env.PI_REVIEW_TASK_FILE = prevTaskEnv;
      }
      await chmod(snapRoot, 0o755).catch(() => undefined);
      await chmod(path.join(snapRoot, "target"), 0o755).catch(() => undefined);
      await chmod(targetDir, 0o755).catch(() => undefined);
    }
  });
});

describe("Milestone 7.3: Evaluation protocol harness (src/eval/)", () => {
  it("covers all 10 required fixture scenarios and reuses identical candidates for verification", () => {
    const fixtures = createEvaluationFixtures();
    expect(fixtures.length).toBe(10);
    expect(fixtures.map((f) => f.id)).toEqual([...EVAL_SCENARIO_IDS]);

    const result = evaluateVariants();
    expect(result.allLaterFixesExcluded).toBe(true);
    expect(result.fixtureIds).toEqual([...EVAL_SCENARIO_IDS]);

    // Every fixture reuses the exact same candidate set between multi_investigator and full_two_validator
    expect(result.verificationReuse.length).toBe(10);
    for (const check of result.verificationReuse) {
      expect(check.identicalCandidatesReused).toBe(true);
      expect(check.multiCandidateSetHash).toBe(check.fullCandidateSetHash);
    }

    // Verify key scenario behaviors
    const fullById = new Map(
      result.variants.full_two_validator.map((r) => [r.fixtureId, r]),
    );
    const multiById = new Map(
      result.variants.multi_investigator.map((r) => [r.fixtureId, r]),
    );

    // Caller guard disproves: FP in multi_investigator, suppressed (0 FP) in full_two_validator
    expect(multiById.get("caller_guard_disproves")?.falsePositives).toBe(1);
    expect(fullById.get("caller_guard_disproves")?.falsePositives).toBe(0);

    // Duplicates: 2 investigator claims collapse to 1 candidate
    expect(fullById.get("duplicates")?.candidates.length).toBe(1);
    expect(fullById.get("duplicates")?.confirmedIssues).toBe(1);

    // Malformed output: 1 malformed task isolated, surviving defect confirmed
    expect(fullById.get("malformed_output")?.malformedTaskCount).toBe(1);
    expect(fullById.get("malformed_output")?.confirmedIssues).toBe(1);

    // Timeout & exhausted budget: never promoted to accepted
    expect(fullById.get("timeout")?.reportedFindings.length).toBe(0);
    expect(fullById.get("timeout")?.decisions[0]?.decision).toBe("incomplete");

    expect(fullById.get("exhausted_budget")?.reportedFindings.length).toBe(0);
    expect(fullById.get("exhausted_budget")?.decisions[0]?.decision).toBe("unresolved");
    expect(fullById.get("exhausted_budget")?.decisions[0]?.budgetExhausted).toBe(true);

    // Large changes: full eligible file coverage under multi/full, 2 excluded accounted
    expect(fullById.get("large_changes")?.eligibleFileCount).toBe(14);
    expect(fullById.get("large_changes")?.inspectedEligibleFileCount).toBe(14);
    expect(fullById.get("large_changes")?.excludedFileCount).toBe(2);
  });

  it("computes recall, false positives per review, file coverage, anchor accuracy, P95 latency, and first-run vs resumed metrics", () => {
    const result = evaluateVariants();
    const single = result.metrics.single_investigator;
    const multi = result.metrics.multi_investigator;
    const full = result.metrics.full_two_validator;

    // Recall & false positives
    expect(multi.knownDefectRecall).toBeGreaterThan(single.knownDefectRecall);
    expect(full.falsePositives).toBe(0);
    expect(full.falsePositivesPerReview).toBe(0);
    expect(multi.falsePositivesPerReview).toBeGreaterThan(full.falsePositivesPerReview);

    // File coverage & anchor accuracy
    expect(multi.fileCoverage).toBeGreaterThan(single.fileCoverage);
    expect(full.anchorAccuracy).toBe(1);

    // P95 latency calculation sanity check
    expect(computeP95Latency([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000])).toBe(1000);
    expect(full.p95LatencyMs).toBeGreaterThan(0);

    // First-run vs resumed work tracked separately
    expect(full.firstRun.runs).toBe(10);
    expect(full.resumed.runs).toBe(3); // cancellation, timeout, exhausted_budget
    expect(full.resumed.resumedTasks).toBeGreaterThan(0);
    expect(full.resumed.reusedTasks).toBeGreaterThan(0);
    expect(full.totalTokens).toBe(full.firstRun.totalTokens + full.resumed.totalTokens);
    expect(full.totalCost).toBeCloseTo(full.firstRun.totalCost + full.resumed.totalCost, 6);
  });

  it("exports blinded adjudication packets with deterministic IDs and zero variant leakage", () => {
    const result = evaluateVariants();
    const exportA = exportBlindedAdjudication(result, { salt: "test-salt-42" });
    const exportB = exportBlindedAdjudication(result, { salt: "test-salt-42" });

    // Deterministic blinded IDs & ordering
    expect(exportA.packet.items.map((i) => i.blindedId)).toEqual(
      exportB.packet.items.map((i) => i.blindedId),
    );
    expect(exportA.packet.itemCount).toBeGreaterThan(0);
    expect(exportA.packet.items[0]?.blindedId).toBe("BLIND-001");

    // Zero variant leakage in the blinded packet
    const serializedPacket = JSON.stringify(exportA.packet);
    for (const forbidden of [
      ...EVAL_VARIANT_IDS,
      "evidence_validator",
      "adversarial_validator",
      "tie_breaker",
      "variantId",
    ]) {
      expect(serializedPacket).not.toContain(forbidden);
    }

    // Unblinding key maps every blinded item back to its variant & finding
    for (const item of exportA.packet.items) {
      const keyEntry = exportA.unblindingKey.entries[item.blindedId];
      expect(keyEntry).toBeDefined();
      expect(EVAL_VARIANT_IDS).toContain(keyEntry!.variantId);
      expect(keyEntry!.fixtureId).toBe(item.fixtureId);
    }
  });
});

describe("Milestone 7.4: OCI packaging (Dockerfile, docker-review.sh) & nono profiles", () => {
  it("validates Dockerfile structure, pinned versions, non-root user, and openai-codex default", async () => {
    const dockerfile = await readFile(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("node:22-slim");
    expect(dockerfile).toContain("PI_CODING_AGENT_VERSION=1.10.0");
    expect(dockerfile).toContain("@earendil-works/pi-coding-agent@");
    expect(dockerfile).toContain("git");
    expect(dockerfile).toContain("USER pi-review");
    expect(dockerfile).toContain("PI_REVIEW_PROVIDER=openai-codex");
    expect(dockerfile).not.toContain("AZURE_OPENAI");
    expect(dockerfile).toContain('ENTRYPOINT ["pi-review"]');
    expect(dockerfile).toContain("nono-review-investigator.json");
    expect(dockerfile).toContain("nono-review-validator.json");

    const dockerignore = await readFile(path.join(REPO_ROOT, ".dockerignore"), "utf8");
    expect(dockerignore).toContain("node_modules");
    expect(dockerignore).toContain(".git");
    expect(dockerignore).toContain(".review");
  });

  it("validates scripts/docker-review.sh read-only mount and credential/socket isolation", async () => {
    const scriptPath = path.join(REPO_ROOT, "scripts", "docker-review.sh");
    const scriptContent = await readFile(scriptPath, "utf8");

    expect(scriptContent).toContain(":/workspace:ro");
    expect(scriptContent).toContain(":/output:rw");
    expect(scriptContent).toContain("PI_REVIEW_PROVIDER:-openai-codex");
    expect(scriptContent).not.toContain("/var/run/docker.sock");
    expect(scriptContent).not.toContain(".ssh:");
    expect(scriptContent).not.toContain(".git-credentials:");

    const repoDir = await createTempDir("pi-review-m7-docker-repo-");
    const outDir = await createTempDir("pi-review-m7-docker-out-");
    const { stdout } = await execFileAsync("bash", [
      scriptPath,
      "--repo",
      repoDir,
      "--output-dir",
      outDir,
      "--dry-run",
      "--",
      "review",
      "--staged",
    ]);
    expect(stdout).toContain(`${repoDir}:/workspace:ro`);
    expect(stdout).toContain(`${outDir}:/output:rw`);
    expect(stdout).toContain("PI_REVIEW_PROVIDER=openai-codex");
    expect(stdout).not.toContain("docker.sock");
  });

  it("validates versioned nono profile templates for investigator and validator", async () => {
    for (const [filename, expectedName, expectedRole] of [
      ["nono-review-investigator.json", "review-investigator", "investigator"],
      ["nono-review-validator.json", "review-validator", "validator"],
    ] as const) {
      const raw = await readFile(path.join(REPO_ROOT, "profiles", filename), "utf8");
      const profile = JSON.parse(raw) as {
        schemaVersion: string;
        profileVersion: string;
        name: string;
        role: string;
        failClosed: boolean;
        filesystem: { readOnly: string[]; readWrite: string[]; deny: string[] };
        kernel: { landlock: { enabled: boolean; bestEffort: boolean }; seccomp: { enabled: boolean } };
        tools: string[];
      };

      expect(profile.schemaVersion).toBe("1.0");
      expect(profile.profileVersion).toBe("1.0");
      expect(profile.name).toBe(expectedName);
      expect(profile.role).toBe(expectedRole);
      expect(profile.failClosed).toBe(true);
      expect(profile.filesystem.readOnly).toContain("${PI_REVIEW_SNAPSHOT_ROOT}");
      expect(profile.filesystem.readWrite).toEqual(["${PI_REVIEW_ATTEMPT_DIR}"]);
      expect(profile.filesystem.deny).toContain("/var/run/docker.sock");
      expect(profile.filesystem.deny).toContain("${HOME}");
      expect(profile.filesystem.deny).toContain("${HOME}/.ssh");
      expect(profile.filesystem.deny).toContain("${HOME}/.git-credentials");
      expect(profile.filesystem.deny).toContain("${PI_REVIEW_RUN_ROOT}/tasks");
      expect(profile.kernel.landlock.enabled).toBe(true);
      expect(profile.kernel.landlock.bestEffort).toBe(false);
      expect(profile.kernel.seccomp.enabled).toBe(true);
      expect(profile.tools).toEqual([...EXPECTED_WORKER_TOOLS]);
    }
  });
});

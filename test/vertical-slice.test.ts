import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReviewReportSchema,
  type ReviewProgressSnapshot,
} from "../src/contracts/index.js";
import reviewCoordinatorExtension, {
  parseReviewCommandArgs,
} from "../src/coordinator/index.js";
import { IncrementalJsonlParser } from "../src/executors/local/jsonl.js";
import { runLocalReview } from "../src/executors/local/runner.js";
import { ScriptedWorkerAdapter } from "../src/executors/local/scripted-worker-adapter.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTED_WORKER_PATH = path.resolve(__dirname, "fixtures/scripted-worker.mjs");

const tempDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function createSyntheticRepo(withBug = true): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-review-repo-"));
  tempDirs.push(dir);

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

  if (withBug) {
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
  }

  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Milestone 1: Vertical slice with scripted worker subprocesses", () => {
  it("runs two overlapping investigators, deduplicates one candidate, runs two isolated validators, and writes review.json", async () => {
    const repoDir = await createSyntheticRepo(true);
    const adapter = new ScriptedWorkerAdapter({
      scriptPath: SCRIPTED_WORKER_PATH,
    });

    const progressUpdates: ReviewProgressSnapshot[] = [];
    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      maxConcurrency: 4,
      onProgress: (p) => progressUpdates.push(p),
    });

    expect(outcome.report.status).toBe("complete");
    expect(outcome.manifest.status).toBe("complete");
    expect(outcome.manifest.peakConcurrency).toBeGreaterThanOrEqual(2);

    // 1. Verify two investigators ran and overlapped in wall-clock time
    const investigators = outcome.workerResults.filter((r) => r.role === "investigator");
    expect(investigators).toHaveLength(2);
    const [invA, invB] = investigators;
    expect(invA).toBeDefined();
    expect(invB).toBeDefined();
    expect(Math.max(invA!.startedAt, invB!.startedAt)).toBeLessThan(
      Math.min(invA!.finishedAt, invB!.finishedAt),
    );

    // 2. Verify each worker saw only its own task & verified tools at startup
    expect(invA!.taskId).not.toBe(invB!.taskId);
    expect(invA!.startupVerification?.verified).toBe(true);
    expect(invB!.startupVerification?.verified).toBe(true);

    // 3. Verify deduplication collapsed both claims into 1 candidate with both originatingTaskIds
    expect(outcome.report.candidates).toHaveLength(1);
    const candidate = outcome.report.candidates[0]!;
    expect(candidate.fingerprint).toBe("invoice-null-customer");
    expect(candidate.originatingTaskIds).toEqual([
      "inv-01-correctness",
      "inv-02-regression",
    ]);

    // 4. Verify the single candidate received two independent validator verdicts in parallel
    const validators = outcome.workerResults.filter(
      (r) => r.role === "evidence_validator" || r.role === "adversarial_validator",
    );
    expect(validators).toHaveLength(2);
    const [valA, valB] = validators;
    expect(Math.max(valA!.startedAt, valB!.startedAt)).toBeLessThan(
      Math.min(valA!.finishedAt, valB!.finishedAt),
    );

    expect(outcome.report.decisions).toHaveLength(1);
    expect(outcome.report.decisions[0]!.decision).toBe("accepted");
    expect(outcome.report.decisions[0]!.verdicts).toHaveLength(2);

    // 5. Verify review.json on disk validates against schema and matches comments
    const rawReport = await readFile(outcome.reportPath, "utf8");
    const parsedReport = ReviewReportSchema.parse(JSON.parse(rawReport));
    expect(parsedReport.comments).toHaveLength(1);
    expect(parsedReport.comments[0]!.fingerprint).toBe("invoice-null-customer");
    expect(parsedReport.usage.totalTokens).toBe(165 * 4);

    // 6. Verify progress updates reported active roles and phases
    expect(progressUpdates.some((p) => p.phase === "investigating")).toBe(true);
    expect(progressUpdates.some((p) => p.phase === "validating")).toBe(true);
    expect(progressUpdates.at(-1)?.phase).toBe("complete");
  });

  it("produces a valid empty report with zero worker launches when diff is empty", async () => {
    const repoDir = await createSyntheticRepo(false);
    const adapter = new ScriptedWorkerAdapter({
      scriptPath: SCRIPTED_WORKER_PATH,
    });

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      maxConcurrency: 4,
    });

    expect(outcome.report.status).toBe("complete");
    expect(outcome.report.comments).toHaveLength(0);
    expect(outcome.report.candidates).toHaveLength(0);
    expect(outcome.workerResults).toHaveLength(0);
    expect(outcome.report.usage.totalTokens).toBe(0);
  });

  it("cancels active workers cleanly via AbortController", async () => {
    const repoDir = await createSyntheticRepo(true);
    const adapter = new ScriptedWorkerAdapter({
      scriptPath: SCRIPTED_WORKER_PATH,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 80);

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      signal: controller.signal,
    });
    clearTimeout(timer);

    expect(outcome.report.status).toBe("canceled");
    expect(outcome.manifest.status).toBe("canceled");
  });
});

describe("Coordinator extension commands & JSONL framing", () => {
  it("registers /review, /review-status, /review-cancel and parses flags", () => {
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const events = new Map<string, () => Promise<void>>();

    const fakePi = {
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, def);
      },
      on(name: string, handler: () => Promise<void>) {
        events.set(name, handler);
      },
    };

    reviewCoordinatorExtension(fakePi as never);

    expect(commands.has("review")).toBe(true);
    expect(commands.has("review-status")).toBe(true);
    expect(commands.has("review-cancel")).toBe(true);
    expect(events.has("session_shutdown")).toBe(true);

    expect(parseReviewCommandArgs("--base origin/main --concurrency 4")).toEqual({
      target: { kind: "base", baseRef: "origin/main" },
      baseRef: "origin/main",
      maxConcurrency: 4,
    });
    expect(parseReviewCommandArgs("--staged --base main").error).toContain(
      "Incompatible target flags",
    );
    expect(parseReviewCommandArgs("--unknown").error).toContain("Unknown argument");
  });

  it("parses LF-only JSONL across chunk boundaries without splitting on U+2028/U+2029", () => {
    const parser = new IncrementalJsonlParser();
    const records: Array<Record<string, unknown>> = [];

    const line1 = `{"type":"text","body":"line\u2028with\u2029unicode"}\r\n`;
    const line2 = `{"type":"done","ok":true}\n`;
    const combined = Buffer.from(line1 + line2, "utf8");

    // Split in the middle of the first JSON object
    parser.push(combined.subarray(0, 18), (r) => {
      if (r.parsed) records.push(r.parsed);
    });
    parser.push(combined.subarray(18), (r) => {
      if (r.parsed) records.push(r.parsed);
    });
    parser.flush((r) => {
      if (r.parsed) records.push(r.parsed);
    });

    expect(records).toEqual([
      { type: "text", body: "line\u2028with\u2029unicode" },
      { type: "done", ok: true },
    ]);
  });
});

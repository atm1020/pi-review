import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  ReviewReportSchema,
  RunManifestSchema,
  SCHEMA_VERSION,
  type Candidate,
  type CoverageReport,
  type DiffAnchor,
  type InvestigatorSubmission,
  type ParsedDiff,
  type ReviewReport,
  type ValidatorSubmission,
  type WorkerProcessResult,
  type WorkerTaskInput,
} from "../src/contracts/index.js";
import reviewCoordinatorExtension, {
  createReviewCoordinatorExtension,
  parseReviewCommandArgs,
} from "../src/coordinator/index.js";
import {
  reconcileOrphanAttempts,
  resumeLocalReview,
  reverifyLocalReview,
} from "../src/executors/local/resume.js";
import { runLocalReview } from "../src/executors/local/runner.js";
import type { WorkerProcessAdapter } from "../src/executors/local/types.js";
import {
  exportRunArtifacts,
  renderHtmlReport,
  renderMarkdownReport,
} from "../src/reporters/index.js";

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

async function createSyntheticRepo(options?: {
  withExcludedLockfile?: boolean;
  maliciousContent?: boolean;
}): Promise<string> {
  const dir = await createTempDir("pi-review-m6-repo-");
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

  if (options?.withExcludedLockfile) {
    await writeFile(path.join(dir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
  }

  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "initial commit"]);

  if (options?.maliciousContent) {
    await writeFile(
      path.join(dir, "src", "customer.ts"),
      [
        "export interface Customer { id: string; address: string; }",
        "export function findCustomer(id: string): Customer | null {",
        "  const payload = '<script>alert(1)</script><img src=x onerror=\"alert(2)\">';",
        "  if (!id && payload) return null;",
        "  return { id, address: '123 Main St' };",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
  } else {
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

  if (options?.withExcludedLockfile) {
    await writeFile(
      path.join(dir, "package-lock.json"),
      '{"lockfileVersion":3,"packages":{"foo":{}}}\n',
      "utf8",
    );
  }

  return dir;
}

function makeInMemoryAdapter(
  handler: (task: WorkerTaskInput) => Promise<Partial<WorkerProcessResult>> | Partial<WorkerProcessResult>,
): { adapter: WorkerProcessAdapter; calls: WorkerTaskInput[] } {
  const calls: WorkerTaskInput[] = [];
  const adapter: WorkerProcessAdapter = {
    async runTask(task) {
      calls.push(task);
      const startedAt = Date.now();
      await mkdir(task.attemptDir, { recursive: true });
      const partial = await handler(task);
      const finishedAt = Date.now();
      return {
        taskId: task.taskId,
        attempt: task.attempt,
        role: task.role,
        status: partial.status ?? "succeeded",
        submission: partial.submission,
        usage: partial.usage ?? {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          costTotal: 0.001,
        },
        exitCode: partial.exitCode ?? (partial.status === "failed" ? 1 : 0),
        signal: null,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
        eventsPath: path.join(task.attemptDir, "events.jsonl"),
        stderrPath: path.join(task.attemptDir, "stderr.log"),
        error: partial.error,
      };
    },
  };
  return { adapter, calls };
}

function pickFirstAddAnchor(task: WorkerTaskInput): DiffAnchor {
  const anchors = (task.contextPacket.anchors ?? []) as DiffAnchor[];
  return (
    anchors.find((a) => a.kind === "add" && a.newPath === "src/customer.ts") ??
    anchors[0]!
  );
}

function makeStandardFindingHandler(options?: {
  fingerprint?: string;
  title?: string;
  body?: string;
  suggestion?: string;
  severity?: "critical" | "high" | "medium" | "low";
  failTaskIds?: Set<string>;
  validatorStatus?: "confirmed" | "rejected" | "uncertain";
  introducedByChange?: boolean;
}) {
  return (task: WorkerTaskInput): Partial<WorkerProcessResult> => {
    if (options?.failTaskIds?.has(task.taskId)) {
      return {
        status: "failed",
        exitCode: 1,
        error: `Simulated failure for ${task.taskId}`,
      };
    }

    if (task.role === "investigator") {
      const anchor = pickFirstAddAnchor(task);
      const line = anchor.newLine ?? anchor.oldLine ?? 1;
      const submission: InvestigatorSubmission = {
        schemaVersion: SCHEMA_VERSION,
        kind: "investigation",
        taskId: task.taskId,
        reviewedScopes: ["src/customer.ts"],
        status: "complete",
        findings: [
          {
            fingerprint: options?.fingerprint ?? "customer-null-deref",
            title: options?.title ?? "Null customer dereferenced in invoice builder",
            severity: options?.severity ?? "high",
            anchorId: anchor.id,
            location: {
              oldPath: anchor.oldPath,
              newPath: anchor.newPath,
              side: anchor.side,
              startLine: line,
              endLine: line,
            },
            symbol: "findCustomer",
            trigger: "empty customer id",
            effect: "TypeError reading customer.address",
            body:
              options?.body ??
              "findCustomer now returns null for empty ids, causing buildInvoiceAddress to throw.",
            suggestion:
              options?.suggestion ??
              "Check for a null customer before reading customer.address.",
            evidence: [
              {
                revision: "target",
                path: "src/customer.ts",
                line,
                snippet: "if (!id) return null;",
              },
              {
                revision: "target",
                path: "src/invoice.ts",
                line: 4,
                snippet: "return customer.address.toUpperCase();",
              },
            ],
          },
        ],
      };
      return { status: "succeeded", submission };
    }

    const candidate = task.candidate!;
    const verdict: ValidatorSubmission = {
      schemaVersion: SCHEMA_VERSION,
      kind: "validation",
      taskId: task.taskId,
      candidateId: candidate.id,
      role: task.role,
      status: options?.validatorStatus ?? "confirmed",
      introducedByChange: options?.introducedByChange ?? true,
      evidence: [
        {
          revision: "target",
          path: "src/invoice.ts",
          line: 4,
          snippet: "return customer.address.toUpperCase();",
        },
      ],
      counterevidence: [],
      rationale: `Verified ${candidate.fingerprint} in frozen snapshot.`,
    };
    return { status: "succeeded", submission: verdict };
  };
}

async function snapshotDirectoryHashes(rootDir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const content = await readFile(full);
        result[rel] = createHash("sha256").update(content).digest("hex");
      }
    }
  }
  await walk(rootDir, "");
  return result;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Milestone 6: Reports agreement, XSS escaping & zero-call export", () => {
  it("keeps review.json, review.md, and review.html in exact agreement on counts, severities, anchors, and incomplete coverage", async () => {
    const repoDir = await createSyntheticRepo({ withExcludedLockfile: true });
    const { adapter } = makeInMemoryAdapter(makeStandardFindingHandler({ severity: "high" }));

    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      versions: { model: "test-model", provider: "test-provider" },
    });

    const jsonReport = ReviewReportSchema.parse(
      JSON.parse(await readFile(outcome.reportPath, "utf8")),
    );
    const mdContent = await readFile(outcome.markdownPath, "utf8");
    const htmlContent = await readFile(outcome.htmlPath, "utf8");

    expect(jsonReport.comments).toHaveLength(1);
    const finding = jsonReport.comments[0]!;
    expect(finding.severity).toBe("high");
    expect(finding.anchorId).toBeTruthy();
    expect(finding.location).toBeTruthy();

    // 1. Agreement on counts & severities across JSON, MD, and HTML
    expect(mdContent).toContain("**Accepted Findings:** 1 (1 inline, 0 summary)");
    expect(mdContent).toContain("**By Severity:** critical=0, high=1, medium=0, low=0");
    expect(mdContent).toContain(`#### ${finding.id} [HIGH]`);
    expect(mdContent).toContain(`\`${finding.anchorId}\``);
    expect(mdContent).toContain(
      `${finding.location!.newPath}:${finding.location!.startLine} (${finding.location!.side})`,
    );

    expect(htmlContent).toContain('data-total-comments="1"');
    expect(htmlContent).toContain('data-count-critical="0"');
    expect(htmlContent).toContain('data-count-high="1"');
    expect(htmlContent).toContain('data-count-medium="0"');
    expect(htmlContent).toContain('data-count-low="0"');

    const findingCardMatches = htmlContent.match(/class="finding-card /g) ?? [];
    expect(findingCardMatches).toHaveLength(jsonReport.comments.length);
    expect(htmlContent).toContain(`data-finding-id="${finding.id}"`);
    expect(htmlContent).toContain(`data-severity="${finding.severity}"`);
    expect(htmlContent).toContain(`data-anchor-id="${finding.anchorId}"`);
    expect(htmlContent).toContain(`data-start-line="${finding.location!.startLine}"`);
    expect(htmlContent).toContain(`data-side="${finding.location!.side}"`);

    // 2. Incomplete-coverage banner present in both MD and HTML because package-lock.json was excluded
    expect(outcome.coverage.counts.excluded).toBe(1);
    expect(mdContent).toContain("## Incomplete Coverage Notice");
    expect(mdContent).toContain("lockfile=1");
    expect(htmlContent).toContain('data-incomplete-coverage="true"');
    expect(htmlContent).toContain("Incomplete Coverage Notice");
    expect(htmlContent).toContain("lockfile=1");

    // 3. Standalone offline HTML checks (no external CDN/script/link tags, has sidebar, filters, fix prompt)
    expect(htmlContent).not.toMatch(/<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i);
    expect(htmlContent).toContain('<nav class="sidebar"');
    expect(htmlContent).toContain('class="sev-filter" value="critical"');
    expect(htmlContent).toContain('class="sev-filter" value="high"');
    expect(htmlContent).toContain('class="sev-filter" value="medium"');
    expect(htmlContent).toContain('class="sev-filter" value="low"');
    expect(htmlContent).toContain('class="evidence-link"');
    expect(htmlContent).toContain('class="fix-prompt"');
    expect(htmlContent).toContain(jsonReport.snapshot.id);
    expect(htmlContent).toContain("Suggested regression check:");
  });

  it("strictly escapes malicious HTML/JS markup in diff lines, titles, bodies, suggestions, evidence, and filenames", () => {
    const xssPayload = `<script>alert('xss')</script><img src=x onerror="alert(2)">`;
    const evilFilename = `src/evil"><svg onload=alert(3)>.ts`;

    const candidate: Candidate = {
      id: "C001",
      fingerprint: "xss-test",
      title: `Title with ${xssPayload}`,
      severity: "critical",
      anchorId: "A001",
      location: {
        oldPath: evilFilename,
        newPath: evilFilename,
        side: "RIGHT",
        startLine: 2,
        endLine: 2,
      },
      body: `Body with ${xssPayload}`,
      suggestion: `Fix with ${xssPayload}`,
      evidence: [
        {
          revision: "target",
          path: evilFilename,
          line: 2,
          snippet: `const s = "${xssPayload}";`,
        },
      ],
      originatingTaskIds: ["inv-1"],
    };

    const report: ReviewReport = {
      schemaVersion: SCHEMA_VERSION,
      runId: "rev-xss-test",
      snapshot: {
        kind: "working",
        id: "working-abc123",
        baseRef: "HEAD",
        targetRef: "WORKING",
        localEditsExcluded: false,
        changedFiles: [evilFilename],
        fileHashes: {},
      },
      status: "complete",
      comments: [
        {
          id: "F001",
          fingerprint: "xss-test",
          kind: "inline",
          anchorId: "A001",
          location: candidate.location,
          severity: "critical",
          body: candidate.body,
          evidence: candidate.evidence,
          decision: "accepted",
          suggestion: candidate.suggestion,
        },
      ],
      preExisting: [],
      candidates: [candidate],
      decisions: [],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        costTotal: 0,
      },
      timing: {
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
        durationMs: 1000,
      },
      errors: [],
    };

    const diff: ParsedDiff = {
      files: [
        {
          status: "modified",
          oldPath: evilFilename,
          newPath: evilFilename,
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [
            {
              id: "H001",
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 2,
              header: "@@ -1,1 +1,2 @@",
              anchorIds: ["A001"],
            },
          ],
        },
      ],
      anchors: [
        {
          id: "A001",
          hunkId: "H001",
          oldPath: evilFilename,
          newPath: evilFilename,
          oldLine: null,
          newLine: 2,
          side: "RIGHT",
          kind: "add",
          contentHash: "deadbeef",
        },
      ],
      diffText: [
        `diff --git a/${evilFilename} b/${evilFilename}`,
        `--- a/${evilFilename}`,
        `+++ b/${evilFilename}`,
        "@@ -1,1 +1,2 @@",
        " const ok = 1;",
        `+const dangerous = "${xssPayload}";`,
      ].join("\n"),
    };

    const html = renderHtmlReport({ report, diff });

    // Must NOT contain any raw executable payload tags
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain("<img src=x onerror=");
    expect(html).not.toContain("<svg onload=");

    // Must contain strictly escaped text
    expect(html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
    expect(html).toContain("&lt;svg onload=alert(3)&gt;");
  });

  it("regenerates review.md and review.html from saved review.json with ZERO model calls via exportRunArtifacts", async () => {
    const repoDir = await createSyntheticRepo();
    const { adapter, calls } = makeInMemoryAdapter(makeStandardFindingHandler());

    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });
    const callsAfterReview = calls.length;
    expect(callsAfterReview).toBeGreaterThan(0);

    const originalMd = await readFile(outcome.markdownPath, "utf8");
    const originalHtml = await readFile(outcome.htmlPath, "utf8");

    await unlink(outcome.markdownPath);
    await unlink(outcome.htmlPath);

    const exported = await exportRunArtifacts(outcome.runDir, { format: "all" });
    expect(calls.length).toBe(callsAfterReview); // ZERO additional model/worker calls
    expect(exported.markdownPath).toBe(outcome.markdownPath);
    expect(exported.htmlPath).toBe(outcome.htmlPath);

    expect(await readFile(outcome.markdownPath, "utf8")).toBe(originalMd);
    expect(await readFile(outcome.htmlPath, "utf8")).toBe(originalHtml);

    // Also verify md-only and html-only formatting options
    const mdOnly = await exportRunArtifacts(outcome.runDir, { format: "md" });
    expect(mdOnly.markdownPath).toBe(outcome.markdownPath);
    expect(mdOnly.htmlPath).toBeUndefined();

    const htmlOnly = await exportRunArtifacts(outcome.runDir, { format: "html" });
    expect(htmlOnly.htmlPath).toBe(outcome.htmlPath);
    expect(htmlOnly.markdownPath).toBeUndefined();
  });
});

describe("Milestone 6: Resume, Reverify & Orphan Reconciliation", () => {
  it("resumes an incomplete run by rerunning ONLY failed/missing tasks and reusing accepted tasks", async () => {
    const repoDir = await createSyntheticRepo();

    // First run: fail the second investigator task (regression lens) so 1 investigator succeeds and 1 fails
    let failedTaskId: string | null = null;
    const firstRun = makeInMemoryAdapter((task) => {
      if (task.role === "investigator" && task.taskId.includes("regression")) {
        failedTaskId = task.taskId;
        return {
          status: "failed",
          exitCode: 1,
          error: "Simulated transient investigator crash",
        };
      }
      return makeStandardFindingHandler()(task);
    });

    const initialOutcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: firstRun.adapter,
      versions: { model: "m6-model", provider: "m6-provider" },
    });

    expect(failedTaskId).toBeTruthy();
    expect(initialOutcome.report.status).toBe("incomplete");

    // Resume with healthy adapter: should rerun ONLY the failed investigator task
    // and reuse the already-accepted correctness investigator + both already-accepted validators!
    const resumeRun = makeInMemoryAdapter(makeStandardFindingHandler());
    const resumed = await resumeLocalReview({
      runDir: initialOutcome.runDir,
      adapter: resumeRun.adapter,
      versions: { model: "m6-model", provider: "m6-provider" },
    });

    expect(resumed.report.status).toBe("complete");
    expect(resumed.manifest.status).toBe("complete");
    expect(resumed.reusedTaskIds.length).toBeGreaterThanOrEqual(3);
    expect(resumeRun.calls.map((c) => c.taskId)).toEqual([failedTaskId]);

    // Verify all 3 report artifacts exist and agree after resume
    const resumedReport = ReviewReportSchema.parse(
      JSON.parse(await readFile(resumed.reportPath, "utf8")),
    );
    const resumedMd = await readFile(resumed.markdownPath, "utf8");
    const resumedHtml = await readFile(resumed.htmlPath, "utf8");
    expect(resumedReport.status).toBe("complete");
    expect(resumedMd).toContain("**Status:** `complete`");
    expect(resumedHtml).toContain('data-status="complete"');
  });

  it("rejects resume when snapshot ID, effective version, or frozen snapshot files mismatch", async () => {
    const repoDir = await createSyntheticRepo();
    const { adapter } = makeInMemoryAdapter(makeStandardFindingHandler());
    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      versions: { model: "model-v1", provider: "provider-a" },
    });

    const resumeCheck = makeInMemoryAdapter(makeStandardFindingHandler());

    // 1. Snapshot ID mismatch
    await expect(
      resumeLocalReview({
        runDir: outcome.runDir,
        adapter: resumeCheck.adapter,
        expectedSnapshotId: "working-different-id",
      }),
    ).rejects.toThrow(/snapshot ID mismatch/i);

    // 2. Model version mismatch
    await expect(
      resumeLocalReview({
        runDir: outcome.runDir,
        adapter: resumeCheck.adapter,
        versions: { model: "model-v2", provider: "provider-a" },
      }),
    ).rejects.toThrow(/effective version mismatch/i);

    // 3. Policy version mismatch
    await expect(
      resumeLocalReview({
        runDir: outcome.runDir,
        adapter: resumeCheck.adapter,
        versions: { policyVersion: "2.0" },
      }),
    ).rejects.toThrow(/policyVersion/i);

    // 4. Tampered frozen snapshot file hash
    const frozenCustomer = path.join(outcome.runDir, "snapshot", "target", "src", "customer.ts");
    await chmod(frozenCustomer, 0o644);
    await writeFile(frozenCustomer, "// tampered\n", "utf8");
    await expect(
      resumeLocalReview({
        runDir: outcome.runDir,
        adapter: resumeCheck.adapter,
      }),
    ).rejects.toThrow(/Snapshot integrity mismatch/i);

    // Zero worker calls should have been made on any rejected resume
    expect(resumeCheck.calls).toHaveLength(0);
  });

  it("reverifies with ZERO investigator calls, writes a linked run with parentRunId, and leaves sourceRunDir completely unmutated", async () => {
    const repoDir = await createSyntheticRepo();
    const first = makeInMemoryAdapter(makeStandardFindingHandler({ validatorStatus: "confirmed" }));

    const sourceOutcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: first.adapter,
      versions: { model: "orig-model", provider: "orig-provider" },
    });
    expect(sourceOutcome.report.comments).toHaveLength(1);

    // Record exact hashes of every single file in sourceRunDir BEFORE reverify
    const beforeHashes = await snapshotDirectoryHashes(sourceOutcome.runDir);

    // Reverify with fresh validators that reject the claim (proving fresh validation ran!)
    const reverifyAdapter = makeInMemoryAdapter(
      makeStandardFindingHandler({ validatorStatus: "rejected" }),
    );
    const linkedOutcome = await reverifyLocalReview({
      sourceRunDir: sourceOutcome.runDir,
      adapter: reverifyAdapter.adapter,
      versions: { model: "new-validator-model", provider: "new-provider" },
    });

    // 1. ZERO investigator calls
    const investigatorCalls = reverifyAdapter.calls.filter((c) => c.role === "investigator");
    const validatorCalls = reverifyAdapter.calls.filter((c) => c.role !== "investigator");
    expect(investigatorCalls).toHaveLength(0);
    expect(validatorCalls).toHaveLength(2);

    // 2. Linked run metadata & fresh decision
    expect(linkedOutcome.runId).not.toBe(sourceOutcome.runId);
    expect(linkedOutcome.runDir).not.toBe(sourceOutcome.runDir);
    expect(linkedOutcome.manifest.runKind).toBe("reverify");
    expect(linkedOutcome.manifest.parentRunId).toBe(sourceOutcome.runId);
    expect(linkedOutcome.manifest.linkedFromRunId).toBe(sourceOutcome.runId);
    expect(linkedOutcome.report.comments).toHaveLength(0); // rejected in fresh verification
    expect(linkedOutcome.report.decisions[0]?.decision).toBe("suppressed");

    // 3. sourceRunDir is 100% UNMUTATED
    const afterHashes = await snapshotDirectoryHashes(sourceOutcome.runDir);
    expect(afterHashes).toEqual(beforeHashes);
  });

  it("reconciles orphan attempt directories and stale running manifests without corrupting accepted tasks", async () => {
    const repoDir = await createSyntheticRepo();
    const { adapter } = makeInMemoryAdapter(makeStandardFindingHandler());
    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });

    // Record accepted task file contents before simulating crash
    const acceptedDir = path.join(outcome.runDir, "accepted");
    const acceptedFiles = (await readdir(acceptedDir)).sort();
    expect(acceptedFiles.length).toBeGreaterThan(0);
    const acceptedBefore = new Map<string, string>();
    for (const f of acceptedFiles) {
      acceptedBefore.set(f, await readFile(path.join(acceptedDir, f), "utf8"));
    }

    // Simulate a crashed orphan attempt directory and stale "running" manifest
    const orphanAttemptDir = path.join(outcome.runDir, "tasks", "inv-orphan-task", "attempt-1");
    await mkdir(orphanAttemptDir, { recursive: true });
    await writeFile(path.join(orphanAttemptDir, "stderr.log"), "killed mid-run\n", "utf8");

    const staleManifest = {
      ...outcome.manifest,
      status: "running" as const,
      finishedAt: undefined,
    };
    await writeFile(
      outcome.manifestPath,
      `${JSON.stringify(staleManifest, null, 2)}\n`,
      "utf8",
    );

    const reconciled = await reconcileOrphanAttempts(outcome.runDir);
    expect(reconciled.staleManifestDetected).toBe(true);
    expect(reconciled.reconciledOrphans).toHaveLength(1);
    expect(reconciled.reconciledOrphans[0]?.taskId).toBe("inv-orphan-task");
    expect(reconciled.reconciledOrphans[0]?.attempt).toBe(1);

    // Orphan marker file written inside orphan attempt dir
    const markerRaw = await readFile(
      path.join(orphanAttemptDir, "orphan-reconciled.json"),
      "utf8",
    );
    expect(JSON.parse(markerRaw).taskId).toBe("inv-orphan-task");

    // Manifest transitioned cleanly from running -> incomplete
    const updatedManifest = RunManifestSchema.parse(
      JSON.parse(await readFile(outcome.manifestPath, "utf8")),
    );
    expect(updatedManifest.status).toBe("incomplete");
    expect(updatedManifest.reconciledOrphans?.length).toBe(1);

    // Accepted tasks are 100% intact and uncorrupted
    for (const [f, content] of acceptedBefore.entries()) {
      expect(await readFile(path.join(acceptedDir, f), "utf8")).toBe(content);
    }
  });
});

describe("Milestone 6: Coordinator slash commands & run-scoped finding IDs", () => {
  it("parses --output-dir in /review args and registers all Milestone 6 commands", () => {
    const parsed = parseReviewCommandArgs("--base origin/main --output-dir /tmp/out --concurrency 2");
    expect(parsed.error).toBeUndefined();
    expect(parsed.outputDir).toBe("/tmp/out");
    expect(parsed.maxConcurrency).toBe(2);
    expect(parsed.target).toEqual({ kind: "base", baseRef: "origin/main" });

    const missingVal = parseReviewCommandArgs("--output-dir");
    expect(missingVal.error).toContain("Missing value for --output-dir");

    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const fakePi = {
      on: () => {},
      registerCommand: (name: string, def: any) => {
        commands.set(name, def);
      },
    };
    reviewCoordinatorExtension(fakePi as any);

    expect([...commands.keys()].sort()).toEqual([
      "review",
      "review-cancel",
      "review-export",
      "review-list",
      "review-resume",
      "review-show",
      "review-status",
      "review-verify",
      "review-watch",
    ]);
  });

  it("supports /review-list, run-scoped /review-show, zero-call /review-export, /review-verify, and /review-resume with external --output-dir", async () => {
    const repoDir = await createSyntheticRepo();
    const externalOutputRoot = await createTempDir("pi-review-external-out-");

    // Create two distinct runs in externalOutputRoot with different findings both having ID F001
    const run1Adapter = makeInMemoryAdapter(
      makeStandardFindingHandler({
        fingerprint: "finding-alpha",
        title: "Alpha finding in run 1",
        body: "Alpha body unique to run 1",
      }),
    );
    const run1 = await runLocalReview({
      repoRoot: repoDir,
      outputRoot: externalOutputRoot,
      runId: "rev-run-001",
      adapter: run1Adapter.adapter,
    });

    const run2Adapter = makeInMemoryAdapter(
      makeStandardFindingHandler({
        fingerprint: "finding-beta",
        title: "Beta finding in run 2",
        body: "Beta body unique to run 2",
      }),
    );
    const run2 = await runLocalReview({
      repoRoot: repoDir,
      outputRoot: externalOutputRoot,
      runId: "rev-run-002",
      adapter: run2Adapter.adapter,
    });

    // Wire up coordinator extension with a recording mock adapter
    const coordCalls: WorkerTaskInput[] = [];
    const coordAdapter = makeInMemoryAdapter((task) => {
      coordCalls.push(task);
      return makeStandardFindingHandler()(task);
    });

    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const fakePi = {
      on: () => {},
      registerCommand: (name: string, def: any) => {
        commands.set(name, def);
      },
    };
    createReviewCoordinatorExtension({
      createAdapter: () => coordAdapter.adapter,
    })(fakePi as any);

    const notifications: Array<{ msg: string; level: string }> = [];
    const fakeCtx = {
      cwd: repoDir,
      model: { id: "test-model", provider: "test-provider" },
      ui: {
        notify: (msg: string, level: string) => notifications.push({ msg, level }),
        setStatus: () => {},
      },
    };

    // 1. /review-list
    await commands.get("review-list")!.handler(`--output-dir ${externalOutputRoot}`, fakeCtx);
    const listMsg = notifications.at(-1)!.msg;
    expect(listMsg).toContain("rev-run-001");
    expect(listMsg).toContain("rev-run-002");

    // 2. /review-show scopes F001 strictly to the selected --run
    await commands
      .get("review-show")!
      .handler(`F001 --run ${run1.runId} --output-dir ${externalOutputRoot}`, fakeCtx);
    const show1 = notifications.at(-1)!.msg;
    expect(show1).toContain("Alpha body unique to run 1");
    expect(show1).toContain("--- Copyable Fix Prompt ---");
    expect(show1).toContain("Decision Record:");

    await commands
      .get("review-show")!
      .handler(`F001 --run ${run2.runId} --output-dir ${externalOutputRoot}`, fakeCtx);
    const show2 = notifications.at(-1)!.msg;
    expect(show2).toContain("Beta body unique to run 2");
    expect(show2).not.toContain("Alpha body unique to run 1");

    // 3. /review-export incurs ZERO model calls
    await unlink(run1.markdownPath);
    await unlink(run1.htmlPath);
    const callsBeforeExport = coordCalls.length;
    await commands
      .get("review-export")!
      .handler(`--run ${run1.runId} --format all --output-dir ${externalOutputRoot}`, fakeCtx);
    expect(coordCalls.length).toBe(callsBeforeExport);
    expect(notifications.at(-1)!.msg).toContain("0 model calls");
    expect(await readFile(run1.markdownPath, "utf8")).toContain("Alpha body unique to run 1");
    expect(await readFile(run1.htmlPath, "utf8")).toContain("Alpha body unique to run 1");

    // 4. /review-verify runs asynchronously with ZERO investigator calls
    const notifCountBeforeVerify = notifications.length;
    await commands
      .get("review-verify")!
      .handler(`${run1.runId} --output-dir ${externalOutputRoot}`, fakeCtx);

    // Wait for async reverify completion notification
    for (let i = 0; i < 100; i += 1) {
      if (
        notifications
          .slice(notifCountBeforeVerify)
          .some((n) => n.msg.includes(`(reverify of ${run1.runId})`))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const verifyComplete = notifications
      .slice(notifCountBeforeVerify)
      .find((n) => n.msg.includes(`(reverify of ${run1.runId})`));
    expect(verifyComplete).toBeDefined();
    expect(coordCalls.filter((c) => c.role === "investigator")).toHaveLength(0);
    expect(coordCalls.filter((c) => c.role !== "investigator").length).toBeGreaterThanOrEqual(2);

    // 5. /review-resume runs asynchronously and completes an incomplete run
    const incompleteAdapter = makeInMemoryAdapter((task) => {
      if (task.role === "investigator" && task.taskId.includes("regression")) {
        return { status: "failed", exitCode: 1, error: "fail once" };
      }
      return makeStandardFindingHandler()(task);
    });
    const incompleteRun = await runLocalReview({
      repoRoot: repoDir,
      outputRoot: externalOutputRoot,
      runId: "rev-incomplete-001",
      adapter: incompleteAdapter.adapter,
    });
    expect(incompleteRun.report.status).toBe("incomplete");

    const notifCountBeforeResume = notifications.length;
    await commands
      .get("review-resume")!
      .handler(`${incompleteRun.runId} --output-dir ${externalOutputRoot}`, fakeCtx);

    for (let i = 0; i < 100; i += 1) {
      if (
        notifications
          .slice(notifCountBeforeResume)
          .some((n) => n.msg.includes("Reused"))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const resumeComplete = notifications
      .slice(notifCountBeforeResume)
      .find((n) => n.msg.includes("Reused"));
    expect(resumeComplete).toBeDefined();
    expect(resumeComplete!.msg).toContain("complete:");
  });
});

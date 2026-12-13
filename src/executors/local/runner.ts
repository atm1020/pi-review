import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  EXPECTED_WORKER_TOOLS,
  SCHEMA_VERSION,
  type CandidateDecision,
  type ContextPacket,
  type CoverageReport,
  type InvestigatorSubmission,
  type ReviewPlan,
  type ReviewProgressSnapshot,
  type ReviewReport,
  type ReviewTarget,
  type RunManifest,
  type TokenUsage,
  type ValidatorSubmission,
  type WorkerProcessResult,
  type WorkerRole,
  type WorkerTaskInput,
} from "../../contracts/index.js";
import {
  buildContextPacket,
  type ContextBudget,
  type TrustedRule,
} from "../../context/context-builder.js";
import { freezeGitSnapshot } from "../../context/git-snapshot.js";
import {
  extractImportSpecifiers,
  extractSymbolsFromSource,
  hunksToTargetRanges,
  resolveRelativeImport,
  type SemanticReferenceProvider,
} from "../../context/symbol-analysis.js";
import {
  addTokenUsage,
  buildReviewReport,
  classifyChangedFiles,
  decideCandidate,
  deduplicateFindings,
  emptyTokenUsage,
  planReview,
  type FilePlanningEvidence,
  type PlanningLimits,
} from "../../engine/index.js";
import { writeJsonAtomic } from "../../reporters/json-reporter.js";
import { LocalConcurrencyPool } from "./pool.js";
import type { WorkerProcessAdapter } from "./types.js";

export interface LocalReviewRunOptions {
  repoRoot: string;
  outputRoot?: string;
  runId?: string;
  target?: ReviewTarget;
  baseRef?: string;
  maxConcurrency?: number;
  workerTimeoutMs?: number;
  planningLimits?: Partial<PlanningLimits>;
  contextBudget?: Partial<ContextBudget>;
  referenceProvider?: SemanticReferenceProvider;
  trustedRules?: readonly TrustedRule[];
  adapter: WorkerProcessAdapter;
  signal?: AbortSignal;
  onProgress?: (progress: ReviewProgressSnapshot) => void;
}

export interface LocalReviewRunOutcome {
  runId: string;
  runDir: string;
  reportPath: string;
  manifestPath: string;
  coveragePath: string;
  planPath: string;
  report: ReviewReport;
  manifest: RunManifest;
  coverage: CoverageReport;
  plan: ReviewPlan;
  contextPackets: Record<string, ContextPacket>;
  workerResults: WorkerProcessResult[];
}

export function generateRunId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const suffix = randomBytes(3).toString("hex");
  return `rev-${stamp}-${suffix}`;
}

function buildRoleInstructions(role: WorkerRole, lens?: string): string {
  switch (role) {
    case "investigator":
      return `You are an independent code review investigator (lens: ${lens ?? "general"}). Inspect the frozen snapshot using review_context, review_read, and review_search. Submit structured findings via review_submit. Never invent line numbers or unverified claims.`;
    case "evidence_validator":
      return "You are an independent evidence validator. Verify whether the candidate defect is reachable, introduced by this change, and supported by concrete source lines in the frozen snapshot. Submit your verdict via review_submit.";
    case "adversarial_validator":
      return "You are an independent adversarial validator. Actively search for guards, unreachable paths, intentional behavior, or pre-existing conditions that disprove the candidate claim. Submit your verdict via review_submit.";
    case "tie_breaker":
      return "You are an independent tie-breaker validator. Resolve the competing technical claims using verifiable source evidence in the frozen snapshot. Submit your verdict via review_submit.";
  }
}

export async function runLocalReview(
  options: LocalReviewRunOptions,
): Promise<LocalReviewRunOutcome> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const runId = options.runId ?? generateRunId();
  const outputRoot = options.outputRoot ?? path.join(options.repoRoot, ".review", "runs");
  const runDir = path.join(outputRoot, runId);
  const manifestPath = path.join(runDir, "manifest.json");
  const reportPath = path.join(runDir, "review.json");
  const coveragePath = path.join(runDir, "coverage.json");
  const planPath = path.join(runDir, "plan.json");

  await mkdir(runDir, { recursive: true });

  const pool = new LocalConcurrencyPool(options.maxConcurrency ?? 4);
  const activeRoles = new Map<string, WorkerRole>();
  const taskUsage = new Map<string, TokenUsage>();
  const errors: string[] = [];
  const workerResults: WorkerProcessResult[] = [];

  let phase: ReviewProgressSnapshot["phase"] = "freezing";
  let completedTasks = 0;
  let totalTasks = 0;
  let candidatesFound = 0;
  let acceptedComments = 0;

  const computeTotalUsage = (): TokenUsage => {
    let total = emptyTokenUsage();
    for (const u of taskUsage.values()) {
      total = addTokenUsage(total, u);
    }
    return total;
  };

  const emitProgress = () => {
    options.onProgress?.({
      runId,
      phase,
      activeCount: activeRoles.size,
      activeRoles: [...activeRoles.values()],
      completedTasks,
      totalTasks,
      candidatesFound,
      acceptedComments,
      elapsedMs: Date.now() - startedMs,
      usage: computeTotalUsage(),
      errors: [...errors],
    });
  };

  emitProgress();

  const snapshot = await freezeGitSnapshot({
    repoRoot: options.repoRoot,
    runDir,
    target: options.target,
    baseRef: options.baseRef,
  });

  await writeJsonAtomic(path.join(runDir, "diff.json"), {
    files: snapshot.parsedDiff.files,
    anchors: snapshot.parsedDiff.anchors,
  });

  // Read changed non-binary file contents once for coverage header checks & planning evidence
  const changedFileContents = new Map<string, string>();
  for (const entry of snapshot.parsedDiff.files) {
    if (entry.isBinary || entry.isSubmodule) continue;
    const canonicalPath = entry.newPath || entry.oldPath;
    const primaryPath =
      entry.status === "deleted"
        ? path.join(snapshot.baseDir, entry.oldPath)
        : path.join(snapshot.targetDir, canonicalPath);
    try {
      const text = await readFile(primaryPath, "utf8");
      changedFileContents.set(canonicalPath, text);
    } catch {
      // Unreadable or missing in snapshot; skip content inspection
    }
  }

  const coverage = classifyChangedFiles({
    snapshotId: snapshot.info.id,
    parsedDiff: snapshot.parsedDiff,
    fileContents: changedFileContents,
  });
  await writeJsonAtomic(coveragePath, coverage);

  const allFilesSet = new Set(snapshot.allTargetFiles);
  const diffFileByPath = new Map(
    snapshot.parsedDiff.files.map((f) => [f.newPath || f.oldPath, f]),
  );
  const evidenceByFile = new Map<string, FilePlanningEvidence>();

  for (const disp of coverage.files) {
    if (disp.disposition !== "eligible") continue;
    const text = changedFileContents.get(disp.path);
    const diffEntry = diffFileByPath.get(disp.path);
    const symbols =
      text && diffEntry
        ? extractSymbolsFromSource(disp.path, text, hunksToTargetRanges(diffEntry.hunks))
        : [];
    const imports = text
      ? extractImportSpecifiers(text)
          .map((spec) => resolveRelativeImport(disp.path, spec, allFilesSet))
          .filter((resolved): resolved is string => resolved !== null)
      : [];

    evidenceByFile.set(disp.path, {
      path: disp.path,
      changedLines: disp.addedLines + disp.deletedLines,
      symbols,
      contentSample: text ? text.slice(0, 16_000) : undefined,
      imports,
    });
  }

  const plan = planReview({
    coverage,
    evidenceByFile,
    limits: options.planningLimits,
  });
  await writeJsonAtomic(planPath, plan);

  const contextPackets: Record<string, ContextPacket> = {};
  const scheduledBundleIds = new Set(plan.tasks.map((t) => t.bundleId));
  for (const bundle of plan.bundles) {
    if (!scheduledBundleIds.has(bundle.bundleId)) continue;
    const packet = await buildContextPacket({
      bundleId: bundle.bundleId,
      snapshot,
      scopes: bundle.scopes,
      referenceProvider: options.referenceProvider,
      trustedRules: options.trustedRules,
      budget: options.contextBudget,
    });
    contextPackets[bundle.bundleId] = packet;
    await writeJsonAtomic(
      path.join(runDir, "context", `${bundle.bundleId}.json`),
      packet,
    );
  }

  const manifest: RunManifest = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    status: "running",
    repoRoot: options.repoRoot,
    runDir,
    snapshot: snapshot.info,
    startedAt,
    usage: emptyTokenUsage(),
    peakConcurrency: 0,
    errors: [],
  };
  await writeJsonAtomic(manifestPath, manifest);

  const runWorker = async (task: WorkerTaskInput): Promise<WorkerProcessResult> => {
    return pool.run(async () => {
      activeRoles.set(task.taskId, task.role);
      emitProgress();
      try {
        const result = await options.adapter.runTask(task, {
          signal: options.signal,
          timeoutMs: options.workerTimeoutMs,
          onEvent: (ev) => {
            if (ev.type === "usage_update") {
              taskUsage.set(task.taskId, ev.usage);
              emitProgress();
            }
          },
        });
        taskUsage.set(task.taskId, result.usage);
        if (result.error) {
          errors.push(`${task.taskId}: ${result.error}`);
        }
        workerResults.push(result);
        return result;
      } finally {
        activeRoles.delete(task.taskId);
        completedTasks += 1;
        emitProgress();
      }
    }, options.signal);
  };

  const plannedInvestigations = plan.tasks;
  totalTasks = plannedInvestigations.length;

  const investigatorSubmissions: InvestigatorSubmission[] = [];

  if (plannedInvestigations.length > 0 && !options.signal?.aborted) {
    phase = "investigating";
    emitProgress();

    const invTasks: WorkerTaskInput[] = plannedInvestigations.map((plannedTask) => {
      const attemptDir = path.join(runDir, "tasks", plannedTask.taskId, "attempt-1");
      const packet = contextPackets[plannedTask.bundleId];
      return {
        schemaVersion: SCHEMA_VERSION,
        runId,
        taskId: plannedTask.taskId,
        attempt: 1,
        role: "investigator",
        snapshotRoot: snapshot.snapshotRoot,
        attemptDir,
        submissionPath: path.join(attemptDir, "submission.json"),
        startupCheckPath: path.join(attemptDir, "startup-check.json"),
        allowedFiles: snapshot.allTargetFiles,
        expectedTools: [...EXPECTED_WORKER_TOOLS],
        instructions: buildRoleInstructions("investigator", plannedTask.lens),
        contextPacket: {
          lens: plannedTask.lens,
          bundleId: plannedTask.bundleId,
          scopes: plannedTask.scopes,
          routingReasons: plannedTask.routingReasons,
          snapshot: snapshot.info,
          diff: snapshot.diffText,
          anchoredDiff: packet?.anchoredDiff ?? snapshot.parsedDiff.anchoredDiff,
          anchors: packet?.anchors ?? snapshot.parsedDiff.anchors,
          packet,
        },
      };
    });

    const invSettled = await Promise.allSettled(invTasks.map((t) => runWorker(t)));
    for (const outcome of invSettled) {
      if (outcome.status === "fulfilled") {
        const res = outcome.value;
        if (res.status === "succeeded" && res.submission?.kind === "investigation") {
          investigatorSubmissions.push(res.submission);
        }
      } else {
        errors.push(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
      }
    }
  }

  const candidates = deduplicateFindings(investigatorSubmissions);
  candidatesFound = candidates.length;
  await writeJsonAtomic(path.join(runDir, "candidates.json"), candidates);

  const verdictsByCandidate = new Map<string, ValidatorSubmission[]>();

  if (candidates.length > 0 && !options.signal?.aborted) {
    phase = "validating";
    const validatorRoles: Array<"evidence_validator" | "adversarial_validator"> = [
      "evidence_validator",
      "adversarial_validator",
    ];
    totalTasks += candidates.length * validatorRoles.length;
    emitProgress();

    const valTasks: WorkerTaskInput[] = [];
    for (const candidate of candidates) {
      verdictsByCandidate.set(candidate.id, []);
      for (const role of validatorRoles) {
        const suffix = role === "evidence_validator" ? "evidence" : "adversarial";
        const taskId = `val-${candidate.id}-${suffix}`;
        const attemptDir = path.join(runDir, "tasks", taskId, "attempt-1");
        valTasks.push({
          schemaVersion: SCHEMA_VERSION,
          runId,
          taskId,
          attempt: 1,
          role,
          snapshotRoot: snapshot.snapshotRoot,
          attemptDir,
          submissionPath: path.join(attemptDir, "submission.json"),
          startupCheckPath: path.join(attemptDir, "startup-check.json"),
          allowedFiles: snapshot.allTargetFiles,
          expectedTools: [...EXPECTED_WORKER_TOOLS],
          instructions: buildRoleInstructions(role),
          contextPacket: {
            snapshot: snapshot.info,
            diff: snapshot.diffText,
            anchoredDiff: snapshot.parsedDiff.anchoredDiff,
            anchors: snapshot.parsedDiff.anchors,
            candidate,
          },
          candidate,
        });
      }
    }

    const valSettled = await Promise.allSettled(valTasks.map((t) => runWorker(t)));
    for (const outcome of valSettled) {
      if (outcome.status === "fulfilled") {
        const res = outcome.value;
        if (res.status === "succeeded" && res.submission?.kind === "validation") {
          const list = verdictsByCandidate.get(res.submission.candidateId) ?? [];
          list.push(res.submission);
          verdictsByCandidate.set(res.submission.candidateId, list);
        }
      } else {
        errors.push(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
      }
    }
  }

  phase = "deciding";
  emitProgress();

  const decisions: CandidateDecision[] = candidates.map((candidate) =>
    decideCandidate(candidate.id, verdictsByCandidate.get(candidate.id) ?? []),
  );
  await writeJsonAtomic(path.join(runDir, "decisions.json"), decisions);

  const finishedMs = Date.now();
  const finishedAt = new Date(finishedMs).toISOString();
  const totalUsage = computeTotalUsage();

  let finalStatus: ReviewReport["status"];
  if (options.signal?.aborted) {
    finalStatus = "canceled";
    phase = "canceled";
  } else if (errors.length > 0) {
    finalStatus = "incomplete";
    phase = "complete";
  } else {
    finalStatus = "complete";
    phase = "complete";
  }

  const report = buildReviewReport({
    runId,
    snapshot: snapshot.info,
    status: finalStatus,
    candidates,
    decisions,
    anchorById: snapshot.parsedDiff.anchorById,
    usage: totalUsage,
    startedAt,
    finishedAt,
    durationMs: finishedMs - startedMs,
    errors,
  });

  acceptedComments = report.comments.length;

  const finalManifest: RunManifest = {
    ...manifest,
    status: finalStatus,
    finishedAt,
    usage: totalUsage,
    peakConcurrency: pool.peakConcurrency,
    errors,
  };

  await writeJsonAtomic(reportPath, report);
  await writeJsonAtomic(manifestPath, finalManifest);
  emitProgress();

  return {
    runId,
    runDir,
    reportPath,
    manifestPath,
    coveragePath,
    planPath,
    report,
    manifest: finalManifest,
    coverage,
    plan,
    contextPackets,
    workerResults,
  };
}

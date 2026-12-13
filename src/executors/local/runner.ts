import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_PILOT_CEILINGS,
  EXPECTED_WORKER_TOOLS,
  SCHEMA_VERSION,
  type Candidate,
  type CandidateDecision,
  type ContextPacket,
  type CoverageReport,
  type InvestigatorSubmission,
  type PilotCeilings,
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
import { TrustedResultAcceptor } from "./acceptance.js";
import { LocalConcurrencyPool, PoolCeilingError } from "./pool.js";
import type { WorkerProcessAdapter } from "./types.js";

export interface LocalReviewRunOptions {
  repoRoot: string;
  outputRoot?: string;
  runId?: string;
  target?: ReviewTarget;
  baseRef?: string;
  maxConcurrency?: number;
  workerTimeoutMs?: number;
  ceilings?: Partial<PilotCeilings>;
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
      return `You are an independent code review investigator (lens: ${lens ?? "general"}). Inspect the frozen snapshot using review_context, review_read, and review_search. Submit structured findings via review_submit (including symbol, trigger, effect, valid anchorId, and verified evidence lines). Never invent line numbers or unverified claims.`;
    case "evidence_validator":
      return "You are an independent evidence validator. Verify whether the candidate defect is reachable, introduced by this change, and supported by concrete source lines in the frozen snapshot. Submit your verdict via review_submit.";
    case "adversarial_validator":
      return "You are an independent adversarial validator. Actively search for guards, unreachable paths, intentional behavior, or pre-existing conditions that disprove the candidate claim. Submit your verdict via review_submit.";
    case "tie_breaker":
      return "You are an independent tie-breaker validator. Resolve the competing technical claims using verifiable source evidence in the frozen snapshot. Submit your verdict via review_submit.";
  }
}

function resolveCeilings(options: LocalReviewRunOptions): PilotCeilings {
  return {
    maxConcurrency:
      options.maxConcurrency ??
      options.ceilings?.maxConcurrency ??
      DEFAULT_PILOT_CEILINGS.maxConcurrency,
    maxDiscoveryTasks:
      options.ceilings?.maxDiscoveryTasks ??
      options.planningLimits?.maxDiscoveryTasks ??
      DEFAULT_PILOT_CEILINGS.maxDiscoveryTasks,
    maxValidationLaunches:
      options.ceilings?.maxValidationLaunches ??
      DEFAULT_PILOT_CEILINGS.maxValidationLaunches,
    runTimeoutMs:
      options.ceilings?.runTimeoutMs ?? DEFAULT_PILOT_CEILINGS.runTimeoutMs,
    maxTotalTokens: options.ceilings?.maxTotalTokens,
    maxCostTotal: options.ceilings?.maxCostTotal,
    maxTaskRetries:
      options.ceilings?.maxTaskRetries ?? DEFAULT_PILOT_CEILINGS.maxTaskRetries,
  };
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

  const ceilings = resolveCeilings(options);
  const pool = new LocalConcurrencyPool({
    maxConcurrency: ceilings.maxConcurrency,
    maxDiscoveryTasks: ceilings.maxDiscoveryTasks,
    maxValidationLaunches: ceilings.maxValidationLaunches,
    maxTotalTokens: ceilings.maxTotalTokens,
    maxCostTotal: ceilings.maxCostTotal,
  });

  // Combine external AbortSignal with the pilot run timeout ceiling.
  const runController = new AbortController();
  let runTimedOut = false;
  const onExternalAbort = () => {
    runController.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      runController.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const activeRoles = new Map<string, WorkerRole>();
  const attemptUsage = new Map<string, TokenUsage>();
  const errors: string[] = [];
  const workerResults: WorkerProcessResult[] = [];

  const runTimeoutTimer = setTimeout(() => {
    if (!runController.signal.aborted) {
      runTimedOut = true;
      errors.push(`Run timed out after ${ceilings.runTimeoutMs}ms`);
      runController.abort();
    }
  }, ceilings.runTimeoutMs);
  runTimeoutTimer.unref();

  let phase: ReviewProgressSnapshot["phase"] = "freezing";
  let completedTasks = 0;
  let totalTasks = 0;
  let candidatesFound = 0;
  let acceptedComments = 0;

  const computeTotalUsage = (): TokenUsage => {
    let total = emptyTokenUsage();
    for (const u of attemptUsage.values()) {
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

  try {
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
      limits: {
        maxDiscoveryTasks: ceilings.maxDiscoveryTasks,
        ...options.planningLimits,
      },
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
      ceilings,
      launchCounts: pool.launchCounts,
      errors: [],
    };
    await writeJsonAtomic(manifestPath, manifest);

    const acceptor = new TrustedResultAcceptor({
      runId,
      runDir,
      snapshot,
    });

    const executeSingleAttempt = async (
      task: WorkerTaskInput,
    ): Promise<WorkerProcessResult> => {
      const attemptKey = `${task.taskId}#${task.attempt}`;
      acceptor.registerAttempt(task.taskId, task.attempt);
      activeRoles.set(attemptKey, task.role);
      emitProgress();

      try {
        const result = await options.adapter.runTask(task, {
          signal: runController.signal,
          timeoutMs: options.workerTimeoutMs,
          onEvent: (ev) => {
            if (ev.type === "usage_update") {
              attemptUsage.set(attemptKey, ev.usage);
              pool.setAttemptUsage(attemptKey, ev.usage);
              emitProgress();
            }
          },
        });
        attemptUsage.set(attemptKey, result.usage);
        pool.setAttemptUsage(attemptKey, result.usage);

        let finalResult: WorkerProcessResult = result;

        if (result.status === "succeeded" && result.submission) {
          const acceptance = await acceptor.verifyAndAccept(
            task,
            result.submission,
            {
              aborted: runController.signal.aborted,
              timedOut: runTimedOut,
            },
          );
          if (!acceptance.accepted) {
            finalResult = {
              ...result,
              status: "invalid_submission",
              submission: undefined,
              error: acceptance.reason,
            };
            await writeJsonAtomic(
              path.join(task.attemptDir, "verification-error.json"),
              {
                taskId: task.taskId,
                attempt: task.attempt,
                rejectionKind: acceptance.rejectionKind,
                reason: acceptance.reason,
                timestamp: new Date().toISOString(),
              },
            ).catch(() => undefined);
          }
        }

        if (finalResult.error) {
          errors.push(`${task.taskId} (attempt ${task.attempt}): ${finalResult.error}`);
        }
        workerResults.push(finalResult);
        return finalResult;
      } finally {
        activeRoles.delete(attemptKey);
        emitProgress();
      }
    };

    const runPooledTaskWithRetries = async (
      makeTask: (attempt: number) => WorkerTaskInput,
      role: WorkerRole,
    ): Promise<WorkerProcessResult | null> => {
      const maxAttempts = 1 + ceilings.maxTaskRetries;
      let lastResult: WorkerProcessResult | null = null;
      const baseTask = makeTask(1);

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (runController.signal.aborted) {
            break;
          }
          const task = attempt === 1 ? baseTask : makeTask(attempt);
          try {
            lastResult = await pool.runForRole(
              role,
              () => executeSingleAttempt(task),
              runController.signal,
            );
          } catch (err) {
            if (err instanceof PoolCeilingError) {
              errors.push(`${task.taskId} (attempt ${attempt}): ${err.message}`);
            } else {
              errors.push(
                `${task.taskId} (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            break;
          }

          if (lastResult.status === "succeeded" || lastResult.status === "aborted") {
            break;
          }
        }
        return lastResult;
      } finally {
        acceptor.closeTask(baseTask.taskId);
        completedTasks += 1;
        emitProgress();
      }
    };

    const makeInvestigationTask = (
      plannedTask: ReviewPlan["tasks"][number],
      attempt: number,
    ): WorkerTaskInput => {
      const attemptDir = path.join(
        runDir,
        "tasks",
        plannedTask.taskId,
        `attempt-${attempt}`,
      );
      const packet = contextPackets[plannedTask.bundleId];
      return {
        schemaVersion: SCHEMA_VERSION,
        runId,
        taskId: plannedTask.taskId,
        attempt,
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
    };

    const makeValidationTask = (
      candidate: Candidate,
      role: "evidence_validator" | "adversarial_validator" | "tie_breaker",
      attempt: number,
    ): WorkerTaskInput => {
      const suffix =
        role === "evidence_validator"
          ? "evidence"
          : role === "adversarial_validator"
            ? "adversarial"
            : "tie-breaker";
      const taskId = `val-${candidate.id}-${suffix}`;
      const attemptDir = path.join(runDir, "tasks", taskId, `attempt-${attempt}`);
      return {
        schemaVersion: SCHEMA_VERSION,
        runId,
        taskId,
        attempt,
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
      };
    };

    const plannedInvestigations = plan.tasks;
    totalTasks = plannedInvestigations.length;

    const investigatorSubmissions: InvestigatorSubmission[] = [];

    if (plannedInvestigations.length > 0 && !runController.signal.aborted) {
      phase = "investigating";
      emitProgress();

      const invSettled = await Promise.allSettled(
        plannedInvestigations.map((plannedTask) =>
          runPooledTaskWithRetries(
            (attempt) => makeInvestigationTask(plannedTask, attempt),
            "investigator",
          ),
        ),
      );

      for (const outcome of invSettled) {
        if (outcome.status === "fulfilled") {
          const res = outcome.value;
          if (res && res.status === "succeeded" && res.submission?.kind === "investigation") {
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

    if (candidates.length > 0 && !runController.signal.aborted) {
      phase = "validating";
      totalTasks += candidates.length * 2;
      emitProgress();

      const retryValidatorIfNeeded = async (
        candidate: Candidate,
        role: "evidence_validator" | "adversarial_validator",
        initialResult: WorkerProcessResult | null,
      ): Promise<WorkerProcessResult | null> => {
        const taskId = makeValidationTask(candidate, role, 1).taskId;
        let current = initialResult;
        try {
          for (
            let attempt = 2;
            attempt <= 1 + ceilings.maxTaskRetries;
            attempt += 1
          ) {
            if (
              runController.signal.aborted ||
              current?.status === "succeeded" ||
              current?.status === "aborted"
            ) {
              break;
            }
            const retryTask = makeValidationTask(candidate, role, attempt);
            try {
              current = await pool.runForRole(
                role,
                () => executeSingleAttempt(retryTask),
                runController.signal,
              );
            } catch (err) {
              errors.push(
                `${retryTask.taskId} (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`,
              );
              break;
            }
          }
          return current;
        } finally {
          acceptor.closeTask(taskId);
          completedTasks += 1;
          emitProgress();
        }
      };

      const runCandidateValidationPair = async (
        candidate: Candidate,
      ): Promise<void> => {
        verdictsByCandidate.set(candidate.id, []);
        const evidenceTask = makeValidationTask(candidate, "evidence_validator", 1);
        const adversarialTask = makeValidationTask(
          candidate,
          "adversarial_validator",
          1,
        );

        let pairResults: [
          PromiseSettledResult<WorkerProcessResult>,
          PromiseSettledResult<WorkerProcessResult>,
        ];
        try {
          pairResults = await pool.runValidationPair(
            () => executeSingleAttempt(evidenceTask),
            () => executeSingleAttempt(adversarialTask),
            { signal: runController.signal },
          );
        } catch (err) {
          errors.push(
            `val-${candidate.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          acceptor.closeTask(evidenceTask.taskId);
          acceptor.closeTask(adversarialTask.taskId);
          completedTasks += 2;
          emitProgress();
          return;
        }

        const [evSettled, advSettled] = pairResults;
        const evInitial = evSettled.status === "fulfilled" ? evSettled.value : null;
        if (evSettled.status === "rejected") {
          errors.push(
            `${evidenceTask.taskId}: ${evSettled.reason instanceof Error ? evSettled.reason.message : String(evSettled.reason)}`,
          );
        }

        const advInitial =
          advSettled.status === "fulfilled" ? advSettled.value : null;
        if (advSettled.status === "rejected") {
          errors.push(
            `${adversarialTask.taskId}: ${advSettled.reason instanceof Error ? advSettled.reason.message : String(advSettled.reason)}`,
          );
        }

        const [evFinal, advFinal] = await Promise.all([
          retryValidatorIfNeeded(candidate, "evidence_validator", evInitial),
          retryValidatorIfNeeded(candidate, "adversarial_validator", advInitial),
        ]);

        const list = verdictsByCandidate.get(candidate.id) ?? [];
        for (const res of [evFinal, advFinal]) {
          if (res && res.status === "succeeded" && res.submission?.kind === "validation") {
            list.push(res.submission);
          }
        }
        verdictsByCandidate.set(candidate.id, list);
      };

      await Promise.allSettled(
        candidates.map((candidate) => runCandidateValidationPair(candidate)),
      );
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
    } else if (runTimedOut || errors.length > 0) {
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
      ceilings,
      launchCounts: pool.launchCounts,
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
  } finally {
    clearTimeout(runTimeoutTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

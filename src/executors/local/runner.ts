import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PILOT_CEILINGS,
  ENGINE_VERSION,
  EXPECTED_WORKER_TOOLS,
  POLICY_VERSION,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  type Candidate,
  type CandidateDecision,
  type CandidateVerdictsRecord,
  type ContextPacket,
  type CoverageReport,
  type EffectiveVersions,
  type InvestigatorSubmission,
  type PilotCeilings,
  type ReviewPlan,
  type ReviewProgressSnapshot,
  type ReviewReport,
  type ReviewTarget,
  type RunManifest,
  type TieBreakerCompetingClaim,
  type TokenUsage,
  type ValidatorFailureRecord,
  type ValidatorSubmission,
  type VerdictsArtifact,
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
  buildTieBreakerClaims,
  buildWorkerInstructions,
  buildWorkerSystemPrompt,
  classifyChangedFiles,
  decideCandidate,
  deduplicateFindings,
  emptyTokenUsage,
  planReview,
  resolveBuiltInRules,
  type FilePlanningEvidence,
  type PlanningLimits,
} from "../../engine/index.js";
import {
  renderHtmlReport,
  renderMarkdownReport,
  writeJsonAtomic,
  writeTextAtomic,
} from "../../reporters/index.js";
import { TrustedResultAcceptor } from "./acceptance.js";
import { LocalConcurrencyPool, PoolCeilingError } from "./pool.js";
import type { WorkerProcessAdapter, WorkerStreamEvent } from "./types.js";

export interface LocalReviewRunOptions {
  repoRoot: string;
  outputRoot?: string;
  runId?: string;
  target?: ReviewTarget;
  baseRef?: string;
  versions?: Partial<EffectiveVersions>;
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
  onWorkerEvent?: (event: WorkerStreamEvent) => void;
}

export interface LocalReviewRunOutcome {
  runId: string;
  runDir: string;
  reportPath: string;
  markdownPath: string;
  htmlPath: string;
  manifestPath: string;
  coveragePath: string;
  planPath: string;
  verdictsPath: string;
  decisionsPath: string;
  report: ReviewReport;
  manifest: RunManifest;
  coverage: CoverageReport;
  plan: ReviewPlan;
  contextPackets: Record<string, ContextPacket>;
  workerResults: WorkerProcessResult[];
}

export function resolveEffectiveVersions(
  versions?: Partial<EffectiveVersions>,
): EffectiveVersions {
  return {
    engineVersion: versions?.engineVersion ?? ENGINE_VERSION,
    policyVersion: versions?.policyVersion ?? POLICY_VERSION,
    promptVersion: versions?.promptVersion ?? PROMPT_VERSION,
    ...(versions?.model ? { model: versions.model } : {}),
    ...(versions?.provider ? { provider: versions.provider } : {}),
  };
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
  return buildWorkerInstructions(
    role,
    lens as
      | "correctness"
      | "regression"
      | "data_integrity"
      | "api_compatibility"
      | undefined,
  );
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
  const markdownPath = path.join(runDir, "review.md");
  const htmlPath = path.join(runDir, "review.html");
  const coveragePath = path.join(runDir, "coverage.json");
  const planPath = path.join(runDir, "plan.json");
  const verdictsPath = path.join(runDir, "verdicts.json");
  const decisionsPath = path.join(runDir, "decisions.json");
  const effectiveVersions = resolveEffectiveVersions(options.versions);
  const resolvedTarget: ReviewTarget =
    options.target ??
    (options.baseRef ? { kind: "base", baseRef: options.baseRef } : { kind: "working" });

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
      diffText: snapshot.diffText,
      anchoredDiff: snapshot.parsedDiff.anchoredDiff,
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

    // Load optional repository REVIEW.md (or .review/REVIEW.md) as team steering rules
    const repoSteeringRules: TrustedRule[] = [];
    for (const candidateRelPath of ["REVIEW.md", ".review/REVIEW.md"]) {
      try {
        const rawReviewMd = await readFile(
          path.join(snapshot.targetDir, candidateRelPath),
          "utf8",
        );
        const trimmed = rawReviewMd.trim();
        if (trimmed.length > 0) {
          repoSteeringRules.push({
            id: `repo-${candidateRelPath.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
            title: `Repository steering (${candidateRelPath})`,
            content:
              trimmed.length > 6000
                ? `${trimmed.slice(0, 6000)}\n...[truncated]`
                : trimmed,
          });
          break;
        }
      } catch {
        // Optional
      }
    }

    const contextPackets: Record<string, ContextPacket> = {};
    const scheduledBundleIds = new Set(plan.tasks.map((t) => t.bundleId));
    for (const bundle of plan.bundles) {
      if (!scheduledBundleIds.has(bundle.bundleId)) continue;
      const packet = await buildContextPacket({
        bundleId: bundle.bundleId,
        snapshot,
        scopes: bundle.scopes,
        referenceProvider: options.referenceProvider,
        trustedRules: resolveBuiltInRules(bundle.scopes, {
          extraTrustedRules: [...repoSteeringRules, ...(options.trustedRules ?? [])],
        }),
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
      runKind: "review",
      repoRoot: options.repoRoot,
      runDir,
      target: resolvedTarget,
      snapshot: snapshot.info,
      versions: effectiveVersions,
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
            options.onWorkerEvent?.(ev);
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
      const { fileHashes: _omitHashes, ...compactSnapshotInfo } = snapshot.info;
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
        systemPrompt: buildWorkerSystemPrompt("investigator", plannedTask.lens),
        instructions: buildRoleInstructions("investigator", plannedTask.lens),
        contextPacket: {
          lens: plannedTask.lens,
          bundleId: plannedTask.bundleId,
          scopes: plannedTask.scopes,
          routingReasons: plannedTask.routingReasons,
          snapshot: compactSnapshotInfo,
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
      competingClaims?: readonly TieBreakerCompetingClaim[],
    ): WorkerTaskInput => {
      const suffix =
        role === "evidence_validator"
          ? "evidence"
          : role === "adversarial_validator"
            ? "adversarial"
            : "tie-breaker";
      const taskId = `val-${candidate.id}-${suffix}`;
      const attemptDir = path.join(runDir, "tasks", taskId, `attempt-${attempt}`);
      const { fileHashes: _omitHashes, ...compactSnapshotInfo } = snapshot.info;
      const contextPacket: Record<string, unknown> = {
        snapshot: compactSnapshotInfo,
        anchoredDiff: snapshot.parsedDiff.anchoredDiff,
        anchors: snapshot.parsedDiff.anchors,
        candidate,
      };
      if (role === "tie_breaker" && competingClaims) {
        contextPacket.competingClaims = competingClaims;
      }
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
        systemPrompt: buildWorkerSystemPrompt(role),
        instructions: buildRoleInstructions(role),
        contextPacket,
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
    const failuresByCandidate = new Map<string, ValidatorFailureRecord[]>();
    const tieBreakerBudgetExhaustedByCandidate = new Set<string>();

    const recordFailure = (
      candidateId: string,
      failure: ValidatorFailureRecord,
    ): void => {
      const list = failuresByCandidate.get(candidateId) ?? [];
      list.push(failure);
      failuresByCandidate.set(candidateId, list);
    };

    const isBudgetCeilingError = (err: unknown): err is PoolCeilingError =>
      err instanceof PoolCeilingError &&
      (err.code === "VALIDATION_CEILING_EXCEEDED" ||
        err.code === "TOKEN_BUDGET_EXCEEDED" ||
        err.code === "COST_BUDGET_EXCEEDED");

    const buildFailureFromResult = (
      candidateId: string,
      role: "evidence_validator" | "adversarial_validator" | "tie_breaker",
      taskId: string,
      attempts: number,
      res: WorkerProcessResult | null,
      fallbackError?: string,
    ): ValidatorFailureRecord => {
      if (!res) {
        return {
          candidateId,
          role,
          taskId,
          attempts,
          status: "missing",
          error: fallbackError ?? "Validator produced no result.",
        };
      }
      const status: ValidatorFailureRecord["status"] =
        res.status === "aborted"
          ? "aborted"
          : res.status === "invalid_submission"
            ? "invalid_submission"
            : "failed";
      return {
        candidateId,
        role,
        taskId,
        attempts,
        status,
        error:
          res.error ??
          fallbackError ??
          `Validator exited with status ${res.status} (code=${res.exitCode}).`,
        exitCode: res.exitCode,
        signal: res.signal,
      };
    };

    if (candidates.length > 0 && !runController.signal.aborted) {
      phase = "validating";
      totalTasks += candidates.length * 2;
      emitProgress();

      const retryValidatorIfNeeded = async (
        candidate: Candidate,
        role: "evidence_validator" | "adversarial_validator",
        initialResult: WorkerProcessResult | null,
        initialError?: string,
      ): Promise<{
        result: WorkerProcessResult | null;
        attempts: number;
        error?: string;
      }> => {
        const taskId = makeValidationTask(candidate, role, 1).taskId;
        let current = initialResult;
        let attempts = initialResult ? 1 : 0;
        let lastError = initialError;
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
              attempts = attempt;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              lastError = msg;
              errors.push(`${retryTask.taskId} (attempt ${attempt}): ${msg}`);
              break;
            }
          }
          return { result: current, attempts, error: lastError };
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
        failuresByCandidate.set(candidate.id, []);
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
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`val-${candidate.id}: ${msg}`);
          const failureStatus: ValidatorFailureRecord["status"] =
            isBudgetCeilingError(err)
              ? "budget_exhausted"
              : err instanceof PoolCeilingError && err.code === "ABORTED"
                ? "aborted"
                : "failed";
          recordFailure(candidate.id, {
            candidateId: candidate.id,
            role: "evidence_validator",
            taskId: evidenceTask.taskId,
            attempts: 0,
            status: failureStatus,
            error: msg,
          });
          recordFailure(candidate.id, {
            candidateId: candidate.id,
            role: "adversarial_validator",
            taskId: adversarialTask.taskId,
            attempts: 0,
            status: failureStatus,
            error: msg,
          });
          acceptor.closeTask(evidenceTask.taskId);
          acceptor.closeTask(adversarialTask.taskId);
          completedTasks += 2;
          emitProgress();
          return;
        }

        const [evSettled, advSettled] = pairResults;
        const evInitial = evSettled.status === "fulfilled" ? evSettled.value : null;
        let evInitialError: string | undefined;
        if (evSettled.status === "rejected") {
          evInitialError =
            evSettled.reason instanceof Error
              ? evSettled.reason.message
              : String(evSettled.reason);
          errors.push(`${evidenceTask.taskId}: ${evInitialError}`);
        }

        const advInitial =
          advSettled.status === "fulfilled" ? advSettled.value : null;
        let advInitialError: string | undefined;
        if (advSettled.status === "rejected") {
          advInitialError =
            advSettled.reason instanceof Error
              ? advSettled.reason.message
              : String(advSettled.reason);
          errors.push(`${adversarialTask.taskId}: ${advInitialError}`);
        }

        const [evOutcome, advOutcome] = await Promise.all([
          retryValidatorIfNeeded(
            candidate,
            "evidence_validator",
            evInitial,
            evInitialError,
          ),
          retryValidatorIfNeeded(
            candidate,
            "adversarial_validator",
            advInitial,
            advInitialError,
          ),
        ]);

        const list = verdictsByCandidate.get(candidate.id) ?? [];
        const outcomes: Array<{
          role: "evidence_validator" | "adversarial_validator";
          taskId: string;
          outcome: {
            result: WorkerProcessResult | null;
            attempts: number;
            error?: string;
          };
        }> = [
          {
            role: "evidence_validator",
            taskId: evidenceTask.taskId,
            outcome: evOutcome,
          },
          {
            role: "adversarial_validator",
            taskId: adversarialTask.taskId,
            outcome: advOutcome,
          },
        ];

        for (const item of outcomes) {
          const res = item.outcome.result;
          if (res && res.status === "succeeded" && res.submission?.kind === "validation") {
            list.push(res.submission);
          } else {
            recordFailure(
              candidate.id,
              buildFailureFromResult(
                candidate.id,
                item.role,
                item.taskId,
                item.outcome.attempts,
                res,
                item.outcome.error,
              ),
            );
          }
        }
        verdictsByCandidate.set(candidate.id, list);
      };

      await Promise.allSettled(
        candidates.map((candidate) => runCandidateValidationPair(candidate)),
      );

      // Conditional tie-breaker phase: schedule one fresh tie-breaker for each
      // candidate whose primary pair disagreed (needs_tie_breaker).
      const tieBreakerCandidates = candidates.filter((candidate) => {
        const prelim = decideCandidate(
          candidate.id,
          verdictsByCandidate.get(candidate.id) ?? [],
          { failures: failuresByCandidate.get(candidate.id) ?? [] },
        );
        return prelim.decision === "needs_tie_breaker";
      });

      if (tieBreakerCandidates.length > 0 && !runController.signal.aborted) {
        totalTasks += tieBreakerCandidates.length;
        emitProgress();

        const runTieBreaker = async (candidate: Candidate): Promise<void> => {
          const primaryVerdicts = verdictsByCandidate.get(candidate.id) ?? [];
          const competingClaims = buildTieBreakerClaims(primaryVerdicts);
          const baseTask = makeValidationTask(
            candidate,
            "tie_breaker",
            1,
            competingClaims,
          );
          const maxAttempts = 1 + ceilings.maxTaskRetries;
          let lastResult: WorkerProcessResult | null = null;
          let attemptsMade = 0;
          let lastError: string | undefined;
          let budgetExhaustedBeforeRun = false;

          try {
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              if (runController.signal.aborted) {
                break;
              }
              const task =
                attempt === 1
                  ? baseTask
                  : makeValidationTask(candidate, "tie_breaker", attempt, competingClaims);
              try {
                lastResult = await pool.runForRole(
                  "tie_breaker",
                  () => executeSingleAttempt(task),
                  runController.signal,
                );
                attemptsMade = attempt;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                lastError = msg;
                errors.push(`${task.taskId} (attempt ${attempt}): ${msg}`);
                if (isBudgetCeilingError(err) && attemptsMade === 0) {
                  budgetExhaustedBeforeRun = true;
                  tieBreakerBudgetExhaustedByCandidate.add(candidate.id);
                  recordFailure(candidate.id, {
                    candidateId: candidate.id,
                    role: "tie_breaker",
                    taskId: task.taskId,
                    attempts: 0,
                    status: "budget_exhausted",
                    error: msg,
                  });
                } else if (err instanceof PoolCeilingError && err.code === "ABORTED") {
                  recordFailure(candidate.id, {
                    candidateId: candidate.id,
                    role: "tie_breaker",
                    taskId: task.taskId,
                    attempts: attemptsMade,
                    status: "aborted",
                    error: msg,
                  });
                }
                break;
              }

              if (
                lastResult.status === "succeeded" ||
                lastResult.status === "aborted"
              ) {
                break;
              }
            }

            if (
              lastResult &&
              lastResult.status === "succeeded" &&
              lastResult.submission?.kind === "validation"
            ) {
              const list = verdictsByCandidate.get(candidate.id) ?? [];
              list.push(lastResult.submission);
              verdictsByCandidate.set(candidate.id, list);
            } else if (!budgetExhaustedBeforeRun) {
              const existingTbFailures = (
                failuresByCandidate.get(candidate.id) ?? []
              ).filter((f) => f.role === "tie_breaker");
              if (existingTbFailures.length === 0) {
                recordFailure(
                  candidate.id,
                  buildFailureFromResult(
                    candidate.id,
                    "tie_breaker",
                    baseTask.taskId,
                    attemptsMade,
                    lastResult,
                    lastError,
                  ),
                );
              }
            }
          } finally {
            acceptor.closeTask(baseTask.taskId);
            completedTasks += 1;
            emitProgress();
          }
        };

        await Promise.allSettled(
          tieBreakerCandidates.map((candidate) => runTieBreaker(candidate)),
        );
      }
    }

    phase = "deciding";
    emitProgress();

    const verdictsByCandidateRecord: Record<string, CandidateVerdictsRecord> = {};
    for (const candidate of candidates) {
      verdictsByCandidateRecord[candidate.id] = {
        candidateId: candidate.id,
        verdicts: [...(verdictsByCandidate.get(candidate.id) ?? [])],
        failures: [...(failuresByCandidate.get(candidate.id) ?? [])],
      };
    }
    const verdictsArtifact: VerdictsArtifact = {
      schemaVersion: SCHEMA_VERSION,
      runId,
      byCandidate: verdictsByCandidateRecord,
    };
    await writeJsonAtomic(verdictsPath, verdictsArtifact);

    const decisions: CandidateDecision[] = candidates.map((candidate) =>
      decideCandidate(candidate.id, verdictsByCandidate.get(candidate.id) ?? [], {
        failures: failuresByCandidate.get(candidate.id) ?? [],
        tieBreakerBudgetExhausted: tieBreakerBudgetExhaustedByCandidate.has(
          candidate.id,
        ),
      }),
    );
    await writeJsonAtomic(decisionsPath, decisions);

    const finishedMs = Date.now();
    const finishedAt = new Date(finishedMs).toISOString();
    const totalUsage = computeTotalUsage();

    let finalStatus: ReviewReport["status"];
    if (options.signal?.aborted) {
      finalStatus = "canceled";
      phase = "canceled";
    } else if (
      runTimedOut ||
      errors.length > 0 ||
      decisions.some((d) => d.decision === "incomplete")
    ) {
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

    const markdownContent = renderMarkdownReport({
      report,
      coverage,
      diff: {
        files: snapshot.parsedDiff.files,
        anchors: snapshot.parsedDiff.anchors,
        diffText: snapshot.diffText,
        anchoredDiff: snapshot.parsedDiff.anchoredDiff,
      },
      plan,
    });
    const htmlContent = renderHtmlReport({
      report,
      coverage,
      diff: {
        files: snapshot.parsedDiff.files,
        anchors: snapshot.parsedDiff.anchors,
        diffText: snapshot.diffText,
        anchoredDiff: snapshot.parsedDiff.anchoredDiff,
      },
      diffText: snapshot.diffText,
      plan,
    });

    await writeJsonAtomic(reportPath, report);
    await writeTextAtomic(markdownPath, markdownContent);
    await writeTextAtomic(htmlPath, htmlContent);
    await writeJsonAtomic(manifestPath, finalManifest);
    emitProgress();

    return {
      runId,
      runDir,
      reportPath,
      markdownPath,
      htmlPath,
      manifestPath,
      coveragePath,
      planPath,
      verdictsPath,
      decisionsPath,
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

export interface PreviewReviewPlanResult {
  snapshotKind: ReviewTarget["kind"];
  changedFiles: string[];
  localEditsExcluded: boolean;
  coverage: CoverageReport;
  plan: ReviewPlan;
}

/**
 * Computes the deterministic coverage report and planned investigation tasks
 * with ZERO model calls so interactive callers can confirm agents and models
 * before spinning up any worker processes.
 */
export async function previewLocalReviewPlan(options: {
  repoRoot: string;
  target?: ReviewTarget;
  baseRef?: string;
  planningLimits?: Partial<PlanningLimits>;
  maxDiscoveryTasks?: number;
}): Promise<PreviewReviewPlanResult> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-review-preview-"));
  try {
    const snapshot = await freezeGitSnapshot({
      repoRoot: options.repoRoot,
      runDir: tempDir,
      target: options.target,
      baseRef: options.baseRef,
    });

    const targetContents = new Map<string, string>();
    for (const fileEntry of snapshot.parsedDiff.files) {
      const canonical = fileEntry.newPath || fileEntry.oldPath;
      if (!canonical || fileEntry.status === "deleted" || fileEntry.isBinary || fileEntry.isSubmodule) {
        continue;
      }
      try {
        targetContents.set(
          canonical,
          await readFile(path.join(snapshot.targetDir, canonical), "utf8"),
        );
      } catch {
        // Ignore missing
      }
    }

    const coverage = classifyChangedFiles({
      snapshotId: snapshot.info.id,
      parsedDiff: snapshot.parsedDiff,
      fileContents: targetContents,
    });

    const lineCounts = new Map<string, number>();
    for (const disp of coverage.files) {
      lineCounts.set(disp.path, disp.addedLines + disp.deletedLines);
    }

    const targetFileSet = new Set(snapshot.allTargetFiles);
    const evidenceByFile = new Map<string, FilePlanningEvidence>();
    for (const eligiblePath of coverage.eligibleFiles) {
      const source = targetContents.get(eligiblePath) ?? "";
      const symbols = extractSymbolsFromSource(eligiblePath, source);
      const specifiers = extractImportSpecifiers(source);
      const imports: string[] = [];
      for (const spec of specifiers) {
        const resolved = resolveRelativeImport(eligiblePath, spec, targetFileSet);
        if (resolved && !imports.includes(resolved)) {
          imports.push(resolved);
        }
      }
      evidenceByFile.set(eligiblePath, {
        path: eligiblePath,
        changedLines: lineCounts.get(eligiblePath) ?? 0,
        symbols,
        contentSample: source.slice(0, 4000),
        imports,
      });
    }

    const plan = planReview({
      coverage,
      evidenceByFile,
      limits: {
        ...options.planningLimits,
        ...(options.maxDiscoveryTasks !== undefined
          ? { maxDiscoveryTasks: options.maxDiscoveryTasks }
          : {}),
      },
    });

    return {
      snapshotKind: snapshot.info.kind,
      changedFiles: snapshot.info.changedFiles,
      localEditsExcluded: snapshot.info.localEditsExcluded,
      coverage,
      plan,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  AcceptedTaskResultSchema,
  CandidateSchema,
  ContextPacketSchema,
  CoverageReportSchema,
  DEFAULT_PILOT_CEILINGS,
  EXPECTED_WORKER_TOOLS,
  ParsedDiffSchema,
  ReviewPlanSchema,
  RunManifestSchema,
  SCHEMA_VERSION,
  type AcceptedTaskResult,
  type Candidate,
  type CandidateDecision,
  type CandidateVerdictsRecord,
  type ContextPacket,
  type CoverageReport,
  type DiffAnchor,
  type EffectiveVersions,
  type InvestigatorSubmission,
  type OrphanAttemptRecord,
  type ParsedDiff,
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
import type { FrozenSnapshot } from "../../context/git-snapshot.js";
import {
  addTokenUsage,
  buildReviewReport,
  buildTieBreakerClaims,
  decideCandidate,
  deduplicateFindings,
  emptyTokenUsage,
} from "../../engine/index.js";
import {
  renderHtmlReport,
  renderMarkdownReport,
  writeJsonAtomic,
  writeTextAtomic,
} from "../../reporters/index.js";
import { TrustedResultAcceptor } from "./acceptance.js";
import { LocalConcurrencyPool, PoolCeilingError } from "./pool.js";
import {
  generateRunId,
  resolveEffectiveVersions,
  type LocalReviewRunOutcome,
} from "./runner.js";
import type { WorkerProcessAdapter, WorkerStreamEvent } from "./types.js";

export interface ReconcileOrphanAttemptsResult {
  runDir: string;
  staleManifestDetected: boolean;
  reconciledOrphans: OrphanAttemptRecord[];
  acceptedTaskIds: string[];
}

export interface ResumeLocalReviewOptions {
  runDir: string;
  adapter: WorkerProcessAdapter;
  expectedSnapshotId?: string;
  target?: ReviewTarget;
  versions?: Partial<EffectiveVersions>;
  maxConcurrency?: number;
  workerTimeoutMs?: number;
  ceilings?: Partial<PilotCeilings>;
  signal?: AbortSignal;
  onProgress?: (progress: ReviewProgressSnapshot) => void;
  onWorkerEvent?: (event: WorkerStreamEvent) => void;
}

export interface ResumeLocalReviewOutcome extends LocalReviewRunOutcome {
  reusedTaskIds: string[];
  reconciledOrphans: OrphanAttemptRecord[];
}

export interface ReverifyLocalReviewOptions {
  sourceRunDir: string;
  outputRoot?: string;
  runId?: string;
  adapter: WorkerProcessAdapter;
  versions?: Partial<EffectiveVersions>;
  maxConcurrency?: number;
  workerTimeoutMs?: number;
  ceilings?: Partial<PilotCeilings>;
  signal?: AbortSignal;
  onProgress?: (progress: ReviewProgressSnapshot) => void;
  onWorkerEvent?: (event: WorkerStreamEvent) => void;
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function loadAcceptedTasks(
  runDir: string,
): Promise<Map<string, { path: string; record: AcceptedTaskResult }>> {
  const acceptedDir = path.join(runDir, "accepted");
  const result = new Map<string, { path: string; record: AcceptedTaskResult }>();
  let entries: string[];
  try {
    entries = await readdir(acceptedDir);
  } catch {
    return result;
  }

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const fullPath = path.join(acceptedDir, name);
    try {
      const raw = await readFile(fullPath, "utf8");
      const record = AcceptedTaskResultSchema.parse(JSON.parse(raw));
      result.set(record.taskId, { path: fullPath, record });
    } catch {
      // Ignore malformed/partial files outside valid accepted set
    }
  }
  return result;
}

async function getMaxAttemptNumber(runDir: string, taskId: string): Promise<number> {
  const taskDir = path.join(runDir, "tasks", taskId);
  let entries: string[];
  try {
    entries = await readdir(taskDir);
  } catch {
    return 0;
  }
  let max = 0;
  for (const name of entries) {
    const m = /^attempt-(\d+)$/.exec(name);
    if (!m) continue;
    const n = Number.parseInt(m[1]!, 10);
    if (Number.isInteger(n) && n > max) {
      max = n;
    }
  }
  return max;
}

/**
 * Reconciles unfinished orphan attempt directories and stale "running" manifests
 * on startup or before resuming a run, without corrupting any completed tasks
 * in accepted/<task-id>.json.
 */
export async function reconcileOrphanAttempts(
  runDir: string,
): Promise<ReconcileOrphanAttemptsResult> {
  const acceptedMap = await loadAcceptedTasks(runDir);
  const acceptedTaskIds = [...acceptedMap.keys()].sort((a, b) => a.localeCompare(b));
  const reconciledOrphans: OrphanAttemptRecord[] = [];
  const tasksRoot = path.join(runDir, "tasks");
  const nowIso = new Date().toISOString();

  let taskEntries: string[] = [];
  try {
    taskEntries = await readdir(tasksRoot);
  } catch {
    taskEntries = [];
  }

  for (const taskId of taskEntries.sort((a, b) => a.localeCompare(b))) {
    // Never touch completed/accepted tasks
    if (acceptedMap.has(taskId)) continue;

    const taskDir = path.join(tasksRoot, taskId);
    let attemptEntries: string[] = [];
    try {
      attemptEntries = await readdir(taskDir);
    } catch {
      continue;
    }

    for (const attemptName of attemptEntries.sort((a, b) => a.localeCompare(b))) {
      const m = /^attempt-(\d+)$/.exec(attemptName);
      if (!m) continue;
      const attemptNum = Number.parseInt(m[1]!, 10);
      const attemptDir = path.join(taskDir, attemptName);
      const markerPath = path.join(attemptDir, "orphan-reconciled.json");
      if (await fileExists(markerPath)) {
        continue;
      }

      const hasSubmission = await fileExists(path.join(attemptDir, "submission.json"));
      const hasVerificationErr = await fileExists(
        path.join(attemptDir, "verification-error.json"),
      );
      const reason = hasVerificationErr
        ? "Attempt failed verification and task was never accepted."
        : hasSubmission
          ? "Attempt wrote submission.json but was never atomically accepted before interruption."
          : "Attempt directory has no terminal submission or accepted result (interrupted/orphaned worker).";

      const record: OrphanAttemptRecord = {
        taskId,
        attempt: attemptNum,
        attemptDir,
        reason,
        reconciledAt: nowIso,
      };
      await writeJsonAtomic(markerPath, record);
      reconciledOrphans.push(record);
    }
  }

  let staleManifestDetected = false;
  const manifestPath = path.join(runDir, "manifest.json");
  if (await fileExists(manifestPath)) {
    try {
      const rawManifest = await readFile(manifestPath, "utf8");
      const manifest = RunManifestSchema.parse(JSON.parse(rawManifest));
      const needsUpdate =
        manifest.status === "running" || reconciledOrphans.length > 0;
      if (needsUpdate) {
        if (manifest.status === "running") {
          staleManifestDetected = true;
        }
        const existingOrphans = manifest.reconciledOrphans ?? [];
        const updatedErrors = [...manifest.errors];
        if (staleManifestDetected) {
          updatedErrors.push(
            `Reconciled stale running manifest at ${nowIso} (${reconciledOrphans.length} orphan attempt(s) found).`,
          );
        }
        const updatedManifest: RunManifest = {
          ...manifest,
          status: staleManifestDetected ? "incomplete" : manifest.status,
          finishedAt: manifest.finishedAt ?? (staleManifestDetected ? nowIso : undefined),
          reconciledOrphans: [...existingOrphans, ...reconciledOrphans],
          errors: updatedErrors,
        };
        await writeJsonAtomic(manifestPath, updatedManifest);
      }
    } catch {
      // Leave unreadable manifest untouched
    }
  }

  return {
    runDir,
    staleManifestDetected,
    reconciledOrphans,
    acceptedTaskIds,
  };
}

async function listFilesRecursive(rootDir: string, prefix = ""): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(path.join(rootDir, entry.name), rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

async function loadSavedSnapshot(
  snapshotRunDir: string,
  manifest: RunManifest,
  diff: ParsedDiff,
  verifyHashes: boolean,
): Promise<FrozenSnapshot> {
  const snapshotRoot = path.join(snapshotRunDir, "snapshot");
  const baseDir = path.join(snapshotRoot, "base");
  const targetDir = path.join(snapshotRoot, "target");

  if (!(await fileExists(baseDir)) || !(await fileExists(targetDir))) {
    throw new Error(
      `Frozen snapshot directories missing under ${snapshotRoot}. Cannot reconstruct snapshot "${manifest.snapshot.id}".`,
    );
  }

  if (verifyHashes) {
    for (const [relPath, expectedHash] of Object.entries(
      manifest.snapshot.fileHashes,
    )) {
      const fullPath = path.join(targetDir, relPath);
      let content: Buffer;
      try {
        content = await readFile(fullPath);
      } catch {
        throw new Error(
          `Snapshot integrity mismatch for "${manifest.snapshot.id}": missing frozen target file "${relPath}".`,
        );
      }
      const actualHash = createHash("sha256").update(content).digest("hex");
      if (actualHash !== expectedHash) {
        throw new Error(
          `Snapshot integrity mismatch for "${manifest.snapshot.id}": file "${relPath}" hash changed (expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)}).`,
        );
      }
    }
  }

  const anchorById = new Map<string, DiffAnchor>(
    diff.anchors.map((a) => [a.id, a]),
  );
  const hashKeys = Object.keys(manifest.snapshot.fileHashes);
  const allTargetFiles =
    hashKeys.length > 0
      ? [...hashKeys].sort((a, b) => a.localeCompare(b))
      : await listFilesRecursive(targetDir);

  return {
    info: manifest.snapshot,
    snapshotRoot,
    baseDir,
    targetDir,
    diffText: diff.diffText ?? "",
    parsedDiff: {
      files: diff.files,
      anchors: diff.anchors,
      anchorById,
      anchoredDiff: diff.anchoredDiff ?? "",
    },
    allTargetFiles,
  };
}

function verifyResumeCompatibility(params: {
  manifest: RunManifest;
  expectedSnapshotId?: string;
  target?: ReviewTarget;
  versions?: Partial<EffectiveVersions>;
}): void {
  const { manifest, expectedSnapshotId, target, versions } = params;

  if (expectedSnapshotId && expectedSnapshotId !== manifest.snapshot.id) {
    throw new Error(
      `Cannot resume run "${manifest.runId}": snapshot ID mismatch (saved="${manifest.snapshot.id}", expected="${expectedSnapshotId}"). Start a fresh /review instead.`,
    );
  }

  if (target) {
    const savedTarget = manifest.target;
    if (savedTarget) {
      if (JSON.stringify(target) !== JSON.stringify(savedTarget)) {
        throw new Error(
          `Cannot resume run "${manifest.runId}": review target mismatch (saved=${JSON.stringify(savedTarget)}, requested=${JSON.stringify(target)}).`,
        );
      }
    } else if (target.kind !== manifest.snapshot.kind) {
      throw new Error(
        `Cannot resume run "${manifest.runId}": target kind mismatch (saved="${manifest.snapshot.kind}", requested="${target.kind}").`,
      );
    }
  }

  const savedVersions = resolveEffectiveVersions(manifest.versions);
  const requestedVersions = resolveEffectiveVersions({
    engineVersion: versions?.engineVersion,
    policyVersion: versions?.policyVersion,
    promptVersion: versions?.promptVersion,
    model: versions?.model ?? savedVersions.model,
    provider: versions?.provider ?? savedVersions.provider,
  });

  const mismatches: string[] = [];
  if (requestedVersions.engineVersion !== savedVersions.engineVersion) {
    mismatches.push(
      `engineVersion (saved="${savedVersions.engineVersion}", current="${requestedVersions.engineVersion}")`,
    );
  }
  if (requestedVersions.policyVersion !== savedVersions.policyVersion) {
    mismatches.push(
      `policyVersion (saved="${savedVersions.policyVersion}", current="${requestedVersions.policyVersion}")`,
    );
  }
  if (requestedVersions.promptVersion !== savedVersions.promptVersion) {
    mismatches.push(
      `promptVersion (saved="${savedVersions.promptVersion}", current="${requestedVersions.promptVersion}")`,
    );
  }
  if (
    versions &&
    "model" in versions &&
    versions.model !== savedVersions.model
  ) {
    mismatches.push(
      `model (saved="${savedVersions.model ?? "unset"}", current="${versions.model ?? "unset"}")`,
    );
  }
  if (
    versions &&
    "provider" in versions &&
    versions.provider !== savedVersions.provider
  ) {
    mismatches.push(
      `provider (saved="${savedVersions.provider ?? "unset"}", current="${versions.provider ?? "unset"}")`,
    );
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Cannot resume run "${manifest.runId}": effective version mismatch on ${mismatches.join(", ")}. Start a fresh /review or /review-verify instead.`,
    );
  }
}

function resolveCeilingsFromSaved(
  saved: PilotCeilings | undefined,
  overrides?: { maxConcurrency?: number; ceilings?: Partial<PilotCeilings> },
): PilotCeilings {
  return {
    maxConcurrency:
      overrides?.maxConcurrency ??
      overrides?.ceilings?.maxConcurrency ??
      saved?.maxConcurrency ??
      DEFAULT_PILOT_CEILINGS.maxConcurrency,
    maxDiscoveryTasks:
      overrides?.ceilings?.maxDiscoveryTasks ??
      saved?.maxDiscoveryTasks ??
      DEFAULT_PILOT_CEILINGS.maxDiscoveryTasks,
    maxValidationLaunches:
      overrides?.ceilings?.maxValidationLaunches ??
      saved?.maxValidationLaunches ??
      DEFAULT_PILOT_CEILINGS.maxValidationLaunches,
    runTimeoutMs:
      overrides?.ceilings?.runTimeoutMs ??
      saved?.runTimeoutMs ??
      DEFAULT_PILOT_CEILINGS.runTimeoutMs,
    maxTotalTokens: overrides?.ceilings?.maxTotalTokens ?? saved?.maxTotalTokens,
    maxCostTotal: overrides?.ceilings?.maxCostTotal ?? saved?.maxCostTotal,
    maxTaskRetries:
      overrides?.ceilings?.maxTaskRetries ??
      saved?.maxTaskRetries ??
      DEFAULT_PILOT_CEILINGS.maxTaskRetries,
  };
}

async function loadSavedContextPackets(
  runDir: string,
  plan: ReviewPlan,
): Promise<Record<string, ContextPacket>> {
  const packets: Record<string, ContextPacket> = {};
  for (const bundle of plan.bundles) {
    const packetPath = path.join(runDir, "context", `${bundle.bundleId}.json`);
    try {
      const raw = await readFile(packetPath, "utf8");
      packets[bundle.bundleId] = ContextPacketSchema.parse(JSON.parse(raw));
    } catch {
      // Optional if bundle was not scheduled
    }
  }
  return packets;
}

interface ValidationExecutionContext {
  runId: string;
  runDir: string;
  snapshot: FrozenSnapshot;
  pool: LocalConcurrencyPool;
  acceptor: TrustedResultAcceptor;
  ceilings: PilotCeilings;
  runController: AbortController;
  executeSingleAttempt: (task: WorkerTaskInput) => Promise<WorkerProcessResult>;
  acceptedMap: Map<string, { path: string; record: AcceptedTaskResult }>;
  reusedTaskIds: string[];
  errors: string[];
  onTaskCompleted: (count?: number) => void;
  onAddTotalTasks: (count: number) => void;
}

async function runValidationAndTieBreakers(
  candidates: readonly Candidate[],
  ctx: ValidationExecutionContext,
): Promise<{
  verdictsByCandidate: Map<string, ValidatorSubmission[]>;
  failuresByCandidate: Map<string, ValidatorFailureRecord[]>;
  tieBreakerBudgetExhaustedByCandidate: Set<string>;
}> {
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
    const attemptDir = path.join(ctx.runDir, "tasks", taskId, `attempt-${attempt}`);
    const contextPacket: Record<string, unknown> = {
      snapshot: ctx.snapshot.info,
      diff: ctx.snapshot.diffText,
      anchoredDiff: ctx.snapshot.parsedDiff.anchoredDiff,
      anchors: ctx.snapshot.parsedDiff.anchors,
      candidate,
    };
    if (role === "tie_breaker" && competingClaims) {
      contextPacket.competingClaims = competingClaims;
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      runId: ctx.runId,
      taskId,
      attempt,
      role,
      snapshotRoot: ctx.snapshot.snapshotRoot,
      attemptDir,
      submissionPath: path.join(attemptDir, "submission.json"),
      startupCheckPath: path.join(attemptDir, "startup-check.json"),
      allowedFiles: ctx.snapshot.allTargetFiles,
      expectedTools: [...EXPECTED_WORKER_TOOLS],
      instructions: buildRoleInstructions(role),
      contextPacket,
      candidate,
    };
  };

  if (candidates.length === 0 || ctx.runController.signal.aborted) {
    return {
      verdictsByCandidate,
      failuresByCandidate,
      tieBreakerBudgetExhaustedByCandidate,
    };
  }

  ctx.onAddTotalTasks(candidates.length * 2);

  const runSingleValidatorWithRetries = async (
    candidate: Candidate,
    role: "evidence_validator" | "adversarial_validator",
    startAttempt: number,
    initialResult?: WorkerProcessResult | null,
    initialError?: string,
  ): Promise<{
    result: WorkerProcessResult | null;
    attempts: number;
    error?: string;
  }> => {
    const taskId = makeValidationTask(candidate, role, startAttempt).taskId;
    let current: WorkerProcessResult | null = initialResult ?? null;
    let attempts = initialResult ? 1 : 0;
    let lastError = initialError;
    const maxExtraAttempts = 1 + ctx.ceilings.maxTaskRetries;

    try {
      const firstIndex = initialResult !== undefined ? 1 : 0;
      for (let i = firstIndex; i < maxExtraAttempts; i += 1) {
        if (
          ctx.runController.signal.aborted ||
          current?.status === "succeeded" ||
          current?.status === "aborted"
        ) {
          break;
        }
        const attemptNum = startAttempt + i;
        const task = makeValidationTask(candidate, role, attemptNum);
        try {
          current = await ctx.pool.runForRole(
            role,
            () => ctx.executeSingleAttempt(task),
            ctx.runController.signal,
          );
          attempts += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          ctx.errors.push(`${task.taskId} (attempt ${attemptNum}): ${msg}`);
          break;
        }
      }
      return { result: current, attempts, error: lastError };
    } finally {
      ctx.acceptor.closeTask(taskId);
      ctx.onTaskCompleted(1);
    }
  };

  const runCandidateValidation = async (candidate: Candidate): Promise<void> => {
    const list: ValidatorSubmission[] = [];
    verdictsByCandidate.set(candidate.id, list);
    failuresByCandidate.set(candidate.id, []);

    const evTaskId = `val-${candidate.id}-evidence`;
    const advTaskId = `val-${candidate.id}-adversarial`;
    const savedEv = ctx.acceptedMap.get(evTaskId);
    const savedAdv = ctx.acceptedMap.get(advTaskId);

    const hasSavedEv = savedEv?.record.submission.kind === "validation";
    const hasSavedAdv = savedAdv?.record.submission.kind === "validation";

    if (hasSavedEv) {
      list.push(savedEv.record.submission as ValidatorSubmission);
      ctx.reusedTaskIds.push(evTaskId);
      ctx.onTaskCompleted(1);
    }
    if (hasSavedAdv) {
      list.push(savedAdv.record.submission as ValidatorSubmission);
      ctx.reusedTaskIds.push(advTaskId);
      ctx.onTaskCompleted(1);
    }

    if (hasSavedEv && hasSavedAdv) {
      return;
    }

    const evStartAttempt = (await getMaxAttemptNumber(ctx.runDir, evTaskId)) + 1;
    const advStartAttempt = (await getMaxAttemptNumber(ctx.runDir, advTaskId)) + 1;

    if (!hasSavedEv && !hasSavedAdv) {
      const evidenceTask = makeValidationTask(
        candidate,
        "evidence_validator",
        evStartAttempt,
      );
      const adversarialTask = makeValidationTask(
        candidate,
        "adversarial_validator",
        advStartAttempt,
      );

      let pairResults: [
        PromiseSettledResult<WorkerProcessResult>,
        PromiseSettledResult<WorkerProcessResult>,
      ];
      try {
        pairResults = await ctx.pool.runValidationPair(
          () => ctx.executeSingleAttempt(evidenceTask),
          () => ctx.executeSingleAttempt(adversarialTask),
          { signal: ctx.runController.signal },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.errors.push(`val-${candidate.id}: ${msg}`);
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
        ctx.acceptor.closeTask(evidenceTask.taskId);
        ctx.acceptor.closeTask(adversarialTask.taskId);
        ctx.onTaskCompleted(2);
        return;
      }

      const [evSettled, advSettled] = pairResults;
      const evInitial = evSettled.status === "fulfilled" ? evSettled.value : null;
      const evInitialErr =
        evSettled.status === "rejected"
          ? evSettled.reason instanceof Error
            ? evSettled.reason.message
            : String(evSettled.reason)
          : undefined;
      if (evInitialErr) ctx.errors.push(`${evidenceTask.taskId}: ${evInitialErr}`);

      const advInitial = advSettled.status === "fulfilled" ? advSettled.value : null;
      const advInitialErr =
        advSettled.status === "rejected"
          ? advSettled.reason instanceof Error
            ? advSettled.reason.message
            : String(advSettled.reason)
          : undefined;
      if (advInitialErr) ctx.errors.push(`${adversarialTask.taskId}: ${advInitialErr}`);

      const [evOutcome, advOutcome] = await Promise.all([
        runSingleValidatorWithRetries(
          candidate,
          "evidence_validator",
          evStartAttempt,
          evInitial,
          evInitialErr,
        ),
        runSingleValidatorWithRetries(
          candidate,
          "adversarial_validator",
          advStartAttempt,
          advInitial,
          advInitialErr,
        ),
      ]);

      for (const item of [
        { role: "evidence_validator" as const, taskId: evTaskId, outcome: evOutcome },
        {
          role: "adversarial_validator" as const,
          taskId: advTaskId,
          outcome: advOutcome,
        },
      ]) {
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
      return;
    }

    // Exactly one primary validator was already accepted; run only the missing one
    const missingRole = hasSavedEv ? "adversarial_validator" : "evidence_validator";
    const missingTaskId = hasSavedEv ? advTaskId : evTaskId;
    const startAttempt = hasSavedEv ? advStartAttempt : evStartAttempt;
    const outcome = await runSingleValidatorWithRetries(
      candidate,
      missingRole,
      startAttempt,
    );
    const res = outcome.result;
    if (res && res.status === "succeeded" && res.submission?.kind === "validation") {
      list.push(res.submission);
    } else {
      recordFailure(
        candidate.id,
        buildFailureFromResult(
          candidate.id,
          missingRole,
          missingTaskId,
          outcome.attempts,
          res,
          outcome.error,
        ),
      );
    }
  };

  await Promise.allSettled(
    candidates.map((candidate) => runCandidateValidation(candidate)),
  );

  // Conditional tie-breaker phase
  const tieBreakerCandidates = candidates.filter((candidate) => {
    const prelim = decideCandidate(
      candidate.id,
      verdictsByCandidate.get(candidate.id) ?? [],
      { failures: failuresByCandidate.get(candidate.id) ?? [] },
    );
    return prelim.decision === "needs_tie_breaker";
  });

  if (tieBreakerCandidates.length > 0 && !ctx.runController.signal.aborted) {
    ctx.onAddTotalTasks(tieBreakerCandidates.length);

    const runTieBreaker = async (candidate: Candidate): Promise<void> => {
      const tbTaskId = `val-${candidate.id}-tie-breaker`;
      const savedTb = ctx.acceptedMap.get(tbTaskId);
      if (savedTb?.record.submission.kind === "validation") {
        const list = verdictsByCandidate.get(candidate.id) ?? [];
        list.push(savedTb.record.submission as ValidatorSubmission);
        verdictsByCandidate.set(candidate.id, list);
        ctx.reusedTaskIds.push(tbTaskId);
        ctx.onTaskCompleted(1);
        return;
      }

      const primaryVerdicts = verdictsByCandidate.get(candidate.id) ?? [];
      const competingClaims = buildTieBreakerClaims(primaryVerdicts);
      const startAttempt = (await getMaxAttemptNumber(ctx.runDir, tbTaskId)) + 1;
      const maxAttempts = 1 + ctx.ceilings.maxTaskRetries;
      let lastResult: WorkerProcessResult | null = null;
      let attemptsMade = 0;
      let lastError: string | undefined;
      let budgetExhaustedBeforeRun = false;

      try {
        for (let i = 0; i < maxAttempts; i += 1) {
          if (ctx.runController.signal.aborted) break;
          const attemptNum = startAttempt + i;
          const task = makeValidationTask(
            candidate,
            "tie_breaker",
            attemptNum,
            competingClaims,
          );
          try {
            lastResult = await ctx.pool.runForRole(
              "tie_breaker",
              () => ctx.executeSingleAttempt(task),
              ctx.runController.signal,
            );
            attemptsMade += 1;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            lastError = msg;
            ctx.errors.push(`${task.taskId} (attempt ${attemptNum}): ${msg}`);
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
                tbTaskId,
                attemptsMade,
                lastResult,
                lastError,
              ),
            );
          }
        }
      } finally {
        ctx.acceptor.closeTask(tbTaskId);
        ctx.onTaskCompleted(1);
      }
    };

    await Promise.allSettled(
      tieBreakerCandidates.map((candidate) => runTieBreaker(candidate)),
    );
  }

  return {
    verdictsByCandidate,
    failuresByCandidate,
    tieBreakerBudgetExhaustedByCandidate,
  };
}

/**
 * Resumes an incomplete or canceled local review run.
 * - Reconciles orphan attempts on startup.
 * - Verifies snapshot ID, snapshot integrity, target, and effective versions match.
 * - Reuses all already-accepted tasks in accepted/<task-id>.json; reruns ONLY failed or missing tasks.
 * - Persists updated manifest.json, review.json, review.md, review.html atomically.
 */
export async function resumeLocalReview(
  options: ResumeLocalReviewOptions,
): Promise<ResumeLocalReviewOutcome> {
  const { runDir } = options;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  // 1. Reconcile any orphan attempts / stale running manifest first
  const reconciliation = await reconcileOrphanAttempts(runDir);

  // 2. Load saved run artifacts
  const manifestPath = path.join(runDir, "manifest.json");
  const reportPath = path.join(runDir, "review.json");
  const markdownPath = path.join(runDir, "review.md");
  const htmlPath = path.join(runDir, "review.html");
  const coveragePath = path.join(runDir, "coverage.json");
  const planPath = path.join(runDir, "plan.json");
  const verdictsPath = path.join(runDir, "verdicts.json");
  const decisionsPath = path.join(runDir, "decisions.json");

  const savedManifest = RunManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, "utf8")),
  );
  const diff = ParsedDiffSchema.parse(
    JSON.parse(await readFile(path.join(runDir, "diff.json"), "utf8")),
  );
  const coverage = CoverageReportSchema.parse(
    JSON.parse(await readFile(coveragePath, "utf8")),
  );
  const plan = ReviewPlanSchema.parse(
    JSON.parse(await readFile(planPath, "utf8")),
  );

  // 3. Verify snapshot ID, target, effective versions, and frozen snapshot hashes match
  verifyResumeCompatibility({
    manifest: savedManifest,
    expectedSnapshotId: options.expectedSnapshotId,
    target: options.target,
    versions: options.versions,
  });

  const snapshot = await loadSavedSnapshot(runDir, savedManifest, diff, true);
  const contextPackets = await loadSavedContextPackets(runDir, plan);
  const acceptedMap = await loadAcceptedTasks(runDir);

  const runId = savedManifest.runId;
  const ceilings = resolveCeilingsFromSaved(savedManifest.ceilings, {
    maxConcurrency: options.maxConcurrency,
    ceilings: options.ceilings,
  });
  const pool = new LocalConcurrencyPool({
    maxConcurrency: ceilings.maxConcurrency,
    maxDiscoveryTasks: ceilings.maxDiscoveryTasks,
    maxValidationLaunches: ceilings.maxValidationLaunches,
    maxTotalTokens: ceilings.maxTotalTokens,
    maxCostTotal: ceilings.maxCostTotal,
  });

  const runController = new AbortController();
  let runTimedOut = false;
  const onExternalAbort = () => runController.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      runController.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const runTimeoutTimer = setTimeout(() => {
    if (!runController.signal.aborted) {
      runTimedOut = true;
      errors.push(`Resumed run timed out after ${ceilings.runTimeoutMs}ms`);
      runController.abort();
    }
  }, ceilings.runTimeoutMs);
  runTimeoutTimer.unref();

  const activeRoles = new Map<string, WorkerRole>();
  const attemptUsage = new Map<string, TokenUsage>();
  const errors: string[] = [];
  const workerResults: WorkerProcessResult[] = [];
  const reusedTaskIds: string[] = [];

  let phase: ReviewProgressSnapshot["phase"] = "investigating";
  let completedTasks = 0;
  let totalTasks = plan.tasks.length;
  let candidatesFound = 0;
  let acceptedComments = 0;

  const computeTotalUsage = (): TokenUsage => {
    let total = savedManifest.usage;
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
    // Mark manifest running during resume
    await writeJsonAtomic(manifestPath, {
      ...savedManifest,
      status: "running",
    } satisfies RunManifest);

    const acceptor = new TrustedResultAcceptor({
      runId,
      runDir,
      snapshot,
    });
    for (const [taskId, entry] of acceptedMap.entries()) {
      acceptor.markAlreadyAccepted(taskId, entry.path);
    }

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

    // 4. Discovery phase: reuse accepted tasks, rerun ONLY missing/failed tasks
    const investigatorSubmissions: InvestigatorSubmission[] = [];
    const missingPlannedTasks: ReviewPlan["tasks"][number][] = [];

    for (const plannedTask of plan.tasks) {
      const accepted = acceptedMap.get(plannedTask.taskId);
      if (accepted && accepted.record.submission.kind === "investigation") {
        investigatorSubmissions.push(accepted.record.submission);
        reusedTaskIds.push(plannedTask.taskId);
        completedTasks += 1;
      } else {
        missingPlannedTasks.push(plannedTask);
      }
    }

    emitProgress();

    if (missingPlannedTasks.length > 0 && !runController.signal.aborted) {
      const invSettled = await Promise.allSettled(
        missingPlannedTasks.map(async (plannedTask) => {
          const startAttempt =
            (await getMaxAttemptNumber(runDir, plannedTask.taskId)) + 1;
          const maxAttempts = 1 + ceilings.maxTaskRetries;
          let lastResult: WorkerProcessResult | null = null;
          try {
            for (let i = 0; i < maxAttempts; i += 1) {
              if (runController.signal.aborted) break;
              const attempt = startAttempt + i;
              const task = makeInvestigationTask(plannedTask, attempt);
              try {
                lastResult = await pool.runForRole(
                  "investigator",
                  () => executeSingleAttempt(task),
                  runController.signal,
                );
              } catch (err) {
                errors.push(
                  `${task.taskId} (attempt ${attempt}): ${err instanceof Error ? err.message : String(err)}`,
                );
                break;
              }
              if (
                lastResult.status === "succeeded" ||
                lastResult.status === "aborted"
              ) {
                break;
              }
            }
            return lastResult;
          } finally {
            acceptor.closeTask(plannedTask.taskId);
            completedTasks += 1;
            emitProgress();
          }
        }),
      );

      for (const outcome of invSettled) {
        if (outcome.status === "fulfilled") {
          const res = outcome.value;
          if (
            res &&
            res.status === "succeeded" &&
            res.submission?.kind === "investigation"
          ) {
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

    // 5. Validation & tie-breaker phase (reusing already-accepted validators)
    phase = "validating";
    emitProgress();

    const {
      verdictsByCandidate,
      failuresByCandidate,
      tieBreakerBudgetExhaustedByCandidate,
    } = await runValidationAndTieBreakers(candidates, {
      runId,
      runDir,
      snapshot,
      pool,
      acceptor,
      ceilings,
      runController,
      executeSingleAttempt,
      acceptedMap,
      reusedTaskIds,
      errors,
      onTaskCompleted: (count = 1) => {
        completedTasks += count;
        emitProgress();
      },
      onAddTotalTasks: (count) => {
        totalTasks += count;
        emitProgress();
      },
    });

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
      startedAt: savedManifest.startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedMs - Date.parse(savedManifest.startedAt)),
      errors,
    });

    acceptedComments = report.comments.length;

    const prevLaunches = savedManifest.launchCounts ?? {
      discovery: 0,
      validation: 0,
      total: 0,
    };
    const finalManifest: RunManifest = {
      ...savedManifest,
      status: finalStatus,
      finishedAt,
      usage: totalUsage,
      peakConcurrency: Math.max(savedManifest.peakConcurrency, pool.peakConcurrency),
      ceilings,
      launchCounts: {
        discovery: prevLaunches.discovery + pool.launchCounts.discovery,
        validation: prevLaunches.validation + pool.launchCounts.validation,
        total: prevLaunches.total + pool.launchCounts.total,
      },
      reconciledOrphans: [
        ...(savedManifest.reconciledOrphans ?? []),
        ...reconciliation.reconciledOrphans,
      ],
      errors,
    };

    const markdownContent = renderMarkdownReport({ report, coverage, diff, plan });
    const htmlContent = renderHtmlReport({
      report,
      coverage,
      diff,
      diffText: diff.diffText ?? snapshot.diffText,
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
      reusedTaskIds,
      reconciledOrphans: reconciliation.reconciledOrphans,
    };
  } finally {
    clearTimeout(runTimeoutTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Re-runs validation and decision stages against the saved frozen snapshot and
 * saved discovery candidates from `sourceRunDir`, making ZERO investigator calls
 * and writing a brand-new linked run directory WITHOUT mutating any file in `sourceRunDir`.
 */
export async function reverifyLocalReview(
  options: ReverifyLocalReviewOptions,
): Promise<LocalReviewRunOutcome> {
  const { sourceRunDir } = options;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  // Read-only load from sourceRunDir
  const sourceManifest = RunManifestSchema.parse(
    JSON.parse(await readFile(path.join(sourceRunDir, "manifest.json"), "utf8")),
  );
  const diff = ParsedDiffSchema.parse(
    JSON.parse(await readFile(path.join(sourceRunDir, "diff.json"), "utf8")),
  );
  const coverage = CoverageReportSchema.parse(
    JSON.parse(await readFile(path.join(sourceRunDir, "coverage.json"), "utf8")),
  );
  const plan = ReviewPlanSchema.parse(
    JSON.parse(await readFile(path.join(sourceRunDir, "plan.json"), "utf8")),
  );

  // Load saved candidates (fallback to deduplicating saved accepted investigations if candidates.json absent)
  let candidates: Candidate[];
  const sourceCandidatesPath = path.join(sourceRunDir, "candidates.json");
  if (await fileExists(sourceCandidatesPath)) {
    const rawCandidates = JSON.parse(await readFile(sourceCandidatesPath, "utf8"));
    candidates = CandidateSchema.array().parse(rawCandidates);
  } else {
    const acceptedMap = await loadAcceptedTasks(sourceRunDir);
    const invSubs: InvestigatorSubmission[] = [];
    for (const entry of acceptedMap.values()) {
      if (entry.record.submission.kind === "investigation") {
        invSubs.push(entry.record.submission);
      }
    }
    candidates = deduplicateFindings(invSubs);
  }

  // Reconstruct read-only FrozenSnapshot pointing at sourceRunDir/snapshot (never mutated)
  const snapshot = await loadSavedSnapshot(sourceRunDir, sourceManifest, diff, false);
  const contextPackets = await loadSavedContextPackets(sourceRunDir, plan);

  const outputRoot = options.outputRoot ?? path.dirname(sourceRunDir);
  const runId = options.runId ?? generateRunId();
  const runDir = path.join(outputRoot, runId);
  const manifestPath = path.join(runDir, "manifest.json");
  const reportPath = path.join(runDir, "review.json");
  const markdownPath = path.join(runDir, "review.md");
  const htmlPath = path.join(runDir, "review.html");
  const coveragePath = path.join(runDir, "coverage.json");
  const planPath = path.join(runDir, "plan.json");
  const verdictsPath = path.join(runDir, "verdicts.json");
  const decisionsPath = path.join(runDir, "decisions.json");

  await mkdir(runDir, { recursive: true });

  // Copy immutable planning/discovery artifacts into the new linked run directory
  await writeJsonAtomic(path.join(runDir, "diff.json"), diff);
  await writeJsonAtomic(coveragePath, coverage);
  await writeJsonAtomic(planPath, plan);
  await writeJsonAtomic(path.join(runDir, "candidates.json"), candidates);

  const effectiveVersions = resolveEffectiveVersions(
    options.versions ?? sourceManifest.versions,
  );
  const ceilings = resolveCeilingsFromSaved(sourceManifest.ceilings, {
    maxConcurrency: options.maxConcurrency,
    ceilings: options.ceilings,
  });
  const pool = new LocalConcurrencyPool({
    maxConcurrency: ceilings.maxConcurrency,
    maxDiscoveryTasks: ceilings.maxDiscoveryTasks,
    maxValidationLaunches: ceilings.maxValidationLaunches,
    maxTotalTokens: ceilings.maxTotalTokens,
    maxCostTotal: ceilings.maxCostTotal,
  });

  const runController = new AbortController();
  let runTimedOut = false;
  const onExternalAbort = () => runController.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      runController.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const runTimeoutTimer = setTimeout(() => {
    if (!runController.signal.aborted) {
      runTimedOut = true;
      errors.push(`Reverification timed out after ${ceilings.runTimeoutMs}ms`);
      runController.abort();
    }
  }, ceilings.runTimeoutMs);
  runTimeoutTimer.unref();

  const activeRoles = new Map<string, WorkerRole>();
  const attemptUsage = new Map<string, TokenUsage>();
  const errors: string[] = [];
  const workerResults: WorkerProcessResult[] = [];

  let phase: ReviewProgressSnapshot["phase"] = "validating";
  let completedTasks = 0;
  let totalTasks = 0;
  const candidatesFound = candidates.length;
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
    const manifest: RunManifest = {
      schemaVersion: SCHEMA_VERSION,
      runId,
      status: "running",
      runKind: "reverify",
      parentRunId: sourceManifest.runId,
      linkedFromRunId: sourceManifest.runId,
      repoRoot: sourceManifest.repoRoot,
      runDir,
      target: sourceManifest.target,
      snapshot: sourceManifest.snapshot,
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

    emitProgress();

    // Fresh validation ONLY — ZERO investigator calls, empty acceptedMap so all validators run fresh
    const {
      verdictsByCandidate,
      failuresByCandidate,
      tieBreakerBudgetExhaustedByCandidate,
    } = await runValidationAndTieBreakers(candidates, {
      runId,
      runDir,
      snapshot,
      pool,
      acceptor,
      ceilings,
      runController,
      executeSingleAttempt,
      acceptedMap: new Map(),
      reusedTaskIds: [],
      errors,
      onTaskCompleted: (count = 1) => {
        completedTasks += count;
        emitProgress();
      },
      onAddTotalTasks: (count) => {
        totalTasks += count;
        emitProgress();
      },
    });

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

    const markdownContent = renderMarkdownReport({ report, coverage, diff, plan });
    const htmlContent = renderHtmlReport({
      report,
      coverage,
      diff,
      diffText: diff.diffText ?? snapshot.diffText,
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

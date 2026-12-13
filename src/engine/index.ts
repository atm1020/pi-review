import {
  SCHEMA_VERSION,
  type Candidate,
  type CandidateDecision,
  type DiffAnchor,
  type Location,
  type PreExistingIssue,
  type ReviewComment,
  type ReviewReport,
  type SnapshotInfo,
  type TokenUsage,
} from "../contracts/index.js";

export function emptyTokenUsage(): TokenUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costTotal: 0,
  };
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    costTotal: Number((a.costTotal + b.costTotal).toFixed(8)),
  };
}

export {
  classifyChangedFiles,
  detectLanguage,
  type ClassifyChangedFilesOptions,
} from "./coverage.js";
export {
  DEFAULT_PLANNING_LIMITS,
  planReview,
  type FilePlanningEvidence,
  type PlanReviewOptions,
  type PlanningLimits,
} from "./planner.js";

export interface LegacyPlannedInvestigationTask {
  taskId: string;
  lens: "correctness" | "regression";
  scopes: string[];
}

export function planInvestigationTasks(
  changedFiles: readonly string[],
): LegacyPlannedInvestigationTask[] {
  const sorted = [...new Set(changedFiles)].sort((a, b) => a.localeCompare(b));
  if (sorted.length === 0) {
    return [];
  }
  return [
    {
      taskId: "inv-01-correctness",
      lens: "correctness",
      scopes: sorted,
    },
    {
      taskId: "inv-02-regression",
      lens: "regression",
      scopes: sorted,
    },
  ];
}

export {
  areClaimsSemanticallyEquivalent,
  deduplicateFindings,
  detectEffectClass,
} from "./dedupe.js";

export {
  buildTieBreakerClaims,
  decideCandidate,
  formatDecisionRecord,
  normalizeValidatorVerdict,
  type DecideCandidateOptions,
} from "./decision.js";

export function resolveAnchorLocation(anchor: DiffAnchor): Location {
  const line = anchor.side === "LEFT" ? anchor.oldLine : anchor.newLine;
  const resolvedLine = line ?? anchor.newLine ?? anchor.oldLine ?? 1;
  return {
    oldPath: anchor.oldPath,
    newPath: anchor.newPath,
    side: anchor.side,
    startLine: resolvedLine,
    endLine: resolvedLine,
  };
}

export function buildReviewReport(params: {
  runId: string;
  snapshot: SnapshotInfo;
  status: ReviewReport["status"];
  candidates: readonly Candidate[];
  decisions: readonly CandidateDecision[];
  anchorById?: ReadonlyMap<string, DiffAnchor>;
  usage: TokenUsage;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  errors: readonly string[];
}): ReviewReport {
  const decisionById = new Map(
    params.decisions.map((decision) => [decision.candidateId, decision]),
  );

  const comments: ReviewComment[] = [];
  const preExisting: PreExistingIssue[] = [];
  let commentIndex = 1;
  let preExistingIndex = 1;
  for (const candidate of params.candidates) {
    const decision = decisionById.get(candidate.id);
    if (!decision) continue;

    const resolvePosition = (): {
      kind: ReviewComment["kind"];
      anchorId: string | null;
      location: Location | null;
    } => {
      if (!params.anchorById) {
        return {
          kind: "inline",
          anchorId: candidate.anchorId,
          location: candidate.location,
        };
      }
      const matched = params.anchorById.get(candidate.anchorId);
      if (matched) {
        return {
          kind: "inline",
          anchorId: matched.id,
          location: resolveAnchorLocation(matched),
        };
      }
      return {
        kind: "summary",
        anchorId: null,
        location: null,
      };
    };

    if (decision.decision === "accepted") {
      const pos = resolvePosition();
      comments.push({
        id: `F${String(commentIndex++).padStart(3, "0")}`,
        fingerprint: candidate.fingerprint,
        kind: pos.kind,
        anchorId: pos.anchorId,
        location: pos.location,
        severity: candidate.severity,
        body: candidate.body,
        evidence: candidate.evidence,
        decision: "accepted",
        suggestion: candidate.suggestion,
      });
    } else if (decision.preExisting) {
      const pos = resolvePosition();
      preExisting.push({
        id: `P${String(preExistingIndex++).padStart(3, "0")}`,
        candidateId: candidate.id,
        fingerprint: candidate.fingerprint,
        title: candidate.title,
        severity: candidate.severity,
        anchorId: pos.anchorId,
        location: pos.location,
        body: candidate.body,
        evidence: candidate.evidence,
        reasons: [...decision.reasons],
        suggestion: candidate.suggestion,
      });
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    runId: params.runId,
    snapshot: params.snapshot,
    status: params.status,
    comments,
    preExisting,
    candidates: [...params.candidates],
    decisions: [...params.decisions],
    usage: params.usage,
    timing: {
      startedAt: params.startedAt,
      finishedAt: params.finishedAt,
      durationMs: params.durationMs,
    },
    errors: [...params.errors],
  };
}

export {
  buildWorkerInstructions,
  buildWorkerSystemPrompt,
} from "./prompts.js";
export { resolveBuiltInRules } from "./rules.js";

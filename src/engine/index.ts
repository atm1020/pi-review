import {
  SCHEMA_VERSION,
  type Candidate,
  type CandidateDecision,
  type DiffAnchor,
  type EvidenceRef,
  type InvestigatorSubmission,
  type Location,
  type ReviewComment,
  type ReviewReport,
  type SnapshotInfo,
  type TokenUsage,
  type ValidatorSubmission,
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

function dedupeEvidence(refs: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const out: EvidenceRef[] = [];
  for (const ref of refs) {
    const key = `${ref.revision}:${ref.path}:${ref.line}:${ref.endLine ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

export function deduplicateFindings(
  submissions: readonly InvestigatorSubmission[],
): Candidate[] {
  const byKey = new Map<string, Candidate>();
  let nextIndex = 1;

  const sortedSubmissions = [...submissions].sort((a, b) =>
    a.taskId.localeCompare(b.taskId),
  );

  for (const sub of sortedSubmissions) {
    for (const finding of sub.findings) {
      const key = [
        finding.fingerprint,
        finding.location.newPath,
        finding.location.side,
        finding.location.startLine,
        finding.location.endLine,
        finding.symbol ?? "",
      ].join("::");

      const existing = byKey.get(key);
      if (existing) {
        if (!existing.originatingTaskIds.includes(sub.taskId)) {
          existing.originatingTaskIds.push(sub.taskId);
        }
        existing.evidence = dedupeEvidence([
          ...existing.evidence,
          ...finding.evidence,
        ]);
      } else {
        const id = `C${String(nextIndex++).padStart(3, "0")}`;
        byKey.set(key, {
          id,
          fingerprint: finding.fingerprint,
          title: finding.title,
          severity: finding.severity,
          anchorId: finding.anchorId,
          location: finding.location,
          symbol: finding.symbol,
          body: finding.body,
          suggestion: finding.suggestion,
          evidence: dedupeEvidence(finding.evidence),
          originatingTaskIds: [sub.taskId],
        });
      }
    }
  }

  return [...byKey.values()];
}

export function decideCandidate(
  candidateId: string,
  verdicts: readonly ValidatorSubmission[],
  options?: { expectedValidators?: number },
): CandidateDecision {
  const expected = options?.expectedValidators ?? 2;
  const primaryVerdicts = verdicts.filter(
    (v) => v.role === "evidence_validator" || v.role === "adversarial_validator",
  );
  const tieBreaker = verdicts.find((v) => v.role === "tie_breaker");

  if (primaryVerdicts.length < expected) {
    return {
      candidateId,
      decision: "incomplete",
      reasons: [
        `Expected ${expected} independent validator verdicts, received ${primaryVerdicts.length}.`,
      ],
      verdicts: [...verdicts],
    };
  }

  const statuses = primaryVerdicts.map((v) => v.status);
  const confirmedCount = statuses.filter((s) => s === "confirmed").length;
  const rejectedCount = statuses.filter((s) => s === "rejected").length;
  const uncertainCount = statuses.filter((s) => s === "uncertain").length;

  if (confirmedCount === 2) {
    const allIntroduced = primaryVerdicts.every((v) => v.introducedByChange);
    const allHaveEvidence = primaryVerdicts.every((v) => v.evidence.length > 0);
    if (!allIntroduced) {
      return {
        candidateId,
        decision: "suppressed",
        reasons: ["Both validators confirmed behavior, but not as introduced by this change."],
        verdicts: [...verdicts],
      };
    }
    if (!allHaveEvidence) {
      return {
        candidateId,
        decision: "unresolved",
        reasons: ["Confirmation downgraded to unresolved due to missing cited evidence."],
        verdicts: [...verdicts],
      };
    }
    return {
      candidateId,
      decision: "accepted",
      reasons: ["Both independent validators confirmed the regression with cited evidence."],
      verdicts: [...verdicts],
    };
  }

  if (confirmedCount === 1 && (rejectedCount === 1 || uncertainCount === 1)) {
    if (tieBreaker) {
      if (
        tieBreaker.status === "confirmed" &&
        tieBreaker.introducedByChange &&
        tieBreaker.evidence.length > 0
      ) {
        return {
          candidateId,
          decision: "accepted",
          reasons: ["Tie-breaker resolved disagreement with verifiable evidence."],
          verdicts: [...verdicts],
        };
      }
      if (tieBreaker.status === "rejected") {
        return {
          candidateId,
          decision: "suppressed",
          reasons: ["Tie-breaker rejected the disputed claim."],
          verdicts: [...verdicts],
        };
      }
      return {
        candidateId,
        decision: "unresolved",
        reasons: ["Tie-breaker could not resolve disagreement with verifiable evidence."],
        verdicts: [...verdicts],
      };
    }
    return {
      candidateId,
      decision: "needs_tie_breaker",
      reasons: ["Validators disagreed (confirmed vs rejected/uncertain); tie-breaker required."],
      verdicts: [...verdicts],
    };
  }

  if (rejectedCount >= 1 && confirmedCount === 0) {
    return {
      candidateId,
      decision: "suppressed",
      reasons: ["Validators rejected the candidate claim."],
      verdicts: [...verdicts],
    };
  }

  return {
    candidateId,
    decision: "unresolved",
    reasons: ["Both validators returned uncertain; retained for manual inspection."],
    verdicts: [...verdicts],
  };
}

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
  let commentIndex = 1;
  for (const candidate of params.candidates) {
    const decision = decisionById.get(candidate.id);
    if (decision?.decision === "accepted") {
      let kind: ReviewComment["kind"] = "inline";
      let anchorId: string | null = candidate.anchorId;
      let location: Location | null = candidate.location;

      if (params.anchorById) {
        const matched = params.anchorById.get(candidate.anchorId);
        if (matched) {
          kind = "inline";
          anchorId = matched.id;
          location = resolveAnchorLocation(matched);
        } else {
          // Inline position unavailable in snapshot anchor map -> fall back to summary comment
          kind = "summary";
          anchorId = null;
          location = null;
        }
      }

      comments.push({
        id: `F${String(commentIndex++).padStart(3, "0")}`,
        fingerprint: candidate.fingerprint,
        kind,
        anchorId,
        location,
        severity: candidate.severity,
        body: candidate.body,
        evidence: candidate.evidence,
        decision: "accepted",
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

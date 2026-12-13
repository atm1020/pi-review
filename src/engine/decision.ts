import type {
  CandidateDecision,
  DecisionCompleteness,
  NormalizedVerdict,
  TieBreakerCompetingClaim,
  ValidatorFailureRecord,
  ValidatorSubmission,
} from "../contracts/index.js";

export interface DecideCandidateOptions {
  expectedValidators?: number;
  failures?: readonly ValidatorFailureRecord[];
  tieBreakerBudgetExhausted?: boolean;
  reachableImpact?: boolean;
}

const PRIMARY_ROLES = new Set(["evidence_validator", "adversarial_validator"] as const);

export function normalizeValidatorVerdict(
  verdict: ValidatorSubmission,
): NormalizedVerdict {
  const missingEvidence =
    verdict.status === "confirmed" && verdict.evidence.length === 0;
  return {
    taskId: verdict.taskId,
    candidateId: verdict.candidateId,
    role: verdict.role,
    originalStatus: verdict.status,
    effectiveStatus: missingEvidence ? "uncertain" : verdict.status,
    downgraded: missingEvidence,
    downgradeReason: missingEvidence
      ? "Missing cited evidence downgraded confirmation to uncertain."
      : undefined,
    introducedByChange: verdict.introducedByChange,
    evidenceCount: verdict.evidence.length,
    counterevidenceCount: verdict.counterevidence.length,
    rationale: verdict.rationale,
  };
}

/**
 * Builds anonymized competing technical claims for a fresh tie-breaker process.
 * Strips validator roles, vote counts, statuses, and task IDs, and sorts
 * deterministically by technical content so array position does not reveal role.
 */
export function buildTieBreakerClaims(
  verdicts: readonly ValidatorSubmission[],
): TieBreakerCompetingClaim[] {
  const primary = verdicts.filter(
    (v) => v.role === "evidence_validator" || v.role === "adversarial_validator",
  );

  const sorted = [...primary].sort((a, b) => {
    const rationaleCmp = a.rationale.localeCompare(b.rationale);
    if (rationaleCmp !== 0) return rationaleCmp;
    const evCmp = JSON.stringify(a.evidence).localeCompare(JSON.stringify(b.evidence));
    if (evCmp !== 0) return evCmp;
    return JSON.stringify(a.counterevidence).localeCompare(
      JSON.stringify(b.counterevidence),
    );
  });

  return sorted.map((v, idx) => ({
    claimId: `claim-${String.fromCharCode(65 + idx)}`,
    rationale: v.rationale,
    evidence: [...v.evidence],
    counterevidence: [...v.counterevidence],
  }));
}

export function formatDecisionRecord(params: {
  candidateId: string;
  decision: CandidateDecision["decision"];
  completeness: DecisionCompleteness;
  preExisting: boolean;
  tieBreakerInvoked: boolean;
  budgetExhausted: boolean;
  normalizedVerdicts: readonly NormalizedVerdict[];
  failures: readonly ValidatorFailureRecord[];
  reasons: readonly string[];
}): string {
  const flags: string[] = [params.completeness];
  if (params.preExisting) flags.push("pre_existing");
  if (params.tieBreakerInvoked) flags.push("tie_breaker");
  if (params.budgetExhausted) flags.push("budget_exhausted");

  const lines: string[] = [
    `Candidate ${params.candidateId}: ${params.decision.toUpperCase()} (${flags.join(", ")})`,
  ];

  if (params.normalizedVerdicts.length > 0) {
    const verdictSummaries = params.normalizedVerdicts.map((v) => {
      const downgradeNote = v.downgraded
        ? ` [downgraded from ${v.originalStatus}: missing evidence]`
        : "";
      return `${v.role}=${v.effectiveStatus}${downgradeNote} (introducedByChange=${v.introducedByChange}, evidence=${v.evidenceCount}, counterevidence=${v.counterevidenceCount})`;
    });
    lines.push(`Verdicts: ${verdictSummaries.join("; ")}`);
  } else {
    lines.push("Verdicts: none");
  }

  if (params.failures.length > 0) {
    const failureSummaries = params.failures.map(
      (f) => `${f.role}=${f.status} (attempts=${f.attempts}): ${f.error}`,
    );
    lines.push(`Failures: ${failureSummaries.join("; ")}`);
  }

  lines.push(`Reasons: ${params.reasons.join(" | ")}`);
  return lines.join("\n");
}

function makeDecision(params: {
  candidateId: string;
  decision: CandidateDecision["decision"];
  completeness: DecisionCompleteness;
  preExisting: boolean;
  tieBreakerInvoked: boolean;
  budgetExhausted: boolean;
  reasons: string[];
  verdicts: readonly ValidatorSubmission[];
  normalizedVerdicts: readonly NormalizedVerdict[];
  failures: readonly ValidatorFailureRecord[];
}): CandidateDecision {
  const record = formatDecisionRecord({
    candidateId: params.candidateId,
    decision: params.decision,
    completeness: params.completeness,
    preExisting: params.preExisting,
    tieBreakerInvoked: params.tieBreakerInvoked,
    budgetExhausted: params.budgetExhausted,
    normalizedVerdicts: params.normalizedVerdicts,
    failures: params.failures,
    reasons: params.reasons,
  });

  return {
    candidateId: params.candidateId,
    decision: params.decision,
    completeness: params.completeness,
    preExisting: params.preExisting,
    tieBreakerInvoked: params.tieBreakerInvoked,
    budgetExhausted: params.budgetExhausted,
    reasons: params.reasons,
    record,
    verdicts: [...params.verdicts],
    normalizedVerdicts: [...params.normalizedVerdicts],
    failures: [...params.failures],
  };
}

export function decideCandidate(
  candidateId: string,
  verdicts: readonly ValidatorSubmission[],
  options?: DecideCandidateOptions,
): CandidateDecision {
  const expected = options?.expectedValidators ?? 2;
  const reachableImpact = options?.reachableImpact ?? true;
  const failures = [...(options?.failures ?? [])];

  const primaryRaw = verdicts.filter(
    (v) => v.role === "evidence_validator" || v.role === "adversarial_validator",
  );
  const tieBreakerRaw = verdicts.find((v) => v.role === "tie_breaker");

  // 1. Normalize all verdicts BEFORE consensus evaluation (missing evidence downgrades confirmed -> uncertain)
  const normalizedPrimary = primaryRaw.map(normalizeValidatorVerdict);
  const normalizedTieBreaker = tieBreakerRaw
    ? normalizeValidatorVerdict(tieBreakerRaw)
    : undefined;
  const normalizedVerdicts: NormalizedVerdict[] = [
    ...normalizedPrimary,
    ...(normalizedTieBreaker ? [normalizedTieBreaker] : []),
  ];

  const downgradeNotes = normalizedVerdicts
    .filter((v) => v.downgraded)
    .map(
      (v) =>
        `${v.role} confirmation downgraded to uncertain due to missing cited evidence.`,
    );

  const primaryFailures = failures.filter((f) =>
    PRIMARY_ROLES.has(f.role as "evidence_validator" | "adversarial_validator"),
  );
  const tieBreakerFailures = failures.filter((f) => f.role === "tie_breaker");
  const tieBreakerBudgetExhausted =
    options?.tieBreakerBudgetExhausted === true ||
    tieBreakerFailures.some((f) => f.status === "budget_exhausted");
  const tieBreakerExecFailures = tieBreakerFailures.filter(
    (f) => f.status !== "budget_exhausted",
  );

  // 2. Keep execution failures strictly separate from reasoning uncertainty.
  // Any missing or failed primary validator MUST mark the candidate 'incomplete' — never rejection or approval.
  const distinctPrimaryRoles = new Set(normalizedPrimary.map((v) => v.role));
  const missingDistinctRole = expected === 2 && distinctPrimaryRoles.size < 2;

  if (
    primaryFailures.length > 0 ||
    normalizedPrimary.length < expected ||
    missingDistinctRole
  ) {
    const reasons: string[] = [];
    for (const f of primaryFailures) {
      reasons.push(
        `Primary validator ${f.role} failed after ${f.attempts} attempt(s) (${f.status}): ${f.error}. Execution failures never count as rejection or approval.`,
      );
    }
    if (normalizedPrimary.length < expected || missingDistinctRole) {
      const missingRoles: string[] = [];
      if (expected === 2) {
        if (!distinctPrimaryRoles.has("evidence_validator")) {
          missingRoles.push("evidence_validator");
        }
        if (!distinctPrimaryRoles.has("adversarial_validator")) {
          missingRoles.push("adversarial_validator");
        }
      }
      const missingDetail =
        missingRoles.length > 0 ? ` (missing: ${missingRoles.join(", ")})` : "";
      reasons.push(
        `Expected ${expected} independent primary validator verdicts, received ${normalizedPrimary.length}${missingDetail}; marked incomplete (never counts as rejection or approval).`,
      );
    }
    return makeDecision({
      candidateId,
      decision: "incomplete",
      completeness: "incomplete",
      preExisting: false,
      tieBreakerInvoked: Boolean(
        normalizedTieBreaker || tieBreakerExecFailures.length > 0,
      ),
      budgetExhausted:
        primaryFailures.some((f) => f.status === "budget_exhausted") ||
        tieBreakerBudgetExhausted,
      reasons,
      verdicts,
      normalizedVerdicts,
      failures,
    });
  }

  // Helper for resolving any disagreement via conditional tie-breaker
  const resolveDisagreement = (disputeSummary: string): CandidateDecision => {
    if (tieBreakerExecFailures.length > 0 && !normalizedTieBreaker) {
      const reasons = [
        ...downgradeNotes,
        ...tieBreakerExecFailures.map(
          (f) =>
            `Tie-breaker failed after ${f.attempts} attempt(s) (${f.status}): ${f.error}. Execution failures never count as rejection or approval.`,
        ),
      ];
      return makeDecision({
        candidateId,
        decision: "incomplete",
        completeness: "incomplete",
        preExisting: false,
        tieBreakerInvoked: true,
        budgetExhausted: tieBreakerBudgetExhausted,
        reasons,
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    if (normalizedTieBreaker) {
      if (normalizedTieBreaker.effectiveStatus === "confirmed") {
        if (!reachableImpact) {
          return makeDecision({
            candidateId,
            decision: "suppressed",
            completeness: "complete",
            preExisting: false,
            tieBreakerInvoked: true,
            budgetExhausted: false,
            reasons: [
              ...downgradeNotes,
              "Tie-breaker confirmed the condition, but impact is not reachable.",
            ],
            verdicts,
            normalizedVerdicts,
            failures,
          });
        }
        if (!normalizedTieBreaker.introducedByChange) {
          return makeDecision({
            candidateId,
            decision: "suppressed",
            completeness: "complete",
            preExisting: true,
            tieBreakerInvoked: true,
            budgetExhausted: false,
            reasons: [
              ...downgradeNotes,
              "Tie-breaker confirmed the issue as pre-existing (introducedByChange=false); tracked separately and not promoted to regression comments.",
            ],
            verdicts,
            normalizedVerdicts,
            failures,
          });
        }
        return makeDecision({
          candidateId,
          decision: "accepted",
          completeness: "complete",
          preExisting: false,
          tieBreakerInvoked: true,
          budgetExhausted: false,
          reasons: [
            ...downgradeNotes,
            "Tie-breaker resolved disagreement with verifiable evidence and demonstrated change.",
          ],
          verdicts,
          normalizedVerdicts,
          failures,
        });
      }

      if (normalizedTieBreaker.effectiveStatus === "rejected") {
        return makeDecision({
          candidateId,
          decision: "suppressed",
          completeness: "complete",
          preExisting: false,
          tieBreakerInvoked: true,
          budgetExhausted: false,
          reasons: [
            ...downgradeNotes,
            `Tie-breaker rejected the disputed claim: ${normalizedTieBreaker.rationale}`,
          ],
          verdicts,
          normalizedVerdicts,
          failures,
        });
      }

      return makeDecision({
        candidateId,
        decision: "unresolved",
        completeness: "complete",
        preExisting: false,
        tieBreakerInvoked: true,
        budgetExhausted: false,
        reasons: [
          ...downgradeNotes,
          "Tie-breaker could not resolve disagreement with verifiable evidence.",
        ],
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    if (tieBreakerBudgetExhausted) {
      return makeDecision({
        candidateId,
        decision: "unresolved",
        completeness: "complete",
        preExisting: false,
        tieBreakerInvoked: false,
        budgetExhausted: true,
        reasons: [
          ...downgradeNotes,
          `${disputeSummary} Validation budget exhausted before scheduling tie-breaker; unresolved finding cannot be promoted.`,
        ],
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    return makeDecision({
      candidateId,
      decision: "needs_tie_breaker",
      completeness: "complete",
      preExisting: false,
      tieBreakerInvoked: false,
      budgetExhausted: false,
      reasons: [...downgradeNotes, `${disputeSummary} Fresh tie-breaker required.`],
      verdicts,
      normalizedVerdicts,
      failures,
    });
  };

  // 3. Deterministic consensus matrix on normalized effective statuses (order-independent)
  const confirmed = normalizedPrimary.filter(
    (v) => v.effectiveStatus === "confirmed",
  );
  const rejected = normalizedPrimary.filter(
    (v) => v.effectiveStatus === "rejected",
  );
  const uncertain = normalizedPrimary.filter(
    (v) => v.effectiveStatus === "uncertain",
  );

  // confirmed + confirmed
  if (confirmed.length === 2) {
    if (!reachableImpact) {
      return makeDecision({
        candidateId,
        decision: "suppressed",
        completeness: "complete",
        preExisting: false,
        tieBreakerInvoked: false,
        budgetExhausted: false,
        reasons: [
          "Both independent validators confirmed the condition, but impact is not reachable.",
        ],
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    const introducedCount = confirmed.filter((v) => v.introducedByChange).length;
    if (introducedCount === 2) {
      return makeDecision({
        candidateId,
        decision: "accepted",
        completeness: "complete",
        preExisting: false,
        tieBreakerInvoked: false,
        budgetExhausted: false,
        reasons: [
          "Both independent validators confirmed the regression with cited evidence and demonstrated change.",
        ],
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    if (introducedCount === 0) {
      return makeDecision({
        candidateId,
        decision: "suppressed",
        completeness: "complete",
        preExisting: true,
        tieBreakerInvoked: false,
        budgetExhausted: false,
        reasons: [
          "Both independent validators confirmed the issue as pre-existing (introducedByChange=false); tracked separately and not promoted to regression comments.",
        ],
        verdicts,
        normalizedVerdicts,
        failures,
      });
    }

    // One says introducedByChange=true, the other says introducedByChange=false
    return resolveDisagreement(
      "Both validators confirmed the defect, but disagreed on whether it was introduced by this change.",
    );
  }

  // confirmed + rejected OR confirmed + uncertain (in either order)
  if (confirmed.length === 1 && (rejected.length === 1 || uncertain.length === 1)) {
    const otherStatus = rejected.length === 1 ? "rejected" : "uncertain";
    return resolveDisagreement(
      `Validators disagreed (confirmed vs ${otherStatus}).`,
    );
  }

  // rejected + rejected OR rejected + uncertain (in either order)
  if (rejected.length >= 1 && confirmed.length === 0) {
    const rejectionReasons = rejected.map((v) => `${v.role}: ${v.rationale}`);
    const summary =
      rejected.length === 2
        ? "Both independent validators rejected the candidate claim."
        : "Candidate claim suppressed (rejected vs uncertain).";
    return makeDecision({
      candidateId,
      decision: "suppressed",
      completeness: "complete",
      preExisting: false,
      tieBreakerInvoked: false,
      budgetExhausted: false,
      reasons: [...downgradeNotes, summary, ...rejectionReasons],
      verdicts,
      normalizedVerdicts,
      failures,
    });
  }

  // uncertain + uncertain
  return makeDecision({
    candidateId,
    decision: "unresolved",
    completeness: "complete",
    preExisting: false,
    tieBreakerInvoked: false,
    budgetExhausted: false,
    reasons: [
      ...downgradeNotes,
      "Both validators returned uncertain; retained for manual inspection.",
    ],
    verdicts,
    normalizedVerdicts,
    failures,
  });
}

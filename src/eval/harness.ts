import { createHash } from "node:crypto";
import type {
  Candidate,
  CandidateDecision,
  EvidenceRef,
  Location,
  Severity,
  TokenUsage,
} from "../contracts/index.js";
import {
  addTokenUsage,
  decideCandidate,
  deduplicateFindings,
  emptyTokenUsage,
} from "../engine/index.js";
import {
  createEvaluationFixtures,
  type EvalFixture,
  type EvalScenarioId,
  type GroundTruthDefect,
} from "./fixtures.js";

export const EVAL_VARIANT_IDS = [
  "single_investigator",
  "multi_investigator",
  "full_two_validator",
] as const;

export type EvalVariantId = (typeof EVAL_VARIANT_IDS)[number];

export interface EvaluatedFinding {
  findingId: string;
  candidateId: string;
  fingerprint: string;
  title: string;
  severity: Severity;
  anchorId: string;
  location: Location;
  body: string;
  suggestion?: string;
  evidence: EvidenceRef[];
  decision: CandidateDecision["decision"];
  matchedGroundTruthId: string | null;
  anchorAccurate: boolean;
}

export interface VariantFixtureResult {
  fixtureId: EvalScenarioId;
  variantId: EvalVariantId;
  snapshotRevision: string;
  laterFixCommitExcluded: boolean;
  contextLeakageDetected: boolean;
  status: "complete" | "incomplete" | "canceled";
  /** SHA-256 hash of the candidate list fed into decision/reporting (verifies candidate reuse). */
  candidateSetHash: string;
  candidates: Candidate[];
  decisions: CandidateDecision[];
  reportedFindings: EvaluatedFinding[];
  groundTruthCount: number;
  confirmedIssues: number;
  lostTruePositives: number;
  falsePositives: number;
  eligibleFileCount: number;
  inspectedEligibleFileCount: number;
  excludedFileCount: number;
  malformedTaskCount: number;
  firstRunUsage: TokenUsage;
  firstRunLatencyMs: number;
  resumedWork?: {
    resumedTasks: number;
    reusedTasks: number;
    usage: TokenUsage;
    latencyMs: number;
  };
}

export interface RunPhaseMetrics {
  runs: number;
  totalTokens: number;
  totalCost: number;
  p95LatencyMs: number;
}

export interface ResumedPhaseMetrics extends RunPhaseMetrics {
  resumedTasks: number;
  reusedTasks: number;
}

export interface VariantMetrics {
  variantId: EvalVariantId;
  totalReviews: number;
  totalGroundTruthDefects: number;
  confirmedIssues: number;
  lostTruePositives: number;
  knownDefectRecall: number;
  falsePositives: number;
  falsePositivesPerReview: number;
  fileCoverage: number;
  anchorAccuracy: number;
  totalTokens: number;
  totalCost: number;
  p95LatencyMs: number;
  firstRun: RunPhaseMetrics;
  resumed: ResumedPhaseMetrics;
}

export interface VerificationReuseCheck {
  fixtureId: EvalScenarioId;
  multiCandidateSetHash: string;
  fullCandidateSetHash: string;
  identicalCandidatesReused: boolean;
  candidateCount: number;
}

export interface VariantEvaluationResult {
  evaluatedAt: string;
  fixtureIds: EvalScenarioId[];
  variants: Record<EvalVariantId, VariantFixtureResult[]>;
  metrics: Record<EvalVariantId, VariantMetrics>;
  verificationReuse: VerificationReuseCheck[];
  allLaterFixesExcluded: boolean;
}

export interface EvaluateVariantsOptions {
  fixtures?: readonly EvalFixture[];
  variants?: readonly EvalVariantId[];
}

export function hashCandidateSet(candidates: readonly Candidate[]): string {
  const canonical = candidates.map((c) => ({
    id: c.id,
    fingerprint: c.fingerprint,
    anchorId: c.anchorId,
    location: c.location,
    severity: c.severity,
    originatingTaskIds: c.originatingTaskIds,
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function computeP95Latency(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(0.95 * sorted.length) - 1;
  const index = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[index]!;
}

function matchGroundTruth(
  candidate: Candidate,
  groundTruth: readonly GroundTruthDefect[],
): GroundTruthDefect | null {
  const fingerprints = new Set<string>([
    candidate.fingerprint,
    ...(candidate.mergedFingerprints ?? []),
  ]);
  for (const gt of groundTruth) {
    if (fingerprints.has(gt.fingerprint)) {
      return gt;
    }
  }
  return null;
}

function isAnchorAccurate(
  candidate: Candidate,
  fixture: EvalFixture,
  matchedGt: GroundTruthDefect | null,
): boolean {
  if (!fixture.validAnchorIds.includes(candidate.anchorId)) {
    return false;
  }
  if (matchedGt) {
    return (
      candidate.anchorId === matchedGt.anchorId &&
      candidate.location.newPath === matchedGt.filePath &&
      candidate.location.startLine === matchedGt.line
    );
  }
  return true;
}

function lookupValidationSpec(fixture: EvalFixture, candidate: Candidate) {
  if (fixture.validationByFingerprint[candidate.fingerprint]) {
    return fixture.validationByFingerprint[candidate.fingerprint]!;
  }
  for (const fp of candidate.mergedFingerprints ?? []) {
    if (fixture.validationByFingerprint[fp]) {
      return fixture.validationByFingerprint[fp]!;
    }
  }
  return undefined;
}

function buildEvaluatedFindings(
  fixture: EvalFixture,
  candidates: readonly Candidate[],
  decisions: readonly CandidateDecision[],
): EvaluatedFinding[] {
  const decisionById = new Map(decisions.map((d) => [d.candidateId, d]));
  const reported: EvaluatedFinding[] = [];
  let idx = 1;

  for (const candidate of candidates) {
    const decision = decisionById.get(candidate.id);
    if (!decision || decision.decision !== "accepted") continue;

    const matchedGt = matchGroundTruth(candidate, fixture.groundTruth);
    reported.push({
      findingId: `F${String(idx++).padStart(3, "0")}`,
      candidateId: candidate.id,
      fingerprint: candidate.fingerprint,
      title: candidate.title,
      severity: candidate.severity,
      anchorId: candidate.anchorId,
      location: candidate.location,
      body: candidate.body,
      suggestion: candidate.suggestion,
      evidence: candidate.evidence,
      decision: decision.decision,
      matchedGroundTruthId: matchedGt?.id ?? null,
      anchorAccurate: isAnchorAccurate(candidate, fixture, matchedGt),
    });
  }

  return reported;
}

function evaluateFixtureForVariant(
  fixture: EvalFixture,
  variantId: EvalVariantId,
  sharedMultiCandidates: readonly Candidate[],
): VariantFixtureResult {
  const candidates: Candidate[] =
    variantId === "single_investigator"
      ? deduplicateFindings(fixture.singleInvestigatorSubmissions)
      : [...sharedMultiCandidates];

  const candidateSetHash = hashCandidateSet(candidates);

  let decisions: CandidateDecision[];
  if (variantId === "full_two_validator") {
    decisions = candidates.map((candidate) => {
      const spec = lookupValidationSpec(fixture, candidate);
      const verdicts = (spec?.verdicts ?? []).map((v) => ({
        ...v,
        candidateId: candidate.id,
      }));
      const failures = (spec?.failures ?? []).map((f) => ({
        ...f,
        candidateId: candidate.id,
      }));
      return decideCandidate(candidate.id, verdicts, {
        expectedValidators: 2,
        failures,
        tieBreakerBudgetExhausted: spec?.tieBreakerBudgetExhausted ?? false,
      });
    });
  } else {
    // Unvalidated baselines accept all deduplicated candidates directly.
    decisions = candidates.map((candidate) => ({
      candidateId: candidate.id,
      decision: "accepted",
      completeness: "complete",
      preExisting: false,
      tieBreakerInvoked: false,
      budgetExhausted: false,
      reasons: ["Unvalidated investigator candidate accepted directly."],
      verdicts: [],
      normalizedVerdicts: [],
      failures: [],
    }));
  }

  const reportedFindings = buildEvaluatedFindings(fixture, candidates, decisions);

  const matchedGtInCandidates = new Set<string>();
  for (const c of candidates) {
    const gt = matchGroundTruth(c, fixture.groundTruth);
    if (gt) matchedGtInCandidates.add(gt.id);
  }

  const confirmedGtIds = new Set<string>();
  let falsePositives = 0;
  for (const finding of reportedFindings) {
    if (finding.matchedGroundTruthId) {
      confirmedGtIds.add(finding.matchedGroundTruthId);
    } else {
      falsePositives += 1;
    }
  }

  let lostTruePositives = 0;
  for (const gtId of matchedGtInCandidates) {
    if (!confirmedGtIds.has(gtId)) {
      lostTruePositives += 1;
    }
  }

  const inspectedEligibleFiles =
    variantId === "single_investigator"
      ? fixture.files.inspectedBySingle
      : fixture.files.inspectedByMulti;

  const firstRunUsage =
    variantId === "single_investigator"
      ? fixture.stageUsage.singleInvestigator
      : variantId === "multi_investigator"
        ? fixture.stageUsage.multiInvestigator
        : addTokenUsage(
            fixture.stageUsage.multiInvestigator,
            fixture.stageUsage.validation,
          );

  const firstRunLatencyMs =
    variantId === "single_investigator"
      ? fixture.stageLatencyMs.singleInvestigator
      : variantId === "multi_investigator"
        ? fixture.stageLatencyMs.multiInvestigator
        : fixture.stageLatencyMs.multiInvestigator + fixture.stageLatencyMs.validation;

  const status: VariantFixtureResult["status"] =
    variantId === "full_two_validator"
      ? fixture.expectedStatus
      : fixture.id === "cancellation"
        ? "canceled"
        : fixture.malformedInvestigatorTasks.length > 0 &&
            variantId === "multi_investigator"
          ? "incomplete"
          : "complete";

  const resumedWork =
    variantId === "full_two_validator" && fixture.resumedWork
      ? {
          resumedTasks: fixture.resumedWork.resumedTasks,
          reusedTasks: fixture.resumedWork.reusedTasks,
          usage: fixture.resumedWork.usage,
          latencyMs: fixture.resumedWork.latencyMs,
        }
      : undefined;

  return {
    fixtureId: fixture.id,
    variantId,
    snapshotRevision: fixture.snapshotRevision,
    laterFixCommitExcluded: fixture.laterFixCommitExcluded,
    contextLeakageDetected: false,
    status,
    candidateSetHash,
    candidates,
    decisions,
    reportedFindings,
    groundTruthCount: fixture.groundTruth.length,
    confirmedIssues: confirmedGtIds.size,
    lostTruePositives,
    falsePositives,
    eligibleFileCount: fixture.files.eligible.length,
    inspectedEligibleFileCount: inspectedEligibleFiles.length,
    excludedFileCount: fixture.files.excluded.length,
    malformedTaskCount: fixture.malformedInvestigatorTasks.length,
    firstRunUsage,
    firstRunLatencyMs,
    resumedWork,
  };
}

export function computeVariantMetrics(
  variantId: EvalVariantId,
  runs: readonly VariantFixtureResult[],
): VariantMetrics {
  let totalGroundTruthDefects = 0;
  let confirmedIssues = 0;
  let lostTruePositives = 0;
  let falsePositives = 0;
  let totalEligibleFiles = 0;
  let totalInspectedEligibleFiles = 0;
  let totalReportedFindings = 0;
  let accurateAnchorFindings = 0;

  let firstRunUsage = emptyTokenUsage();
  const firstRunLatencies: number[] = [];

  let resumedRuns = 0;
  let resumedTasks = 0;
  let reusedTasks = 0;
  let resumedUsage = emptyTokenUsage();
  const resumedLatencies: number[] = [];

  for (const run of runs) {
    totalGroundTruthDefects += run.groundTruthCount;
    confirmedIssues += run.confirmedIssues;
    lostTruePositives += run.lostTruePositives;
    falsePositives += run.falsePositives;
    totalEligibleFiles += run.eligibleFileCount;
    totalInspectedEligibleFiles += run.inspectedEligibleFileCount;

    for (const f of run.reportedFindings) {
      totalReportedFindings += 1;
      if (f.anchorAccurate) accurateAnchorFindings += 1;
    }

    firstRunUsage = addTokenUsage(firstRunUsage, run.firstRunUsage);
    firstRunLatencies.push(run.firstRunLatencyMs);

    if (run.resumedWork) {
      resumedRuns += 1;
      resumedTasks += run.resumedWork.resumedTasks;
      reusedTasks += run.resumedWork.reusedTasks;
      resumedUsage = addTokenUsage(resumedUsage, run.resumedWork.usage);
      resumedLatencies.push(run.resumedWork.latencyMs);
    }
  }

  const totalUsage = addTokenUsage(firstRunUsage, resumedUsage);
  const knownDefectRecall =
    totalGroundTruthDefects > 0
      ? Number((confirmedIssues / totalGroundTruthDefects).toFixed(4))
      : 1;
  const falsePositivesPerReview =
    runs.length > 0 ? Number((falsePositives / runs.length).toFixed(4)) : 0;
  const fileCoverage =
    totalEligibleFiles > 0
      ? Number((totalInspectedEligibleFiles / totalEligibleFiles).toFixed(4))
      : 1;
  const anchorAccuracy =
    totalReportedFindings > 0
      ? Number((accurateAnchorFindings / totalReportedFindings).toFixed(4))
      : 1;

  return {
    variantId,
    totalReviews: runs.length,
    totalGroundTruthDefects,
    confirmedIssues,
    lostTruePositives,
    knownDefectRecall,
    falsePositives,
    falsePositivesPerReview,
    fileCoverage,
    anchorAccuracy,
    totalTokens: totalUsage.totalTokens,
    totalCost: totalUsage.costTotal,
    p95LatencyMs: computeP95Latency(firstRunLatencies),
    firstRun: {
      runs: runs.length,
      totalTokens: firstRunUsage.totalTokens,
      totalCost: firstRunUsage.costTotal,
      p95LatencyMs: computeP95Latency(firstRunLatencies),
    },
    resumed: {
      runs: resumedRuns,
      resumedTasks,
      reusedTasks,
      totalTokens: resumedUsage.totalTokens,
      totalCost: resumedUsage.costTotal,
      p95LatencyMs: computeP95Latency(resumedLatencies),
    },
  };
}

export function evaluateVariants(
  options: EvaluateVariantsOptions = {},
): VariantEvaluationResult {
  const fixtures = options.fixtures ?? createEvaluationFixtures();
  const variantIds = options.variants ?? EVAL_VARIANT_IDS;

  const variants: Record<EvalVariantId, VariantFixtureResult[]> = {
    single_investigator: [],
    multi_investigator: [],
    full_two_validator: [],
  };
  const verificationReuse: VerificationReuseCheck[] = [];

  for (const fixture of fixtures) {
    // Produce deduplicated candidates once from multi-investigator discovery
    // and reuse the exact same candidate set for full_two_validator.
    const sharedMultiCandidates = deduplicateFindings(
      fixture.multiInvestigatorSubmissions,
    );

    let multiResult: VariantFixtureResult | undefined;
    let fullResult: VariantFixtureResult | undefined;

    for (const variantId of variantIds) {
      const result = evaluateFixtureForVariant(
        fixture,
        variantId,
        sharedMultiCandidates,
      );
      variants[variantId].push(result);
      if (variantId === "multi_investigator") multiResult = result;
      if (variantId === "full_two_validator") fullResult = result;
    }

    if (multiResult && fullResult) {
      verificationReuse.push({
        fixtureId: fixture.id,
        multiCandidateSetHash: multiResult.candidateSetHash,
        fullCandidateSetHash: fullResult.candidateSetHash,
        identicalCandidatesReused:
          multiResult.candidateSetHash === fullResult.candidateSetHash,
        candidateCount: sharedMultiCandidates.length,
      });
    }
  }

  const metrics: Record<EvalVariantId, VariantMetrics> = {
    single_investigator: computeVariantMetrics(
      "single_investigator",
      variants.single_investigator,
    ),
    multi_investigator: computeVariantMetrics(
      "multi_investigator",
      variants.multi_investigator,
    ),
    full_two_validator: computeVariantMetrics(
      "full_two_validator",
      variants.full_two_validator,
    ),
  };

  const allLaterFixesExcluded = fixtures.every((f) => f.laterFixCommitExcluded);

  return {
    evaluatedAt: new Date().toISOString(),
    fixtureIds: fixtures.map((f) => f.id),
    variants,
    metrics,
    verificationReuse,
    allLaterFixesExcluded,
  };
}

export interface BlindedAdjudicationItem {
  blindedId: string;
  fixtureId: EvalScenarioId;
  snapshotRevision: string;
  severity: Severity;
  title: string;
  anchorId: string;
  location: Location;
  body: string;
  suggestion?: string;
  evidence: EvidenceRef[];
}

export interface BlindedAdjudicationPacket {
  schemaVersion: "1.0";
  exportedAt: string;
  itemCount: number;
  items: BlindedAdjudicationItem[];
}

export interface UnblindingKeyEntry {
  blindedId: string;
  fixtureId: EvalScenarioId;
  variantId: EvalVariantId;
  originalFindingId: string;
  candidateId: string;
  fingerprint: string;
  decision: CandidateDecision["decision"];
}

export interface UnblindingKey {
  schemaVersion: "1.0";
  saltHash: string;
  entries: Record<string, UnblindingKeyEntry>;
}

export interface BlindedAdjudicationExport {
  packet: BlindedAdjudicationPacket;
  unblindingKey: UnblindingKey;
}

/**
 * Exports findings for blinded human adjudication.
 * Strips all variant names and internal pipeline metadata from the packet,
 * shuffles deterministically using a salted hash, and returns a separate unblinding key.
 */
export function exportBlindedAdjudication(
  evalResult: VariantEvaluationResult,
  options: { salt?: string } = {},
): BlindedAdjudicationExport {
  const salt = options.salt ?? "pi-review-blind-v1";
  const saltHash = createHash("sha256").update(salt).digest("hex").slice(0, 16);

  interface RawEntry {
    sortKey: string;
    fixtureId: EvalScenarioId;
    snapshotRevision: string;
    variantId: EvalVariantId;
    finding: EvaluatedFinding;
  }

  const rawEntries: RawEntry[] = [];
  for (const variantId of EVAL_VARIANT_IDS) {
    for (const run of evalResult.variants[variantId]) {
      for (const finding of run.reportedFindings) {
        const sortKey = createHash("sha256")
          .update(`${salt}|${run.fixtureId}|${variantId}|${finding.findingId}|${finding.fingerprint}`)
          .digest("hex");
        rawEntries.push({
          sortKey,
          fixtureId: run.fixtureId,
          snapshotRevision: run.snapshotRevision,
          variantId,
          finding,
        });
      }
    }
  }

  // Deterministic order independent of variant name or insertion order
  rawEntries.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const items: BlindedAdjudicationItem[] = [];
  const entries: Record<string, UnblindingKeyEntry> = {};

  rawEntries.forEach((entry, idx) => {
    const blindedId = `BLIND-${String(idx + 1).padStart(3, "0")}`;
    items.push({
      blindedId,
      fixtureId: entry.fixtureId,
      snapshotRevision: entry.snapshotRevision,
      severity: entry.finding.severity,
      title: entry.finding.title,
      anchorId: entry.finding.anchorId,
      location: entry.finding.location,
      body: entry.finding.body,
      ...(entry.finding.suggestion ? { suggestion: entry.finding.suggestion } : {}),
      evidence: entry.finding.evidence,
    });
    entries[blindedId] = {
      blindedId,
      fixtureId: entry.fixtureId,
      variantId: entry.variantId,
      originalFindingId: entry.finding.findingId,
      candidateId: entry.finding.candidateId,
      fingerprint: entry.finding.fingerprint,
      decision: entry.finding.decision,
    };
  });

  return {
    packet: {
      schemaVersion: "1.0",
      exportedAt: new Date().toISOString(),
      itemCount: items.length,
      items,
    },
    unblindingKey: {
      schemaVersion: "1.0",
      saltHash,
      entries,
    },
  };
}

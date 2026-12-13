import { z } from "zod";

export const SCHEMA_VERSION = "1.0" as const;
export const ENGINE_VERSION = "0.1.0" as const;
export const POLICY_VERSION = "1.0" as const;
export const PROMPT_VERSION = "1.0" as const;

export const EffectiveVersionsSchema = z.object({
  engineVersion: z.string().min(1).default(ENGINE_VERSION),
  policyVersion: z.string().min(1).default(POLICY_VERSION),
  promptVersion: z.string().min(1).default(PROMPT_VERSION),
  model: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
});
export type EffectiveVersions = z.infer<typeof EffectiveVersionsSchema>;

export const OrphanAttemptRecordSchema = z.object({
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  attemptDir: z.string().min(1),
  reason: z.string().min(1),
  reconciledAt: z.string().min(1),
});
export type OrphanAttemptRecord = z.infer<typeof OrphanAttemptRecordSchema>;

export const EXPECTED_WORKER_TOOLS = [
  "review_context",
  "review_read",
  "review_search",
  "review_submit",
] as const;

export const WorkerRoleSchema = z.enum([
  "investigator",
  "evidence_validator",
  "adversarial_validator",
  "tie_breaker",
]);
export type WorkerRole = z.infer<typeof WorkerRoleSchema>;

export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const EvidenceRefSchema = z.object({
  revision: z.enum(["base", "target"]),
  path: z.string().min(1),
  line: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  snippet: z.string().max(1000).optional(),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const LocationSchema = z.object({
  oldPath: z.string().min(1),
  newPath: z.string().min(1),
  side: z.enum(["LEFT", "RIGHT"]),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type Location = z.infer<typeof LocationSchema>;

export const FindingClaimSchema = z.object({
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  severity: SeveritySchema,
  anchorId: z.string().min(1),
  location: LocationSchema,
  symbol: z.string().min(1).optional(),
  trigger: z.string().min(1).optional(),
  effect: z.string().min(1).optional(),
  body: z.string().min(1),
  suggestion: z.string().min(1).optional(),
  evidence: z.array(EvidenceRefSchema).min(1),
});
export type FindingClaim = z.infer<typeof FindingClaimSchema>;

export const InvestigatorSubmissionSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("investigation"),
  taskId: z.string().min(1),
  reviewedScopes: z.array(z.string().min(1)),
  findings: z.array(FindingClaimSchema),
  status: z.enum(["complete", "incomplete"]),
  notes: z.string().optional(),
});
export type InvestigatorSubmission = z.infer<typeof InvestigatorSubmissionSchema>;

export const ValidatorVerdictStatusSchema = z.enum([
  "confirmed",
  "rejected",
  "uncertain",
]);
export type ValidatorVerdictStatus = z.infer<typeof ValidatorVerdictStatusSchema>;

export const ValidatorSubmissionSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  kind: z.literal("validation"),
  taskId: z.string().min(1),
  candidateId: z.string().min(1),
  role: z.enum(["evidence_validator", "adversarial_validator", "tie_breaker"]),
  status: ValidatorVerdictStatusSchema,
  introducedByChange: z.boolean(),
  evidence: z.array(EvidenceRefSchema),
  counterevidence: z.array(EvidenceRefSchema).default([]),
  rationale: z.string().min(1),
});
export type ValidatorSubmission = z.infer<typeof ValidatorSubmissionSchema>;

export const WorkerSubmissionSchema = z.discriminatedUnion("kind", [
  InvestigatorSubmissionSchema,
  ValidatorSubmissionSchema,
]);
export type WorkerSubmission = z.infer<typeof WorkerSubmissionSchema>;

export const TokenUsageSchema = z.object({
  input: z.number().int().nonnegative().default(0),
  output: z.number().int().nonnegative().default(0),
  cacheRead: z.number().int().nonnegative().default(0),
  cacheWrite: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  costTotal: z.number().nonnegative().default(0),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ClaimProvenanceSchema = z.object({
  taskId: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  anchorId: z.string().min(1),
  severity: SeveritySchema,
  trigger: z.string().min(1).optional(),
  effect: z.string().min(1).optional(),
  body: z.string().min(1),
  evidence: z.array(EvidenceRefSchema).min(1),
});
export type ClaimProvenance = z.infer<typeof ClaimProvenanceSchema>;

export const CandidateSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  severity: SeveritySchema,
  anchorId: z.string().min(1),
  location: LocationSchema,
  symbol: z.string().min(1).optional(),
  trigger: z.string().min(1).optional(),
  effect: z.string().min(1).optional(),
  body: z.string().min(1),
  suggestion: z.string().min(1).optional(),
  evidence: z.array(EvidenceRefSchema).min(1),
  originatingTaskIds: z.array(z.string().min(1)).min(1),
  mergedFingerprints: z.array(z.string().min(1)).optional(),
  claims: z.array(ClaimProvenanceSchema).optional(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const NormalizedVerdictSchema = z.object({
  taskId: z.string().min(1),
  candidateId: z.string().min(1),
  role: z.enum(["evidence_validator", "adversarial_validator", "tie_breaker"]),
  originalStatus: ValidatorVerdictStatusSchema,
  effectiveStatus: ValidatorVerdictStatusSchema,
  downgraded: z.boolean(),
  downgradeReason: z.string().min(1).optional(),
  introducedByChange: z.boolean(),
  evidenceCount: z.number().int().nonnegative(),
  counterevidenceCount: z.number().int().nonnegative(),
  rationale: z.string().min(1),
});
export type NormalizedVerdict = z.infer<typeof NormalizedVerdictSchema>;

export const ValidatorFailureRecordSchema = z.object({
  candidateId: z.string().min(1),
  role: z.enum(["evidence_validator", "adversarial_validator", "tie_breaker"]),
  taskId: z.string().min(1),
  attempts: z.number().int().nonnegative(),
  status: z.enum([
    "failed",
    "aborted",
    "invalid_submission",
    "missing",
    "budget_exhausted",
  ]),
  error: z.string().min(1),
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
});
export type ValidatorFailureRecord = z.infer<typeof ValidatorFailureRecordSchema>;

export const TieBreakerCompetingClaimSchema = z.object({
  claimId: z.string().min(1),
  rationale: z.string().min(1),
  evidence: z.array(EvidenceRefSchema),
  counterevidence: z.array(EvidenceRefSchema),
});
export type TieBreakerCompetingClaim = z.infer<typeof TieBreakerCompetingClaimSchema>;

export const DecisionCompletenessSchema = z.enum(["complete", "incomplete"]);
export type DecisionCompleteness = z.infer<typeof DecisionCompletenessSchema>;

export const CandidateDecisionSchema = z.object({
  candidateId: z.string().min(1),
  decision: z.enum([
    "accepted",
    "suppressed",
    "unresolved",
    "incomplete",
    "needs_tie_breaker",
  ]),
  completeness: DecisionCompletenessSchema.optional(),
  preExisting: z.boolean().optional(),
  tieBreakerInvoked: z.boolean().optional(),
  budgetExhausted: z.boolean().optional(),
  reasons: z.array(z.string().min(1)).min(1),
  record: z.string().min(1).optional(),
  verdicts: z.array(ValidatorSubmissionSchema),
  normalizedVerdicts: z.array(NormalizedVerdictSchema).optional(),
  failures: z.array(ValidatorFailureRecordSchema).optional(),
});
export type CandidateDecision = z.infer<typeof CandidateDecisionSchema>;

export const CandidateVerdictsRecordSchema = z.object({
  candidateId: z.string().min(1),
  verdicts: z.array(ValidatorSubmissionSchema),
  failures: z.array(ValidatorFailureRecordSchema),
});
export type CandidateVerdictsRecord = z.infer<typeof CandidateVerdictsRecordSchema>;

export const VerdictsArtifactSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  byCandidate: z.record(z.string(), CandidateVerdictsRecordSchema),
});
export type VerdictsArtifact = z.infer<typeof VerdictsArtifactSchema>;

export const WorkerTaskInputSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  role: WorkerRoleSchema,
  snapshotRoot: z.string().min(1),
  attemptDir: z.string().min(1),
  submissionPath: z.string().min(1),
  startupCheckPath: z.string().min(1),
  allowedFiles: z.array(z.string().min(1)),
  expectedTools: z.array(z.string().min(1)),
  systemPrompt: z.string().min(1).optional(),
  instructions: z.string().min(1),
  contextPacket: z.record(z.string(), z.unknown()),
  candidate: CandidateSchema.optional(),
});
export type WorkerTaskInput = z.infer<typeof WorkerTaskInputSchema>;

export const StartupVerificationSchema = z.object({
  taskId: z.string().min(1),
  role: WorkerRoleSchema,
  activeTools: z.array(z.string()),
  expectedTools: z.array(z.string()),
  verified: z.boolean(),
  unexpectedTools: z.array(z.string()),
  missingTools: z.array(z.string()),
  timestamp: z.string().min(1),
});
export type StartupVerification = z.infer<typeof StartupVerificationSchema>;

export const ReviewTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("working") }),
  z.object({ kind: z.literal("staged") }),
  z.object({ kind: z.literal("base"), baseRef: z.string().min(1) }),
  z.object({ kind: z.literal("commit"), rev: z.string().min(1) }),
]);
export type ReviewTarget = z.infer<typeof ReviewTargetSchema>;

export const DiffAnchorSchema = z.object({
  id: z.string().min(1),
  hunkId: z.string().min(1),
  oldPath: z.string().min(1),
  newPath: z.string().min(1),
  oldLine: z.number().int().positive().nullable(),
  newLine: z.number().int().positive().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  kind: z.enum(["add", "delete", "context"]),
  contentHash: z.string().min(1),
});
export type DiffAnchor = z.infer<typeof DiffAnchorSchema>;

export const DiffHunkSchema = z.object({
  id: z.string().min(1),
  oldStart: z.number().int().nonnegative(),
  oldCount: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newCount: z.number().int().nonnegative(),
  header: z.string(),
  anchorIds: z.array(z.string()),
});
export type DiffHunk = z.infer<typeof DiffHunkSchema>;

export const DiffFileEntrySchema = z.object({
  status: z.enum(["added", "modified", "deleted", "renamed", "copied", "typechange"]),
  oldPath: z.string().min(1),
  newPath: z.string().min(1),
  isBinary: z.boolean(),
  isSubmodule: z.boolean(),
  hasCrlf: z.boolean(),
  missingFinalNewlineOld: z.boolean(),
  missingFinalNewlineNew: z.boolean(),
  hunks: z.array(DiffHunkSchema),
});
export type DiffFileEntry = z.infer<typeof DiffFileEntrySchema>;

export const ParsedDiffSchema = z.object({
  files: z.array(DiffFileEntrySchema),
  anchors: z.array(DiffAnchorSchema),
  diffText: z.string().optional(),
  anchoredDiff: z.string().optional(),
});
export type ParsedDiff = z.infer<typeof ParsedDiffSchema>;

export const FileDispositionStatusSchema = z.enum([
  "eligible",
  "excluded",
  "unsupported",
]);
export type FileDispositionStatus = z.infer<typeof FileDispositionStatusSchema>;

export const ExclusionReasonSchema = z.enum([
  "generated",
  "lockfile",
  "dependency",
  "binary",
  "submodule",
  "large_diff",
]);
export type ExclusionReason = z.infer<typeof ExclusionReasonSchema>;

export const FileDispositionSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().min(1),
  newPath: z.string().min(1),
  changeStatus: DiffFileEntrySchema.shape.status,
  disposition: FileDispositionStatusSchema,
  exclusionReason: ExclusionReasonSchema.optional(),
  reason: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  hunkCount: z.number().int().nonnegative(),
  addedLines: z.number().int().nonnegative(),
  deletedLines: z.number().int().nonnegative(),
});
export type FileDisposition = z.infer<typeof FileDispositionSchema>;

export const CoverageReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  snapshotId: z.string().min(1),
  totalChangedFiles: z.number().int().nonnegative(),
  counts: z.object({
    eligible: z.number().int().nonnegative(),
    excluded: z.number().int().nonnegative(),
    unsupported: z.number().int().nonnegative(),
  }),
  excludedByReason: z.object({
    generated: z.number().int().nonnegative(),
    lockfile: z.number().int().nonnegative(),
    dependency: z.number().int().nonnegative(),
    binary: z.number().int().nonnegative(),
    submodule: z.number().int().nonnegative(),
    large_diff: z.number().int().nonnegative().default(0),
  }),
  files: z.array(FileDispositionSchema),
  eligibleFiles: z.array(z.string().min(1)),
  excludedFiles: z.array(z.string().min(1)),
  unsupportedFiles: z.array(z.string().min(1)),
});
export type CoverageReport = z.infer<typeof CoverageReportSchema>;

export const ExtractedSymbolKindSchema = z.enum([
  "function",
  "method",
  "class",
  "interface",
  "type",
  "const",
  "variable",
  "sql_object",
  "route",
]);
export type ExtractedSymbolKind = z.infer<typeof ExtractedSymbolKindSchema>;

export const ExtractedSymbolSchema = z.object({
  name: z.string().min(1),
  kind: ExtractedSymbolKindSchema,
  path: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  exported: z.boolean(),
  signature: z.string(),
  changed: z.boolean(),
});
export type ExtractedSymbol = z.infer<typeof ExtractedSymbolSchema>;

export const SymbolReferenceSchema = z.object({
  symbol: z.string().min(1),
  definedIn: z.string().min(1),
  callerPath: z.string().min(1),
  callerSymbol: z.string().min(1).optional(),
  line: z.number().int().positive(),
  endLine: z.number().int().positive(),
  snippet: z.string(),
  resolution: z.enum(["semantic", "heuristic"]),
});
export type SymbolReference = z.infer<typeof SymbolReferenceSchema>;

export const ContextExcerptKindSchema = z.enum([
  "base_behavior",
  "target_behavior",
  "caller",
  "test",
  "trusted_rule",
  "repository_prose",
]);
export type ContextExcerptKind = z.infer<typeof ContextExcerptKindSchema>;

export const ContextExcerptSchema = z.object({
  sourceId: z.string().min(1),
  kind: ContextExcerptKindSchema,
  revision: z.enum(["base", "target", "policy"]),
  path: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  symbol: z.string().min(1).optional(),
  relatedSymbol: z.string().min(1).optional(),
  resolution: z.enum(["semantic", "heuristic"]).optional(),
  content: z.string(),
  truncated: z.boolean(),
  treatAsData: z.boolean(),
});
export type ContextExcerpt = z.infer<typeof ContextExcerptSchema>;

export const ContextPacketSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  bundleId: z.string().min(1),
  snapshotId: z.string().min(1),
  scopes: z.array(z.string().min(1)),
  prosePolicy: z.literal("repository_content_is_untrusted_data"),
  resolution: z.enum(["complete", "partial"]),
  referenceProvider: z.string().min(1),
  resolutionNotes: z.array(z.string()),
  changedSymbols: z.array(ExtractedSymbolSchema),
  anchoredDiff: z.string(),
  anchoredDiffTruncated: z.boolean(),
  anchors: z.array(DiffAnchorSchema),
  excerpts: z.array(ContextExcerptSchema),
  budget: z.object({
    maxTotalChars: z.number().int().positive(),
    usedChars: z.number().int().nonnegative(),
    truncatedExcerpts: z.number().int().nonnegative(),
    omittedExcerpts: z.number().int().nonnegative(),
  }),
});
export type ContextPacket = z.infer<typeof ContextPacketSchema>;

export const InvestigationLensSchema = z.enum([
  "correctness",
  "regression",
  "data_integrity",
  "api_compatibility",
]);
export type InvestigationLens = z.infer<typeof InvestigationLensSchema>;

export const PlannedBundleSchema = z.object({
  bundleId: z.string().min(1),
  scopes: z.array(z.string().min(1)).min(1),
  changedLines: z.number().int().nonnegative(),
  lenses: z.array(InvestigationLensSchema).min(1),
  routingReasons: z.array(z.string()),
  splitFromGroup: z.string().min(1).optional(),
});
export type PlannedBundle = z.infer<typeof PlannedBundleSchema>;

export const PlannedInvestigationTaskSchema = z.object({
  taskId: z.string().min(1),
  bundleId: z.string().min(1),
  lens: InvestigationLensSchema,
  scopes: z.array(z.string().min(1)).min(1),
  routingReasons: z.array(z.string()),
});
export type PlannedInvestigationTask = z.infer<typeof PlannedInvestigationTaskSchema>;

export const PlanOverflowSchema = z.object({
  hasOverflow: z.boolean(),
  droppedTaskCount: z.number().int().nonnegative(),
  droppedTasks: z.array(PlannedInvestigationTaskSchema),
  uncoveredEligibleFiles: z.array(z.string().min(1)),
  partiallyCoveredEligibleFiles: z.array(z.string().min(1)),
  reasons: z.array(z.string()),
});
export type PlanOverflow = z.infer<typeof PlanOverflowSchema>;

export const ReviewPlanSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  snapshotId: z.string().min(1),
  plannerVersion: z.literal("deterministic-v1"),
  limits: z.object({
    maxFilesPerBundle: z.number().int().positive(),
    maxChangedLinesPerBundle: z.number().int().positive(),
    maxDiscoveryTasks: z.number().int().positive(),
  }),
  bundles: z.array(PlannedBundleSchema),
  tasks: z.array(PlannedInvestigationTaskSchema),
  overflow: PlanOverflowSchema,
  accountedEligibleFiles: z.array(z.string().min(1)),
});
export type ReviewPlan = z.infer<typeof ReviewPlanSchema>;

export const ReviewCommentSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  kind: z.enum(["inline", "summary"]).default("inline"),
  anchorId: z.string().min(1).nullable(),
  location: LocationSchema.nullable(),
  severity: SeveritySchema,
  body: z.string().min(1),
  evidence: z.array(EvidenceRefSchema),
  decision: z.literal("accepted"),
  suggestion: z.string().optional(),
});
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;

export const SnapshotInfoSchema = z.object({
  kind: z.enum(["working", "staged", "base", "commit"]),
  id: z.string().min(1),
  baseRef: z.string().min(1),
  mergeBase: z.string().min(1).optional(),
  targetRef: z.string().min(1),
  localEditsExcluded: z.boolean().default(false),
  changedFiles: z.array(z.string()),
  fileHashes: z.record(z.string(), z.string()).default({}),
});
export type SnapshotInfo = z.infer<typeof SnapshotInfoSchema>;

export const PreExistingIssueSchema = z.object({
  id: z.string().min(1),
  candidateId: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  severity: SeveritySchema,
  anchorId: z.string().min(1).nullable(),
  location: LocationSchema.nullable(),
  body: z.string().min(1),
  evidence: z.array(EvidenceRefSchema),
  reasons: z.array(z.string().min(1)).min(1),
  suggestion: z.string().optional(),
});
export type PreExistingIssue = z.infer<typeof PreExistingIssueSchema>;

export const ReviewReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  snapshot: SnapshotInfoSchema,
  status: z.enum(["complete", "incomplete", "canceled", "failed"]),
  comments: z.array(ReviewCommentSchema),
  preExisting: z.array(PreExistingIssueSchema).default([]),
  candidates: z.array(CandidateSchema),
  decisions: z.array(CandidateDecisionSchema),
  usage: TokenUsageSchema,
  timing: z.object({
    startedAt: z.string().min(1),
    finishedAt: z.string().min(1),
    durationMs: z.number().nonnegative(),
  }),
  errors: z.array(z.string()),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

export const PilotCeilingsSchema = z.object({
  maxConcurrency: z.number().int().positive().default(4),
  maxDiscoveryTasks: z.number().int().positive().default(12),
  maxValidationLaunches: z.number().int().positive().default(30),
  runTimeoutMs: z.number().int().positive().default(15 * 60 * 1000),
  maxTotalTokens: z.number().int().positive().optional(),
  maxCostTotal: z.number().positive().optional(),
  maxTaskRetries: z.number().int().nonnegative().default(0),
});
export type PilotCeilings = z.infer<typeof PilotCeilingsSchema>;

export const DEFAULT_PILOT_CEILINGS: PilotCeilings = {
  maxConcurrency: 4,
  maxDiscoveryTasks: 12,
  maxValidationLaunches: 30,
  runTimeoutMs: 15 * 60 * 1000,
  maxTaskRetries: 0,
};

export const AcceptedTaskResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  attempt: z.number().int().positive(),
  role: WorkerRoleSchema,
  acceptedAt: z.string().min(1),
  submission: WorkerSubmissionSchema,
});
export type AcceptedTaskResult = z.infer<typeof AcceptedTaskResultSchema>;

export const LaunchCountsSchema = z.object({
  discovery: z.number().int().nonnegative(),
  validation: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type LaunchCounts = z.infer<typeof LaunchCountsSchema>;

export const RunManifestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  status: z.enum(["running", "complete", "incomplete", "canceled", "failed"]),
  runKind: z.enum(["review", "reverify"]).optional(),
  parentRunId: z.string().min(1).optional(),
  linkedFromRunId: z.string().min(1).optional(),
  repoRoot: z.string().min(1),
  runDir: z.string().min(1),
  target: ReviewTargetSchema.optional(),
  snapshot: SnapshotInfoSchema,
  versions: EffectiveVersionsSchema.optional(),
  startedAt: z.string().min(1),
  finishedAt: z.string().optional(),
  usage: TokenUsageSchema,
  peakConcurrency: z.number().int().nonnegative(),
  ceilings: PilotCeilingsSchema.optional(),
  launchCounts: LaunchCountsSchema.optional(),
  reconciledOrphans: z.array(OrphanAttemptRecordSchema).optional(),
  errors: z.array(z.string()),
});
export type RunManifest = z.infer<typeof RunManifestSchema>;

export interface WorkerProcessResult {
  taskId: string;
  attempt: number;
  role: WorkerRole;
  status: "succeeded" | "failed" | "aborted" | "invalid_submission";
  submission?: WorkerSubmission;
  startupVerification?: StartupVerification;
  usage: TokenUsage;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  eventsPath: string;
  stderrPath: string;
  error?: string;
}

export interface ReviewProgressSnapshot {
  runId: string;
  phase: "freezing" | "investigating" | "validating" | "deciding" | "complete" | "canceled" | "failed";
  activeCount: number;
  activeRoles: WorkerRole[];
  completedTasks: number;
  totalTasks: number;
  candidatesFound: number;
  acceptedComments: number;
  elapsedMs: number;
  usage: TokenUsage;
  errors: string[];
}

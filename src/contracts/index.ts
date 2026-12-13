import { z } from "zod";

export const SCHEMA_VERSION = "1.0" as const;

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

export const CandidateSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  severity: SeveritySchema,
  anchorId: z.string().min(1),
  location: LocationSchema,
  symbol: z.string().min(1).optional(),
  body: z.string().min(1),
  suggestion: z.string().min(1).optional(),
  evidence: z.array(EvidenceRefSchema).min(1),
  originatingTaskIds: z.array(z.string().min(1)).min(1),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export const CandidateDecisionSchema = z.object({
  candidateId: z.string().min(1),
  decision: z.enum([
    "accepted",
    "suppressed",
    "unresolved",
    "incomplete",
    "needs_tie_breaker",
  ]),
  reasons: z.array(z.string().min(1)).min(1),
  verdicts: z.array(ValidatorSubmissionSchema),
});
export type CandidateDecision = z.infer<typeof CandidateDecisionSchema>;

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
});
export type ParsedDiff = z.infer<typeof ParsedDiffSchema>;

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

export const ReviewReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  snapshot: SnapshotInfoSchema,
  status: z.enum(["complete", "incomplete", "canceled", "failed"]),
  comments: z.array(ReviewCommentSchema),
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

export const RunManifestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId: z.string().min(1),
  status: z.enum(["running", "complete", "incomplete", "canceled", "failed"]),
  repoRoot: z.string().min(1),
  runDir: z.string().min(1),
  snapshot: SnapshotInfoSchema,
  startedAt: z.string().min(1),
  finishedAt: z.string().optional(),
  usage: TokenUsageSchema,
  peakConcurrency: z.number().int().nonnegative(),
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

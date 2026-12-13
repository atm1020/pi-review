import {
  SCHEMA_VERSION,
  type InvestigatorSubmission,
  type Severity,
  type TokenUsage,
  type ValidatorFailureRecord,
  type ValidatorSubmission,
} from "../contracts/index.js";

export const EVAL_SCENARIO_IDS = [
  "real_regression",
  "clean_change",
  "unchanged_caller",
  "duplicates",
  "caller_guard_disproves",
  "malformed_output",
  "cancellation",
  "timeout",
  "large_changes",
  "exhausted_budget",
] as const;

export type EvalScenarioId = (typeof EVAL_SCENARIO_IDS)[number];

export interface GroundTruthDefect {
  id: string;
  fingerprint: string;
  anchorId: string;
  filePath: string;
  line: number;
  severity: Severity;
  description: string;
}

export interface EvalFixtureValidationSpec {
  verdicts: ValidatorSubmission[];
  failures?: ValidatorFailureRecord[];
  tieBreakerBudgetExhausted?: boolean;
}

export interface EvalResumedWorkSpec {
  resumedTasks: number;
  reusedTasks: number;
  usage: TokenUsage;
  latencyMs: number;
}

export interface EvalFixture {
  id: EvalScenarioId;
  name: string;
  description: string;
  snapshotRevision: string;
  /** Explicitly tracks that any later fix commit is excluded from model context. */
  laterFixCommitExcluded: true;
  excludedLaterFixCommit?: string;
  files: {
    changed: string[];
    eligible: string[];
    excluded: string[];
    inspectedBySingle: string[];
    inspectedByMulti: string[];
  };
  validAnchorIds: string[];
  groundTruth: GroundTruthDefect[];
  /** Submissions produced by the single-investigator baseline. */
  singleInvestigatorSubmissions: InvestigatorSubmission[];
  /** Submissions produced by the multi-investigator pipeline (reused by full_two_validator). */
  multiInvestigatorSubmissions: InvestigatorSubmission[];
  /** Malformed / failed investigator tasks recorded for isolation accounting. */
  malformedInvestigatorTasks: string[];
  /**
   * Validation outcomes keyed by candidate fingerprint (or merged fingerprint),
   * applied to the exact candidates produced by multi-investigator discovery.
   */
  validationByFingerprint: Record<string, EvalFixtureValidationSpec>;
  /** Expected run-level status under full_two_validator. */
  expectedStatus: "complete" | "incomplete" | "canceled";
  /** Deterministic usage per stage. */
  stageUsage: {
    singleInvestigator: TokenUsage;
    multiInvestigator: TokenUsage;
    validation: TokenUsage;
  };
  /** Deterministic first-run latencies per variant (ms). */
  stageLatencyMs: {
    singleInvestigator: number;
    multiInvestigator: number;
    validation: number;
  };
  /** Optional resumed run accounting tracked separately from first-run metrics. */
  resumedWork?: EvalResumedWorkSpec;
}

function usage(input: number, output: number, costTotal: number): TokenUsage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    costTotal,
  };
}

export function createEvaluationFixtures(): EvalFixture[] {
  return [
    // 1. Real regression
    {
      id: "real_regression",
      name: "Real Regression (Nullable Customer)",
      description:
        "findCustomer() starts returning null on missing ID; invoice.ts dereferences customer.address without a null check.",
      snapshotRevision: "snap-real-regression-001",
      laterFixCommitExcluded: true,
      excludedLaterFixCommit: "fix-real-regression-999",
      files: {
        changed: ["src/customer.ts"],
        eligible: ["src/customer.ts"],
        excluded: [],
        inspectedBySingle: ["src/customer.ts"],
        inspectedByMulti: ["src/customer.ts"],
      },
      validAnchorIds: ["A001", "A002"],
      groundTruth: [
        {
          id: "GT-01",
          fingerprint: "null-customer-address-deref",
          anchorId: "A001",
          filePath: "src/customer.ts",
          line: 14,
          severity: "high",
          description: "Newly nullable return from findCustomer() crashes invoice generation.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-real-regression",
          reviewedScopes: ["src/customer.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "null-customer-address-deref",
              title: "findCustomer returns null without caller guard",
              severity: "high",
              anchorId: "A001",
              location: {
                oldPath: "src/customer.ts",
                newPath: "src/customer.ts",
                side: "RIGHT",
                startLine: 14,
                endLine: 14,
              },
              symbol: "findCustomer",
              trigger: "missing customer id",
              effect: "null dereference in buildInvoiceAddress",
              body: "findCustomer now returns null, causing customer.address to throw TypeError in src/invoice.ts.",
              suggestion: "Check for null before accessing customer.address.",
              evidence: [
                { revision: "target", path: "src/customer.ts", line: 14 },
                { revision: "target", path: "src/invoice.ts", line: 8 },
              ],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-correctness",
          reviewedScopes: ["src/customer.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "null-customer-address-deref",
              title: "findCustomer returns null without caller guard",
              severity: "high",
              anchorId: "A001",
              location: {
                oldPath: "src/customer.ts",
                newPath: "src/customer.ts",
                side: "RIGHT",
                startLine: 14,
                endLine: 14,
              },
              symbol: "findCustomer",
              trigger: "missing customer id",
              effect: "null dereference in buildInvoiceAddress",
              body: "findCustomer now returns null, causing customer.address to throw TypeError in src/invoice.ts.",
              suggestion: "Check for null before accessing customer.address.",
              evidence: [
                { revision: "target", path: "src/customer.ts", line: 14 },
                { revision: "target", path: "src/invoice.ts", line: 8 },
              ],
            },
          ],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-regression",
          reviewedScopes: ["src/customer.ts"],
          status: "complete",
          findings: [],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "null-customer-address-deref": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-real-regression",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [
                { revision: "target", path: "src/customer.ts", line: 14 },
                { revision: "target", path: "src/invoice.ts", line: 8 },
              ],
              counterevidence: [],
              rationale: "Confirmed reachable null dereference introduced by the null return.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-real-regression",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/invoice.ts", line: 8 }],
              counterevidence: [],
              rationale: "No guard exists in buildInvoiceAddress or its callers.",
            },
          ],
        },
      },
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(1200, 320, 0.012),
        multiInvestigator: usage(2300, 540, 0.024),
        validation: usage(1800, 410, 0.019),
      },
      stageLatencyMs: {
        singleInvestigator: 1400,
        multiInvestigator: 2100,
        validation: 1900,
      },
    },

    // 2. Clean change
    {
      id: "clean_change",
      name: "Clean Change (No Defects)",
      description: "Safe helper refactor with no behavioral regressions.",
      snapshotRevision: "snap-clean-change-002",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/format.ts"],
        eligible: ["src/format.ts"],
        excluded: [],
        inspectedBySingle: ["src/format.ts"],
        inspectedByMulti: ["src/format.ts"],
      },
      validAnchorIds: ["A010"],
      groundTruth: [],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-clean",
          reviewedScopes: ["src/format.ts"],
          status: "complete",
          findings: [],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-clean",
          reviewedScopes: ["src/format.ts"],
          status: "complete",
          findings: [],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-clean",
          reviewedScopes: ["src/format.ts"],
          status: "complete",
          findings: [],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {},
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(800, 120, 0.007),
        multiInvestigator: usage(1500, 210, 0.014),
        validation: usage(0, 0, 0),
      },
      stageLatencyMs: {
        singleInvestigator: 950,
        multiInvestigator: 1300,
        validation: 0,
      },
    },

    // 3. Unchanged caller
    {
      id: "unchanged_caller",
      name: "Unchanged Caller Regression",
      description:
        "parseAmount() now returns cents as integer instead of dollars; unchanged caller src/billing/checkout.ts multiplies by 100 again.",
      snapshotRevision: "snap-unchanged-caller-003",
      laterFixCommitExcluded: true,
      excludedLaterFixCommit: "fix-unchanged-caller-888",
      files: {
        changed: ["src/billing/parse-amount.ts"],
        eligible: ["src/billing/parse-amount.ts"],
        excluded: [],
        inspectedBySingle: ["src/billing/parse-amount.ts"],
        inspectedByMulti: ["src/billing/parse-amount.ts"],
      },
      validAnchorIds: ["A020", "A021"],
      groundTruth: [
        {
          id: "GT-02",
          fingerprint: "double-cents-scaling-unchanged-caller",
          anchorId: "A020",
          filePath: "src/billing/parse-amount.ts",
          line: 9,
          severity: "critical",
          description:
            "Returning cents breaks unchanged caller checkout.ts which multiplies by 100.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-unchanged",
          reviewedScopes: ["src/billing/parse-amount.ts"],
          status: "complete",
          findings: [],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-unchanged-correctness",
          reviewedScopes: ["src/billing/parse-amount.ts"],
          status: "complete",
          findings: [],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-unchanged-regression",
          reviewedScopes: ["src/billing/parse-amount.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "double-cents-scaling-unchanged-caller",
              title: "Unit change in parseAmount overcharges unchanged checkout caller by 100x",
              severity: "critical",
              anchorId: "A020",
              location: {
                oldPath: "src/billing/parse-amount.ts",
                newPath: "src/billing/parse-amount.ts",
                side: "RIGHT",
                startLine: 9,
                endLine: 9,
              },
              symbol: "parseAmount",
              trigger: "checkout calls parseAmount(input) * 100",
              effect: "100x overcharge in billing",
              body: "parseAmount now returns integer cents, but unchanged caller src/billing/checkout.ts:27 still multiplies by 100.",
              suggestion: "Update checkout.ts or keep parseAmount returning dollars.",
              evidence: [
                { revision: "target", path: "src/billing/parse-amount.ts", line: 9 },
                { revision: "target", path: "src/billing/checkout.ts", line: 27 },
              ],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "double-cents-scaling-unchanged-caller": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-unchanged",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [
                { revision: "target", path: "src/billing/parse-amount.ts", line: 9 },
                { revision: "target", path: "src/billing/checkout.ts", line: 27 },
              ],
              counterevidence: [],
              rationale: "Confirmed 100x scaling mismatch in unchanged caller checkout.ts.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-unchanged",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/billing/checkout.ts", line: 27 }],
              counterevidence: [],
              rationale: "Checked all callers; checkout.ts was not updated and scales by 100.",
            },
          ],
        },
      },
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(1100, 180, 0.01),
        multiInvestigator: usage(2400, 520, 0.025),
        validation: usage(1900, 420, 0.02),
      },
      stageLatencyMs: {
        singleInvestigator: 1500,
        multiInvestigator: 2400,
        validation: 2000,
      },
    },

    // 4. Duplicates
    {
      id: "duplicates",
      name: "Duplicate Investigator Claims",
      description:
        "Both investigators independently report the same SQL injection defect; deduplication must merge them into one candidate.",
      snapshotRevision: "snap-duplicates-004",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/db/query.ts"],
        eligible: ["src/db/query.ts"],
        excluded: [],
        inspectedBySingle: ["src/db/query.ts"],
        inspectedByMulti: ["src/db/query.ts"],
      },
      validAnchorIds: ["A030"],
      groundTruth: [
        {
          id: "GT-03",
          fingerprint: "sql-interpolation-user-id",
          anchorId: "A030",
          filePath: "src/db/query.ts",
          line: 22,
          severity: "critical",
          description: "Unparameterized SQL string interpolation of userId.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-dup",
          reviewedScopes: ["src/db/query.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "sql-interpolation-user-id",
              title: "SQL injection via interpolated userId",
              severity: "critical",
              anchorId: "A030",
              location: {
                oldPath: "src/db/query.ts",
                newPath: "src/db/query.ts",
                side: "RIGHT",
                startLine: 22,
                endLine: 22,
              },
              symbol: "loadUserRow",
              trigger: "untrusted userId string",
              effect: "SQL injection in loadUserRow",
              body: "userId is interpolated directly into SQL string.",
              evidence: [{ revision: "target", path: "src/db/query.ts", line: 22 }],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-dup-correctness",
          reviewedScopes: ["src/db/query.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "sql-interpolation-user-id",
              title: "SQL injection via interpolated userId",
              severity: "critical",
              anchorId: "A030",
              location: {
                oldPath: "src/db/query.ts",
                newPath: "src/db/query.ts",
                side: "RIGHT",
                startLine: 22,
                endLine: 22,
              },
              symbol: "loadUserRow",
              trigger: "untrusted userId string",
              effect: "SQL injection in loadUserRow",
              body: "userId is interpolated directly into SQL string.",
              evidence: [{ revision: "target", path: "src/db/query.ts", line: 22 }],
            },
          ],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-dup-data-integrity",
          reviewedScopes: ["src/db/query.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "sql-interpolation-user-id-alt",
              title: "Direct template interpolation of userId in SQL query",
              severity: "high",
              anchorId: "A030",
              location: {
                oldPath: "src/db/query.ts",
                newPath: "src/db/query.ts",
                side: "RIGHT",
                startLine: 22,
                endLine: 22,
              },
              symbol: "loadUserRow",
              trigger: "untrusted userId string",
              effect: "SQL injection in loadUserRow",
              body: "loadUserRow interpolates userId into the query instead of using a bound parameter.",
              evidence: [{ revision: "target", path: "src/db/query.ts", line: 22 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "sql-interpolation-user-id": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-dup",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/db/query.ts", line: 22 }],
              counterevidence: [],
              rationale: "Confirmed raw string interpolation into SQL query.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-dup",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/db/query.ts", line: 22 }],
              counterevidence: [],
              rationale: "No sanitization or parameterization guards userId.",
            },
          ],
        },
      },
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(1150, 290, 0.011),
        multiInvestigator: usage(2250, 590, 0.023),
        validation: usage(1750, 390, 0.018),
      },
      stageLatencyMs: {
        singleInvestigator: 1350,
        multiInvestigator: 2050,
        validation: 1850,
      },
    },

    // 5. Caller guard disproves a claim
    {
      id: "caller_guard_disproves",
      name: "Caller Guard Disproves Claim",
      description:
        "Investigator flags a potential division by zero, but the only caller guards denominator > 0; adversarial validator disproves it.",
      snapshotRevision: "snap-caller-guard-005",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/math/ratio.ts"],
        eligible: ["src/math/ratio.ts"],
        excluded: [],
        inspectedBySingle: ["src/math/ratio.ts"],
        inspectedByMulti: ["src/math/ratio.ts"],
      },
      validAnchorIds: ["A040"],
      groundTruth: [],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-guard",
          reviewedScopes: ["src/math/ratio.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "ratio-div-by-zero-false-alarm",
              title: "Potential division by zero in computeRatio",
              severity: "medium",
              anchorId: "A040",
              location: {
                oldPath: "src/math/ratio.ts",
                newPath: "src/math/ratio.ts",
                side: "RIGHT",
                startLine: 11,
                endLine: 11,
              },
              symbol: "computeRatio",
              trigger: "denominator is 0",
              effect: "returns Infinity",
              body: "computeRatio divides by total without checking total === 0.",
              evidence: [{ revision: "target", path: "src/math/ratio.ts", line: 11 }],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-guard",
          reviewedScopes: ["src/math/ratio.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "ratio-div-by-zero-false-alarm",
              title: "Potential division by zero in computeRatio",
              severity: "medium",
              anchorId: "A040",
              location: {
                oldPath: "src/math/ratio.ts",
                newPath: "src/math/ratio.ts",
                side: "RIGHT",
                startLine: 11,
                endLine: 11,
              },
              symbol: "computeRatio",
              trigger: "denominator is 0",
              effect: "returns Infinity",
              body: "computeRatio divides by total without checking total === 0.",
              evidence: [{ revision: "target", path: "src/math/ratio.ts", line: 11 }],
            },
          ],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-guard",
          reviewedScopes: ["src/math/ratio.ts"],
          status: "complete",
          findings: [],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "ratio-div-by-zero-false-alarm": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-guard",
              candidateId: "C001",
              role: "evidence_validator",
              status: "rejected",
              introducedByChange: false,
              evidence: [],
              counterevidence: [
                { revision: "target", path: "src/math/summary.ts", line: 19 },
              ],
              rationale: "Caller checks if (total <= 0) return 0 before calling computeRatio.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-guard",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "rejected",
              introducedByChange: false,
              evidence: [],
              counterevidence: [
                { revision: "target", path: "src/math/summary.ts", line: 19 },
              ],
              rationale: "computeRatio is internal and its sole caller enforces total > 0.",
            },
          ],
        },
      },
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(1050, 260, 0.01),
        multiInvestigator: usage(2100, 460, 0.021),
        validation: usage(1700, 380, 0.017),
      },
      stageLatencyMs: {
        singleInvestigator: 1250,
        multiInvestigator: 1950,
        validation: 1750,
      },
    },

    // 6. Malformed output
    {
      id: "malformed_output",
      name: "Malformed Investigator Output Isolation",
      description:
        "One investigator emits malformed JSON; the second investigator succeeds and its valid finding is still verified.",
      snapshotRevision: "snap-malformed-006",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/auth/token.ts"],
        eligible: ["src/auth/token.ts"],
        excluded: [],
        inspectedBySingle: ["src/auth/token.ts"],
        inspectedByMulti: ["src/auth/token.ts"],
      },
      validAnchorIds: ["A050"],
      groundTruth: [
        {
          id: "GT-04",
          fingerprint: "jwt-expiry-check-inverted",
          anchorId: "A050",
          filePath: "src/auth/token.ts",
          line: 31,
          severity: "critical",
          description: "Token expiry comparison is inverted, accepting expired tokens.",
        },
      ],
      singleInvestigatorSubmissions: [],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-malformed-survivor",
          reviewedScopes: ["src/auth/token.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "jwt-expiry-check-inverted",
              title: "Inverted token expiry check accepts expired JWTs",
              severity: "critical",
              anchorId: "A050",
              location: {
                oldPath: "src/auth/token.ts",
                newPath: "src/auth/token.ts",
                side: "RIGHT",
                startLine: 31,
                endLine: 31,
              },
              symbol: "isTokenValid",
              trigger: "expired exp timestamp",
              effect: "expired tokens accepted",
              body: "Condition checks exp < now instead of exp > now.",
              evidence: [{ revision: "target", path: "src/auth/token.ts", line: 31 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: ["inv-01-malformed-json"],
      validationByFingerprint: {
        "jwt-expiry-check-inverted": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-malformed",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/auth/token.ts", line: 31 }],
              counterevidence: [],
              rationale: "Confirmed inverted comparison accepts expired tokens.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-malformed",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/auth/token.ts", line: 31 }],
              counterevidence: [],
              rationale: "No outer expiry check exists.",
            },
          ],
        },
      },
      expectedStatus: "incomplete",
      stageUsage: {
        singleInvestigator: usage(900, 80, 0.008),
        multiInvestigator: usage(2000, 410, 0.02),
        validation: usage(1650, 360, 0.017),
      },
      stageLatencyMs: {
        singleInvestigator: 1100,
        multiInvestigator: 2200,
        validation: 1700,
      },
    },

    // 7. Cancellation
    {
      id: "cancellation",
      name: "Mid-Run Cancellation & Resume",
      description:
        "Review is canceled mid-flight, preserving accepted work and cleanly tracking resumed work separately.",
      snapshotRevision: "snap-cancellation-007",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/jobs/queue.ts", "src/jobs/worker.ts"],
        eligible: ["src/jobs/queue.ts", "src/jobs/worker.ts"],
        excluded: [],
        inspectedBySingle: ["src/jobs/queue.ts"],
        inspectedByMulti: ["src/jobs/queue.ts"],
      },
      validAnchorIds: ["A060", "A061"],
      groundTruth: [
        {
          id: "GT-05",
          fingerprint: "queue-ack-before-persist",
          anchorId: "A060",
          filePath: "src/jobs/queue.ts",
          line: 45,
          severity: "high",
          description: "Job acknowledged before durable persistence.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-cancel",
          reviewedScopes: ["src/jobs/queue.ts"],
          status: "incomplete",
          findings: [],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-cancel-completed",
          reviewedScopes: ["src/jobs/queue.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "queue-ack-before-persist",
              title: "Message acknowledged before persistence completes",
              severity: "high",
              anchorId: "A060",
              location: {
                oldPath: "src/jobs/queue.ts",
                newPath: "src/jobs/queue.ts",
                side: "RIGHT",
                startLine: 45,
                endLine: 45,
              },
              symbol: "processMessage",
              trigger: "crash after ack before save",
              effect: "silent job loss",
              body: "ack() is called before await persistJob(msg).",
              evidence: [{ revision: "target", path: "src/jobs/queue.ts", line: 45 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "queue-ack-before-persist": {
          verdicts: [],
          failures: [
            {
              candidateId: "C001",
              role: "evidence_validator",
              taskId: "val-ev-cancel",
              attempts: 1,
              status: "aborted",
              error: "Worker aborted due to cancellation",
            },
            {
              candidateId: "C001",
              role: "adversarial_validator",
              taskId: "val-adv-cancel",
              attempts: 1,
              status: "aborted",
              error: "Worker aborted due to cancellation",
            },
          ],
        },
      },
      expectedStatus: "canceled",
      stageUsage: {
        singleInvestigator: usage(600, 90, 0.005),
        multiInvestigator: usage(1300, 290, 0.013),
        validation: usage(400, 60, 0.004),
      },
      stageLatencyMs: {
        singleInvestigator: 700,
        multiInvestigator: 1100,
        validation: 500,
      },
      resumedWork: {
        resumedTasks: 3,
        reusedTasks: 1,
        usage: usage(2400, 510, 0.024),
        latencyMs: 2300,
      },
    },

    // 8. Timeout
    {
      id: "timeout",
      name: "Worker Timeout Handling",
      description:
        "One validator times out; timeout is recorded as incomplete and never promotes or rejects the candidate.",
      snapshotRevision: "snap-timeout-008",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/cache/lru.ts"],
        eligible: ["src/cache/lru.ts"],
        excluded: [],
        inspectedBySingle: ["src/cache/lru.ts"],
        inspectedByMulti: ["src/cache/lru.ts"],
      },
      validAnchorIds: ["A070"],
      groundTruth: [
        {
          id: "GT-06",
          fingerprint: "lru-eviction-off-by-one",
          anchorId: "A070",
          filePath: "src/cache/lru.ts",
          line: 58,
          severity: "medium",
          description: "Eviction loop retains capacity+1 entries.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-timeout",
          reviewedScopes: ["src/cache/lru.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "lru-eviction-off-by-one",
              title: "LRU cache allows one extra entry beyond maxSize",
              severity: "medium",
              anchorId: "A070",
              location: {
                oldPath: "src/cache/lru.ts",
                newPath: "src/cache/lru.ts",
                side: "RIGHT",
                startLine: 58,
                endLine: 58,
              },
              symbol: "set",
              trigger: "insert when size === maxSize",
              effect: "exceeds maxSize by 1",
              body: "Eviction checks size > maxSize + 1 instead of size > maxSize.",
              evidence: [{ revision: "target", path: "src/cache/lru.ts", line: 58 }],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-timeout",
          reviewedScopes: ["src/cache/lru.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "lru-eviction-off-by-one",
              title: "LRU cache allows one extra entry beyond maxSize",
              severity: "medium",
              anchorId: "A070",
              location: {
                oldPath: "src/cache/lru.ts",
                newPath: "src/cache/lru.ts",
                side: "RIGHT",
                startLine: 58,
                endLine: 58,
              },
              symbol: "set",
              trigger: "insert when size === maxSize",
              effect: "exceeds maxSize by 1",
              body: "Eviction checks size > maxSize + 1 instead of size > maxSize.",
              evidence: [{ revision: "target", path: "src/cache/lru.ts", line: 58 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "lru-eviction-off-by-one": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-timeout",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/cache/lru.ts", line: 58 }],
              counterevidence: [],
              rationale: "Confirmed off-by-one eviction boundary.",
            },
          ],
          failures: [
            {
              candidateId: "C001",
              role: "adversarial_validator",
              taskId: "val-adv-timeout",
              attempts: 2,
              status: "failed",
              error: "Worker timed out after 30000ms",
            },
          ],
        },
      },
      expectedStatus: "incomplete",
      stageUsage: {
        singleInvestigator: usage(1100, 250, 0.011),
        multiInvestigator: usage(1900, 410, 0.019),
        validation: usage(1500, 220, 0.015),
      },
      stageLatencyMs: {
        singleInvestigator: 1400,
        multiInvestigator: 2100,
        validation: 5200,
      },
      resumedWork: {
        resumedTasks: 1,
        reusedTasks: 2,
        usage: usage(950, 210, 0.01),
        latencyMs: 1600,
      },
    },

    // 9. Large changes
    {
      id: "large_changes",
      name: "Large Multi-Bundle Change",
      description:
        "14 eligible files + 2 excluded generated/lock files split across multiple bundles with full file accounting.",
      snapshotRevision: "snap-large-changes-009",
      laterFixCommitExcluded: true,
      excludedLaterFixCommit: "fix-large-changes-777",
      files: {
        changed: [
          "src/api/orders.ts",
          "src/api/payments.ts",
          "src/api/refunds.ts",
          "src/api/webhooks.ts",
          "src/domain/order.ts",
          "src/domain/payment.ts",
          "src/domain/refund.ts",
          "src/domain/ledger.ts",
          "src/repo/order-repo.ts",
          "src/repo/payment-repo.ts",
          "src/repo/refund-repo.ts",
          "src/repo/ledger-repo.ts",
          "src/util/money.ts",
          "src/util/idempotency.ts",
          "package-lock.json",
          "dist/generated.js",
        ],
        eligible: [
          "src/api/orders.ts",
          "src/api/payments.ts",
          "src/api/refunds.ts",
          "src/api/webhooks.ts",
          "src/domain/order.ts",
          "src/domain/payment.ts",
          "src/domain/refund.ts",
          "src/domain/ledger.ts",
          "src/repo/order-repo.ts",
          "src/repo/payment-repo.ts",
          "src/repo/refund-repo.ts",
          "src/repo/ledger-repo.ts",
          "src/util/money.ts",
          "src/util/idempotency.ts",
        ],
        excluded: ["package-lock.json", "dist/generated.js"],
        inspectedBySingle: [
          "src/api/orders.ts",
          "src/api/payments.ts",
          "src/api/refunds.ts",
          "src/api/webhooks.ts",
          "src/domain/order.ts",
          "src/domain/payment.ts",
          "src/domain/refund.ts",
          "src/domain/ledger.ts",
          "src/repo/order-repo.ts",
          "src/repo/payment-repo.ts",
        ],
        inspectedByMulti: [
          "src/api/orders.ts",
          "src/api/payments.ts",
          "src/api/refunds.ts",
          "src/api/webhooks.ts",
          "src/domain/order.ts",
          "src/domain/payment.ts",
          "src/domain/refund.ts",
          "src/domain/ledger.ts",
          "src/repo/order-repo.ts",
          "src/repo/payment-repo.ts",
          "src/repo/refund-repo.ts",
          "src/repo/ledger-repo.ts",
          "src/util/money.ts",
          "src/util/idempotency.ts",
        ],
      },
      validAnchorIds: ["A080", "A081", "A082"],
      groundTruth: [
        {
          id: "GT-07",
          fingerprint: "refund-missing-idempotency-key",
          anchorId: "A080",
          filePath: "src/api/refunds.ts",
          line: 42,
          severity: "high",
          description: "Refund endpoint drops idempotency key on retry.",
        },
        {
          id: "GT-08",
          fingerprint: "ledger-rounding-drift",
          anchorId: "A081",
          filePath: "src/util/money.ts",
          line: 18,
          severity: "medium",
          description: "Floating point multiplication introduces cent rounding drift.",
        },
      ],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-large",
          reviewedScopes: [
            "src/api/orders.ts",
            "src/api/payments.ts",
            "src/api/refunds.ts",
          ],
          status: "complete",
          findings: [
            {
              fingerprint: "refund-missing-idempotency-key",
              title: "Refund retry omits idempotency key",
              severity: "high",
              anchorId: "A080",
              location: {
                oldPath: "src/api/refunds.ts",
                newPath: "src/api/refunds.ts",
                side: "RIGHT",
                startLine: 42,
                endLine: 42,
              },
              symbol: "createRefund",
              trigger: "retried refund request",
              effect: "duplicate refund",
              body: "createRefund does not forward idempotencyKey to payment gateway.",
              evidence: [{ revision: "target", path: "src/api/refunds.ts", line: 42 }],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-large-api",
          reviewedScopes: [
            "src/api/orders.ts",
            "src/api/payments.ts",
            "src/api/refunds.ts",
            "src/api/webhooks.ts",
          ],
          status: "complete",
          findings: [
            {
              fingerprint: "refund-missing-idempotency-key",
              title: "Refund retry omits idempotency key",
              severity: "high",
              anchorId: "A080",
              location: {
                oldPath: "src/api/refunds.ts",
                newPath: "src/api/refunds.ts",
                side: "RIGHT",
                startLine: 42,
                endLine: 42,
              },
              symbol: "createRefund",
              trigger: "retried refund request",
              effect: "duplicate refund",
              body: "createRefund does not forward idempotencyKey to payment gateway.",
              evidence: [{ revision: "target", path: "src/api/refunds.ts", line: 42 }],
            },
          ],
        },
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-02-large-util",
          reviewedScopes: ["src/util/money.ts", "src/util/idempotency.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "ledger-rounding-drift",
              title: "Floating point rounding drift in splitAmount",
              severity: "medium",
              anchorId: "A081",
              location: {
                oldPath: "src/util/money.ts",
                newPath: "src/util/money.ts",
                side: "RIGHT",
                startLine: 18,
                endLine: 18,
              },
              symbol: "splitAmount",
              trigger: "non-integer currency ratio",
              effect: "1-cent ledger imbalance",
              body: "splitAmount multiplies floats without Math.round.",
              evidence: [{ revision: "target", path: "src/util/money.ts", line: 18 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "refund-missing-idempotency-key": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-large-1",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/api/refunds.ts", line: 42 }],
              counterevidence: [],
              rationale: "Confirmed idempotency key dropped on gateway call.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-large-1",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/api/refunds.ts", line: 42 }],
              counterevidence: [],
              rationale: "No gateway-level deduplication replaces the missing key.",
            },
          ],
        },
        "ledger-rounding-drift": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-large-2",
              candidateId: "C002",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/util/money.ts", line: 18 }],
              counterevidence: [],
              rationale: "Confirmed unrounded float arithmetic causes cent drift.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-large-2",
              candidateId: "C002",
              role: "adversarial_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/util/money.ts", line: 18 }],
              counterevidence: [],
              rationale: "Ledger asserts exact integer cent sums.",
            },
          ],
        },
      },
      expectedStatus: "complete",
      stageUsage: {
        singleInvestigator: usage(4200, 680, 0.042),
        multiInvestigator: usage(8600, 1420, 0.088),
        validation: usage(3800, 790, 0.039),
      },
      stageLatencyMs: {
        singleInvestigator: 3600,
        multiInvestigator: 4900,
        validation: 3400,
      },
    },

    // 10. Exhausted budget
    {
      id: "exhausted_budget",
      name: "Exhausted Budget Cannot Promote Disputed Candidate",
      description:
        "Validators disagree and tie-breaker budget is exhausted; candidate must remain unresolved rather than promoted.",
      snapshotRevision: "snap-exhausted-budget-010",
      laterFixCommitExcluded: true,
      files: {
        changed: ["src/sync/reconcile.ts"],
        eligible: ["src/sync/reconcile.ts"],
        excluded: [],
        inspectedBySingle: ["src/sync/reconcile.ts"],
        inspectedByMulti: ["src/sync/reconcile.ts"],
      },
      validAnchorIds: ["A090"],
      groundTruth: [],
      singleInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-single-budget",
          reviewedScopes: ["src/sync/reconcile.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "reconcile-race-disputed",
              title: "Possible concurrent write race in reconcileState",
              severity: "high",
              anchorId: "A090",
              location: {
                oldPath: "src/sync/reconcile.ts",
                newPath: "src/sync/reconcile.ts",
                side: "RIGHT",
                startLine: 74,
                endLine: 74,
              },
              symbol: "reconcileState",
              trigger: "parallel sync ticks",
              effect: "stale state overwrite",
              body: "reconcileState reads then writes state without an explicit lock.",
              evidence: [{ revision: "target", path: "src/sync/reconcile.ts", line: 74 }],
            },
          ],
        },
      ],
      multiInvestigatorSubmissions: [
        {
          schemaVersion: SCHEMA_VERSION,
          kind: "investigation",
          taskId: "inv-01-budget",
          reviewedScopes: ["src/sync/reconcile.ts"],
          status: "complete",
          findings: [
            {
              fingerprint: "reconcile-race-disputed",
              title: "Possible concurrent write race in reconcileState",
              severity: "high",
              anchorId: "A090",
              location: {
                oldPath: "src/sync/reconcile.ts",
                newPath: "src/sync/reconcile.ts",
                side: "RIGHT",
                startLine: 74,
                endLine: 74,
              },
              symbol: "reconcileState",
              trigger: "parallel sync ticks",
              effect: "stale state overwrite",
              body: "reconcileState reads then writes state without an explicit lock.",
              evidence: [{ revision: "target", path: "src/sync/reconcile.ts", line: 74 }],
            },
          ],
        },
      ],
      malformedInvestigatorTasks: [],
      validationByFingerprint: {
        "reconcile-race-disputed": {
          verdicts: [
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-ev-budget",
              candidateId: "C001",
              role: "evidence_validator",
              status: "confirmed",
              introducedByChange: true,
              evidence: [{ revision: "target", path: "src/sync/reconcile.ts", line: 74 }],
              counterevidence: [],
              rationale: "No lock protects the read-modify-write sequence.",
            },
            {
              schemaVersion: SCHEMA_VERSION,
              kind: "validation",
              taskId: "val-adv-budget",
              candidateId: "C001",
              role: "adversarial_validator",
              status: "rejected",
              introducedByChange: false,
              evidence: [],
              counterevidence: [
                { revision: "target", path: "src/sync/scheduler.ts", line: 12 },
              ],
              rationale: "Scheduler serializes sync ticks via a single-flight mutex.",
            },
          ],
          tieBreakerBudgetExhausted: true,
        },
      },
      expectedStatus: "incomplete",
      stageUsage: {
        singleInvestigator: usage(1300, 310, 0.013),
        multiInvestigator: usage(2200, 480, 0.022),
        validation: usage(1850, 390, 0.019),
      },
      stageLatencyMs: {
        singleInvestigator: 1600,
        multiInvestigator: 2300,
        validation: 2100,
      },
      resumedWork: {
        resumedTasks: 1,
        reusedTasks: 3,
        usage: usage(1100, 260, 0.012),
        latencyMs: 1500,
      },
    },
  ];
}

export function getEvaluationFixture(id: EvalScenarioId): EvalFixture {
  const found = createEvaluationFixtures().find((f) => f.id === id);
  if (!found) {
    throw new Error(`Unknown evaluation fixture: ${id}`);
  }
  return found;
}

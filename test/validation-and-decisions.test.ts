import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  CandidateDecisionSchema,
  ReviewReportSchema,
  SCHEMA_VERSION,
  VerdictsArtifactSchema,
  type Candidate,
  type EvidenceRef,
  type InvestigatorSubmission,
  type ValidatorFailureRecord,
  type ValidatorSubmission,
  type WorkerProcessResult,
  type WorkerTaskInput,
} from "../src/contracts/index.js";
import {
  buildReviewReport,
  buildTieBreakerClaims,
  decideCandidate,
  emptyTokenUsage,
  normalizeValidatorVerdict,
} from "../src/engine/index.js";
import { runLocalReview } from "../src/executors/local/runner.js";
import type { WorkerProcessAdapter } from "../src/executors/local/types.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_EVIDENCE: EvidenceRef[] = [
  {
    revision: "target",
    path: "src/customer.ts",
    line: 3,
    snippet: "if (!id) return null;",
  },
];

const SAMPLE_COUNTEREVIDENCE: EvidenceRef[] = [
  {
    revision: "target",
    path: "src/invoice.ts",
    line: 4,
    snippet: "if (!customer) return 'UNKNOWN';",
  },
];

function makeVerdict(
  overrides: Partial<ValidatorSubmission> & {
    role: ValidatorSubmission["role"];
    status: ValidatorSubmission["status"];
  },
): ValidatorSubmission {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "validation",
    taskId: `val-C001-${overrides.role}`,
    candidateId: "C001",
    introducedByChange: true,
    evidence: overrides.status === "confirmed" ? [...SAMPLE_EVIDENCE] : [],
    counterevidence:
      overrides.status === "rejected" ? [...SAMPLE_COUNTEREVIDENCE] : [],
    rationale: `${overrides.role} rationale for ${overrides.status}`,
    ...overrides,
  };
}

function makeCandidate(overrides?: Partial<Candidate>): Candidate {
  return {
    id: "C001",
    fingerprint: "invoice-null-customer",
    title: "Nullable customer dereferenced in invoice generation",
    severity: "high",
    anchorId: "A0001",
    location: {
      oldPath: "src/customer.ts",
      newPath: "src/customer.ts",
      side: "RIGHT",
      startLine: 3,
      endLine: 3,
    },
    symbol: "findCustomer",
    trigger: "empty customer id",
    effect: "null dereference on customer.address",
    body: "findCustomer returns null for empty IDs without a caller guard.",
    suggestion: "Guard against null customer before reading address.",
    evidence: [...SAMPLE_EVIDENCE],
    originatingTaskIds: ["inv-01-correctness"],
    ...overrides,
  };
}

async function createSyntheticRepo(options?: {
  withCallerGuard?: boolean;
}): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-review-m5-"));
  tempDirs.push(dir);

  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);

  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(
    path.join(dir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer {",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(dir, "src", "invoice.ts"),
    options?.withCallerGuard
      ? [
          "import { findCustomer } from './customer.js';",
          "export function buildInvoiceAddress(customerId: string): string {",
          "  const customer = findCustomer(customerId);",
          "  if (!customer) return 'UNKNOWN';",
          "  return customer.address.toUpperCase();",
          "}",
          "",
        ].join("\n")
      : [
          "import { findCustomer } from './customer.js';",
          "export function buildInvoiceAddress(customerId: string): string {",
          "  const customer = findCustomer(customerId);",
          "  return customer.address.toUpperCase();",
          "}",
          "",
        ].join("\n"),
    "utf8",
  );

  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "initial commit"]);

  await writeFile(
    path.join(dir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer | null {",
      "  if (!id) return null;",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  return dir;
}

type TaskHandler = (
  task: WorkerTaskInput,
) => Promise<Partial<WorkerProcessResult>> | Partial<WorkerProcessResult>;

function createMockAdapter(
  handler: TaskHandler,
): { adapter: WorkerProcessAdapter; receivedTasks: WorkerTaskInput[] } {
  const receivedTasks: WorkerTaskInput[] = [];
  const adapter: WorkerProcessAdapter = {
    async runTask(task): Promise<WorkerProcessResult> {
      receivedTasks.push(task);
      const startedAt = Date.now();
      const partial = await handler(task);
      const finishedAt = Date.now();
      return {
        taskId: task.taskId,
        attempt: task.attempt,
        role: task.role,
        status: "succeeded",
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          costTotal: 0.001,
        },
        exitCode: 0,
        signal: null,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
        eventsPath: path.join(task.attemptDir, "events.jsonl"),
        stderrPath: path.join(task.attemptDir, "stderr.log"),
        ...partial,
      };
    },
  };
  return { adapter, receivedTasks };
}

function makeInvestigatorSubmission(
  task: WorkerTaskInput,
  overrides?: { anchorId?: string },
): InvestigatorSubmission {
  const anchors = Array.isArray(task.contextPacket.anchors)
    ? (task.contextPacket.anchors as Array<{ id: string; kind: string }>)
    : [];
  const firstAdd = anchors.find((a) => a.kind === "add") ?? anchors[0];
  const anchorId = overrides?.anchorId ?? firstAdd?.id ?? "A0001";
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "investigation",
    taskId: task.taskId,
    reviewedScopes: (task.contextPacket.scopes as string[]) ?? ["src/customer.ts"],
    status: "complete",
    findings: [
      {
        fingerprint: "invoice-null-customer",
        title: "Nullable customer dereferenced in invoice generation",
        severity: "high",
        anchorId,
        location: {
          oldPath: "src/customer.ts",
          newPath: "src/customer.ts",
          side: "RIGHT",
          startLine: 3,
          endLine: 3,
        },
        symbol: "findCustomer",
        trigger: "empty customerId",
        effect: "null dereference on customer.address",
        body: "findCustomer returns null for empty IDs, reaching unguarded customer.address.",
        suggestion: "Guard against null customer before reading address.",
        evidence: [
          {
            revision: "target",
            path: "src/customer.ts",
            line: 3,
            snippet: "if (!id) return null;",
          },
          {
            revision: "target",
            path: "src/invoice.ts",
            line: 4,
            snippet: "customer.address",
          },
        ],
      },
    ],
  };
}

describe("Milestone 5: Deterministic decision engine — complete matrix in both orders", () => {
  it("accepts confirmed + confirmed (both array orders) only with reachable impact, valid evidence, and introducedByChange=true", () => {
    const ev = makeVerdict({ role: "evidence_validator", status: "confirmed" });
    const adv = makeVerdict({ role: "adversarial_validator", status: "confirmed" });

    for (const pair of [
      [ev, adv],
      [adv, ev],
    ]) {
      const decision = decideCandidate("C001", pair);
      expect(CandidateDecisionSchema.parse(decision)).toBeTruthy();
      expect(decision.decision).toBe("accepted");
      expect(decision.completeness).toBe("complete");
      expect(decision.preExisting).toBe(false);
      expect(decision.record).toContain("Candidate C001: ACCEPTED");
    }

    // Unreachable impact prevents acceptance even when both confirm
    const unreachable = decideCandidate("C001", [ev, adv], {
      reachableImpact: false,
    });
    expect(unreachable.decision).toBe("suppressed");
    expect(unreachable.preExisting).toBe(false);
    expect(unreachable.reasons[0]).toMatch(/not reachable/i);
  });

  it("handles confirmed + rejected and rejected + confirmed in both role and array orders", () => {
    const cases: ValidatorSubmission[][] = [
      [
        makeVerdict({ role: "evidence_validator", status: "confirmed" }),
        makeVerdict({ role: "adversarial_validator", status: "rejected" }),
      ],
      [
        makeVerdict({ role: "adversarial_validator", status: "rejected" }),
        makeVerdict({ role: "evidence_validator", status: "confirmed" }),
      ],
      [
        makeVerdict({ role: "evidence_validator", status: "rejected" }),
        makeVerdict({ role: "adversarial_validator", status: "confirmed" }),
      ],
      [
        makeVerdict({ role: "adversarial_validator", status: "confirmed" }),
        makeVerdict({ role: "evidence_validator", status: "rejected" }),
      ],
    ];

    for (const pair of cases) {
      const prelim = decideCandidate("C001", pair);
      expect(prelim.decision).toBe("needs_tie_breaker");
      expect(prelim.completeness).toBe("complete");
      expect(prelim.record).toContain("NEEDS_TIE_BREAKER");

      const budgetOut = decideCandidate("C001", pair, {
        tieBreakerBudgetExhausted: true,
      });
      expect(budgetOut.decision).toBe("unresolved");
      expect(budgetOut.budgetExhausted).toBe(true);
      expect(budgetOut.record).toContain("UNRESOLVED");
    }
  });

  it("handles confirmed + uncertain and uncertain + confirmed in both role and array orders", () => {
    const cases: ValidatorSubmission[][] = [
      [
        makeVerdict({ role: "evidence_validator", status: "confirmed" }),
        makeVerdict({ role: "adversarial_validator", status: "uncertain" }),
      ],
      [
        makeVerdict({ role: "adversarial_validator", status: "uncertain" }),
        makeVerdict({ role: "evidence_validator", status: "confirmed" }),
      ],
      [
        makeVerdict({ role: "evidence_validator", status: "uncertain" }),
        makeVerdict({ role: "adversarial_validator", status: "confirmed" }),
      ],
      [
        makeVerdict({ role: "adversarial_validator", status: "confirmed" }),
        makeVerdict({ role: "evidence_validator", status: "uncertain" }),
      ],
    ];

    for (const pair of cases) {
      const prelim = decideCandidate("C001", pair);
      expect(prelim.decision).toBe("needs_tie_breaker");
      expect(prelim.completeness).toBe("complete");

      const budgetOut = decideCandidate("C001", pair, {
        tieBreakerBudgetExhausted: true,
      });
      expect(budgetOut.decision).toBe("unresolved");
      expect(budgetOut.budgetExhausted).toBe(true);
    }
  });

  it("suppresses rejected + rejected and rejected + uncertain (in both orders) while retaining reasons", () => {
    const cases: ValidatorSubmission[][] = [
      [
        makeVerdict({
          role: "evidence_validator",
          status: "rejected",
          rationale: "Path is unreachable because input is validated upstream.",
        }),
        makeVerdict({
          role: "adversarial_validator",
          status: "rejected",
          rationale: "Caller guard handles null safely.",
        }),
      ],
      [
        makeVerdict({
          role: "evidence_validator",
          status: "rejected",
          rationale: "Caller guard prevents dereference.",
        }),
        makeVerdict({ role: "adversarial_validator", status: "uncertain" }),
      ],
      [
        makeVerdict({ role: "evidence_validator", status: "uncertain" }),
        makeVerdict({
          role: "adversarial_validator",
          status: "rejected",
          rationale: "Caller guard prevents dereference.",
        }),
      ],
      [
        makeVerdict({
          role: "adversarial_validator",
          status: "rejected",
          rationale: "Caller guard prevents dereference.",
        }),
        makeVerdict({ role: "evidence_validator", status: "uncertain" }),
      ],
    ];

    for (const pair of cases) {
      const decision = decideCandidate("C001", pair);
      expect(decision.decision).toBe("suppressed");
      expect(decision.completeness).toBe("complete");
      expect(decision.preExisting).toBe(false);
      expect(decision.reasons.join(" ")).toContain("guard");
      expect(decision.record).toContain("SUPPRESSED");
    }
  });

  it("marks uncertain + uncertain as unresolved for manual inspection", () => {
    const ev = makeVerdict({ role: "evidence_validator", status: "uncertain" });
    const adv = makeVerdict({ role: "adversarial_validator", status: "uncertain" });

    for (const pair of [
      [ev, adv],
      [adv, ev],
    ]) {
      const decision = decideCandidate("C001", pair);
      expect(decision.decision).toBe("unresolved");
      expect(decision.completeness).toBe("complete");
      expect(decision.preExisting).toBe(false);
      expect(decision.record).toContain("UNRESOLVED");
    }
  });

  it("marks missing or failed primary validator in either slot as incomplete — NEVER rejection or approval", () => {
    const evConfirmed = makeVerdict({ role: "evidence_validator", status: "confirmed" });
    const evRejected = makeVerdict({ role: "evidence_validator", status: "rejected" });
    const advConfirmed = makeVerdict({ role: "adversarial_validator", status: "confirmed" });
    const advRejected = makeVerdict({ role: "adversarial_validator", status: "rejected" });

    const advCrash: ValidatorFailureRecord = {
      candidateId: "C001",
      role: "adversarial_validator",
      taskId: "val-C001-adversarial",
      attempts: 2,
      status: "failed",
      error: "Worker exited with code 1",
      exitCode: 1,
    };
    const evCrash: ValidatorFailureRecord = {
      candidateId: "C001",
      role: "evidence_validator",
      taskId: "val-C001-evidence",
      attempts: 2,
      status: "failed",
      error: "Worker timed out",
      exitCode: null,
    };

    const scenarios: Array<{
      verdicts: ValidatorSubmission[];
      failures?: ValidatorFailureRecord[];
    }> = [
      { verdicts: [evConfirmed], failures: [advCrash] },
      { verdicts: [evRejected], failures: [advCrash] },
      { verdicts: [advConfirmed], failures: [evCrash] },
      { verdicts: [advRejected], failures: [evCrash] },
      { verdicts: [evConfirmed] }, // missing adversarial without explicit failure record
      { verdicts: [advRejected] }, // missing evidence without explicit failure record
      { verdicts: [] }, // both missing
      { verdicts: [evConfirmed, evConfirmed] }, // duplicate role, missing adversarial
    ];

    for (const s of scenarios) {
      const decision = decideCandidate("C001", s.verdicts, {
        failures: s.failures,
      });
      expect(decision.decision).toBe("incomplete");
      expect(decision.completeness).toBe("incomplete");
      expect(decision.record).toContain("INCOMPLETE");
      expect(decision.reasons.join(" ")).toMatch(/never counts as rejection or approval/i);
    }
  });
});

describe("Milestone 5: Missing evidence downgrade & pre-existing tracking", () => {
  it("downgrades confirmed with empty evidence to uncertain BEFORE consensus evaluation while auditing original status", () => {
    const evNoEvidence = makeVerdict({
      role: "evidence_validator",
      status: "confirmed",
      evidence: [],
    });
    const norm = normalizeValidatorVerdict(evNoEvidence);
    expect(norm.originalStatus).toBe("confirmed");
    expect(norm.effectiveStatus).toBe("uncertain");
    expect(norm.downgraded).toBe(true);

    // confirmed(no evidence) + confirmed(valid evidence) => uncertain + confirmed => needs_tie_breaker (NOT accepted!)
    const advValid = makeVerdict({
      role: "adversarial_validator",
      status: "confirmed",
    });
    const d1 = decideCandidate("C001", [evNoEvidence, advValid]);
    expect(d1.decision).toBe("needs_tie_breaker");
    expect(d1.normalizedVerdicts?.find((v) => v.role === "evidence_validator")).toMatchObject({
      originalStatus: "confirmed",
      effectiveStatus: "uncertain",
      downgraded: true,
    });
    expect(d1.record).toContain("downgraded from confirmed");

    // confirmed(no evidence) + confirmed(no evidence) => uncertain + uncertain => unresolved
    const advNoEvidence = makeVerdict({
      role: "adversarial_validator",
      status: "confirmed",
      evidence: [],
    });
    const d2 = decideCandidate("C001", [evNoEvidence, advNoEvidence]);
    expect(d2.decision).toBe("unresolved");

    // confirmed(no evidence) + rejected => uncertain + rejected => suppressed
    const advRejected = makeVerdict({
      role: "adversarial_validator",
      status: "rejected",
    });
    const d3 = decideCandidate("C001", [evNoEvidence, advRejected]);
    expect(d3.decision).toBe("suppressed");

    // Tie-breaker confirming with empty evidence => downgraded to uncertain => unresolved (NEVER accepted)
    const tbNoEvidence = makeVerdict({
      role: "tie_breaker",
      status: "confirmed",
      evidence: [],
    });
    const d4 = decideCandidate("C001", [advValid, advRejected].map((v, i) =>
      i === 0 ? { ...v, role: "evidence_validator" as const } : v,
    ).concat(tbNoEvidence));
    expect(d4.decision).toBe("unresolved");
    expect(d4.tieBreakerInvoked).toBe(true);
  });

  it("tracks confirmed pre-existing issues (introducedByChange=false) separately and excludes them from regression comments", () => {
    const ev = makeVerdict({
      role: "evidence_validator",
      status: "confirmed",
      introducedByChange: false,
    });
    const adv = makeVerdict({
      role: "adversarial_validator",
      status: "confirmed",
      introducedByChange: false,
    });

    const decision = decideCandidate("C001", [ev, adv]);
    expect(decision.decision).toBe("suppressed");
    expect(decision.preExisting).toBe(true);
    expect(decision.completeness).toBe("complete");
    expect(decision.record).toContain("pre_existing");

    const report = buildReviewReport({
      runId: "run-preexisting",
      snapshot: {
        kind: "working",
        id: "snap-1",
        baseRef: "HEAD",
        targetRef: "WORKING",
        localEditsExcluded: false,
        changedFiles: ["src/customer.ts"],
        fileHashes: {},
      },
      status: "complete",
      candidates: [makeCandidate()],
      decisions: [decision],
      usage: emptyTokenUsage(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      errors: [],
    });

    expect(ReviewReportSchema.parse(report)).toBeTruthy();
    expect(report.comments).toHaveLength(0);
    expect(report.preExisting).toHaveLength(1);
    expect(report.preExisting[0]).toMatchObject({
      id: "P001",
      candidateId: "C001",
      fingerprint: "invoice-null-customer",
    });
  });

  it("anonymizes competing technical claims for tie-breaker without vote counts or validator role labels", () => {
    const ev = makeVerdict({
      role: "evidence_validator",
      status: "confirmed",
      rationale: "Null return reaches customer.address dereference on line 4.",
      evidence: [...SAMPLE_EVIDENCE],
      counterevidence: [],
    });
    const adv = makeVerdict({
      role: "adversarial_validator",
      status: "rejected",
      rationale: "Guard on line 4 returns UNKNOWN before dereference.",
      evidence: [],
      counterevidence: [...SAMPLE_COUNTEREVIDENCE],
    });

    const claims = buildTieBreakerClaims([ev, adv]);
    expect(claims).toHaveLength(2);
    const serialized = JSON.stringify(claims);
    expect(serialized).not.toContain("evidence_validator");
    expect(serialized).not.toContain("adversarial_validator");
    expect(serialized).not.toContain("confirmed");
    expect(serialized).not.toContain("rejected");
    expect(serialized).not.toContain("val-C001");
    expect(serialized).not.toContain("vote");
    expect(claims.map((c) => c.claimId)).toEqual(["claim-A", "claim-B"]);
    // Sorted deterministically by rationale ("Guard..." before "Null..."), independent of input order
    const claimsReversed = buildTieBreakerClaims([adv, ev]);
    expect(claimsReversed).toEqual(claims);
  });
});

describe("Milestone 5: End-to-end runner scenarios", () => {
  it("runs a genuine regression with isolated primary validators and persists verdicts.json & decisions.json", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });
    const { adapter, receivedTasks } = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: task.role,
          status: "confirmed",
          introducedByChange: true,
        }),
      };
    });

    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });
    expect(outcome.report.status).toBe("complete");
    expect(outcome.report.comments).toHaveLength(1);
    expect(outcome.report.preExisting).toHaveLength(0);
    expect(outcome.report.decisions).toHaveLength(1);
    expect(outcome.report.decisions[0]!.decision).toBe("accepted");
    expect(outcome.report.decisions[0]!.record).toContain("ACCEPTED");

    // Verify verdict isolation: primary validators never see competingClaims, verdicts, or investigator notes
    const primaryTasks = receivedTasks.filter(
      (t) => t.role === "evidence_validator" || t.role === "adversarial_validator",
    );
    expect(primaryTasks).toHaveLength(2);
    for (const pt of primaryTasks) {
      expect(pt.contextPacket.competingClaims).toBeUndefined();
      expect(pt.contextPacket.verdicts).toBeUndefined();
      expect(pt.contextPacket.transcript).toBeUndefined();
    }
    expect(receivedTasks.filter((t) => t.role === "tie_breaker")).toHaveLength(0);

    // Verify verdicts.json and decisions.json on disk
    const verdictsRaw = JSON.parse(await readFile(outcome.verdictsPath, "utf8"));
    const verdictsArtifact = VerdictsArtifactSchema.parse(verdictsRaw);
    expect(verdictsArtifact.byCandidate["C001"]?.verdicts).toHaveLength(2);
    expect(verdictsArtifact.byCandidate["C001"]?.failures).toHaveLength(0);

    const decisionsRaw = JSON.parse(await readFile(outcome.decisionsPath, "utf8"));
    expect(decisionsRaw).toHaveLength(1);
    expect(CandidateDecisionSchema.parse(decisionsRaw[0]).decision).toBe("accepted");
  });

  it("suppresses a false claim disproved by a caller guard (adversarial validator rejects with counterevidence)", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: true });
    const { adapter, receivedTasks } = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      if (task.role === "evidence_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "evidence_validator",
            status: "confirmed",
            rationale: "findCustomer returns null on line 3.",
            evidence: [...SAMPLE_EVIDENCE],
          }),
        };
      }
      if (task.role === "adversarial_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "adversarial_validator",
            status: "rejected",
            rationale: "Caller guard on src/invoice.ts line 4 returns UNKNOWN when customer is null.",
            evidence: [],
            counterevidence: [...SAMPLE_COUNTEREVIDENCE],
          }),
        };
      }
      // Tie-breaker verifies the caller guard and rejects
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: "tie_breaker",
          status: "rejected",
          rationale: "Verified caller guard at src/invoice.ts:4 prevents null dereference.",
          evidence: [],
          counterevidence: [...SAMPLE_COUNTEREVIDENCE],
        }),
      };
    });

    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });
    expect(outcome.report.status).toBe("complete");
    expect(outcome.report.comments).toHaveLength(0);
    expect(outcome.report.decisions[0]!.decision).toBe("suppressed");
    expect(outcome.report.decisions[0]!.tieBreakerInvoked).toBe(true);

    // Verify tie-breaker received competing claims WITHOUT vote counts or role labels
    const tbTasks = receivedTasks.filter((t) => t.role === "tie_breaker");
    expect(tbTasks).toHaveLength(1);
    const claims = tbTasks[0]!.contextPacket.competingClaims;
    expect(Array.isArray(claims)).toBe(true);
    const claimsJson = JSON.stringify(claims);
    expect(claimsJson).not.toContain("evidence_validator");
    expect(claimsJson).not.toContain("adversarial_validator");
    expect(claimsJson).not.toContain("confirmed");
    expect(claimsJson).not.toContain("rejected");
  });

  it("handles an unresolved dispute (tie-breaker cannot resolve with verifiable evidence) and tie-breaker resolution -> accepted", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });

    // Case 1: Tie-breaker returns uncertain -> unresolved, 0 comments
    const unresolvedMock = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      if (task.role === "evidence_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "evidence_validator",
            status: "confirmed",
          }),
        };
      }
      if (task.role === "adversarial_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "adversarial_validator",
            status: "rejected",
          }),
        };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: "tie_breaker",
          status: "uncertain",
          evidence: [],
          rationale: "Cannot determine whether external callers pass empty IDs.",
        }),
      };
    });

    const unresolvedOutcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: unresolvedMock.adapter,
    });
    expect(unresolvedOutcome.report.comments).toHaveLength(0);
    expect(unresolvedOutcome.report.decisions[0]!.decision).toBe("unresolved");
    expect(unresolvedOutcome.report.decisions[0]!.tieBreakerInvoked).toBe(true);
    expect(unresolvedOutcome.manifest.launchCounts?.validation).toBe(3);

    // Case 2: Tie-breaker resolves with verifiable evidence -> accepted, 1 comment
    const resolvedMock = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      if (task.role === "evidence_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "evidence_validator",
            status: "confirmed",
          }),
        };
      }
      if (task.role === "adversarial_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "adversarial_validator",
            status: "uncertain",
          }),
        };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: "tie_breaker",
          status: "confirmed",
          introducedByChange: true,
          evidence: [...SAMPLE_EVIDENCE],
          rationale: "Confirmed unguarded dereference at src/invoice.ts:4.",
        }),
      };
    });

    const resolvedOutcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: resolvedMock.adapter,
    });
    expect(resolvedOutcome.report.status).toBe("complete");
    expect(resolvedOutcome.report.comments).toHaveLength(1);
    expect(resolvedOutcome.report.decisions[0]!.decision).toBe("accepted");
    expect(resolvedOutcome.report.decisions[0]!.tieBreakerInvoked).toBe(true);
    expect(resolvedOutcome.manifest.launchCounts?.validation).toBe(3);
  });

  it("marks disputed candidate unresolved (never accepted) when validation budget is exhausted before tie-breaker", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });
    const { adapter, receivedTasks } = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      if (task.role === "evidence_validator") {
        return {
          submission: makeVerdict({
            taskId: task.taskId,
            candidateId: task.candidate!.id,
            role: "evidence_validator",
            status: "confirmed",
          }),
        };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: "adversarial_validator",
          status: "rejected",
        }),
      };
    });

    // Only 2 validation launches allowed -> primary pair consumes both, 0 left for tie-breaker
    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter,
      ceilings: { maxValidationLaunches: 2 },
    });

    expect(receivedTasks.filter((t) => t.role === "tie_breaker")).toHaveLength(0);
    expect(outcome.manifest.launchCounts?.validation).toBe(2);
    expect(outcome.report.comments).toHaveLength(0);
    expect(outcome.report.decisions[0]!.decision).toBe("unresolved");
    expect(outcome.report.decisions[0]!.budgetExhausted).toBe(true);
  });

  it("rejects an invalid anchor end-to-end so it never produces an inline comment", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });
    const { adapter } = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return {
          submission: makeInvestigatorSubmission(task, {
            anchorId: "A9999-DOES-NOT-EXIST",
          }),
        };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: task.role,
          status: "confirmed",
        }),
      };
    });

    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });
    expect(outcome.report.candidates).toHaveLength(0);
    expect(outcome.report.comments).toHaveLength(0);
    expect(outcome.report.errors.some((e) => e.includes("A9999-DOES-NOT-EXIST"))).toBe(
      true,
    );
  });

  it("marks candidate incomplete on validator crash — never counts as rejection or approval", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });

    for (const survivingStatus of ["confirmed", "rejected"] as const) {
      const { adapter } = createMockAdapter((task) => {
        if (task.role === "investigator") {
          return { submission: makeInvestigatorSubmission(task) };
        }
        if (task.role === "evidence_validator") {
          return {
            submission: makeVerdict({
              taskId: task.taskId,
              candidateId: task.candidate!.id,
              role: "evidence_validator",
              status: survivingStatus,
            }),
          };
        }
        // adversarial_validator crashes on every attempt
        return {
          status: "failed",
          exitCode: 137,
          error: "Validator process crashed (SIGKILL)",
        };
      });

      const outcome = await runLocalReview({
        repoRoot: repoDir,
        adapter,
        ceilings: { maxTaskRetries: 1 },
      });

      expect(outcome.report.status).toBe("incomplete");
      expect(outcome.report.comments).toHaveLength(0);
      expect(outcome.report.decisions).toHaveLength(1);
      const dec = outcome.report.decisions[0]!;
      expect(dec.decision).toBe("incomplete");
      expect(dec.completeness).toBe("incomplete");
      expect(dec.failures).toHaveLength(1);
      expect(dec.failures![0]).toMatchObject({
        role: "adversarial_validator",
        status: "failed",
        attempts: 2,
      });

      const verdictsArtifact = VerdictsArtifactSchema.parse(
        JSON.parse(await readFile(outcome.verdictsPath, "utf8")),
      );
      expect(verdictsArtifact.byCandidate["C001"]?.verdicts).toHaveLength(1);
      expect(verdictsArtifact.byCandidate["C001"]?.failures).toHaveLength(1);
    }
  });

  it("tracks pre-existing issues separately in ReviewReport end-to-end without promoting to regression comments", async () => {
    const repoDir = await createSyntheticRepo({ withCallerGuard: false });
    const { adapter } = createMockAdapter((task) => {
      if (task.role === "investigator") {
        return { submission: makeInvestigatorSubmission(task) };
      }
      return {
        submission: makeVerdict({
          taskId: task.taskId,
          candidateId: task.candidate!.id,
          role: task.role,
          status: "confirmed",
          introducedByChange: false,
          rationale: "Behavior existed identically in base revision.",
        }),
      };
    });

    const outcome = await runLocalReview({ repoRoot: repoDir, adapter });
    expect(outcome.report.status).toBe("complete");
    expect(outcome.report.comments).toHaveLength(0);
    expect(outcome.report.preExisting).toHaveLength(1);
    expect(outcome.report.preExisting[0]!.fingerprint).toBe("invoice-null-customer");
    expect(outcome.report.decisions[0]!.decision).toBe("suppressed");
    expect(outcome.report.decisions[0]!.preExisting).toBe(true);
  });
});

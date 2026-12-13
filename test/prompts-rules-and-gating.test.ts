import { describe, expect, it } from "vitest";
import {
  EXPECTED_WORKER_TOOLS,
  SCHEMA_VERSION,
  type ParsedDiff,
  type WorkerTaskInput,
} from "../src/contracts/index.js";
import {
  buildWorkerSystemPrompt,
  classifyChangedFiles,
  planReview,
  resolveBuiltInRules,
} from "../src/engine/index.js";
import { buildPiWorkerArgs } from "../src/executors/local/pi-worker-adapter.js";

describe("Per-lens system prompts, built-in rulesets, sibling bundling, and large-diff gate", () => {
  it("produces distinct lens-specific and role-specific --system-prompt arguments for Pi workers", () => {
    const lenses = [
      "correctness",
      "regression",
      "data_integrity",
      "api_compatibility",
    ] as const;

    const prompts = lenses.map((lens) => buildWorkerSystemPrompt("investigator", lens));
    expect(new Set(prompts).size).toBe(4);
    expect(prompts[0]).toContain("CORRECTNESS lens");
    expect(prompts[1]).toContain("REGRESSION & CALLER-IMPACT lens");
    expect(prompts[2]).toContain("DATA INTEGRITY & PERSISTENCE lens");
    expect(prompts[3]).toContain("API & CONTRACT COMPATIBILITY lens");

    const valPrompts = [
      buildWorkerSystemPrompt("evidence_validator"),
      buildWorkerSystemPrompt("adversarial_validator"),
      buildWorkerSystemPrompt("tie_breaker"),
    ];
    expect(new Set(valPrompts).size).toBe(3);
    expect(valPrompts[0]).toContain("EVIDENCE VALIDATOR");
    expect(valPrompts[1]).toContain("ADVERSARIAL VALIDATOR");
    expect(valPrompts[2]).toContain("TIE-BREAKER ADJUDICATOR");

    const task: WorkerTaskInput = {
      schemaVersion: SCHEMA_VERSION,
      runId: "r1",
      taskId: "inv-02-regression",
      attempt: 1,
      role: "investigator",
      snapshotRoot: "/tmp/snap",
      attemptDir: "/tmp/att",
      submissionPath: "/tmp/att/sub.json",
      startupCheckPath: "/tmp/att/start.json",
      allowedFiles: ["src/a.ts"],
      expectedTools: [...EXPECTED_WORKER_TOOLS],
      systemPrompt: prompts[1],
      instructions: "Check regressions.",
      contextPacket: { lens: "regression" },
    };

    const { args } = buildPiWorkerArgs(task, {}, "/tmp/agent");
    const sysIdx = args.indexOf("--system-prompt");
    expect(sysIdx).toBeGreaterThan(-1);
    expect(args[sysIdx + 1]).toContain("REGRESSION & CALLER-IMPACT lens");
  });

  it("routes built-in multi-language and security rules deterministically and merges custom rules", () => {
    const tsRules = resolveBuiltInRules(["src/api.ts"], { lens: "correctness" });
    expect(tsRules.some((r) => r.id === "builtin-ts-js")).toBe(true);
    expect(tsRules.some((r) => r.id === "builtin-security-injection")).toBe(true);
    expect(tsRules.some((r) => r.id === "builtin-python")).toBe(false);

    const sqlRules = resolveBuiltInRules(["migrations/001.sql"], {
      lens: "data_integrity",
      extraTrustedRules: [
        { id: "org-01", title: "Org Rule", content: "Require rollback script." },
      ],
    });
    expect(sqlRules.some((r) => r.id === "builtin-sql")).toBe(true);
    expect(sqlRules.some((r) => r.id === "builtin-persistence")).toBe(true);
    expect(sqlRules.some((r) => r.id === "org-01")).toBe(true);
  });

  it("bundles co-changed sibling config/schema/i18n files together across directories", () => {
    const parsedDiff: ParsedDiff = {
      files: [
        {
          status: "modified",
          oldPath: "locales/en/messages_en.json",
          newPath: "locales/en/messages_en.json",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
        {
          status: "modified",
          oldPath: "locales/zh/messages_zh.json",
          newPath: "locales/zh/messages_zh.json",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
        {
          status: "modified",
          oldPath: "src/billing/invoice.ts",
          newPath: "src/billing/invoice.ts",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
        {
          status: "modified",
          oldPath: "schemas/invoice.schema.json",
          newPath: "schemas/invoice.schema.json",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
      ],
      anchors: [],
    };

    const coverage = classifyChangedFiles({ snapshotId: "s1", parsedDiff });
    const plan = planReview({ coverage });

    const messagesBundle = plan.bundles.find((b) =>
      b.scopes.includes("locales/en/messages_en.json"),
    );
    expect(messagesBundle?.scopes).toContain("locales/zh/messages_zh.json");

    const invoiceBundle = plan.bundles.find((b) =>
      b.scopes.includes("src/billing/invoice.ts"),
    );
    expect(invoiceBundle?.scopes).toContain("schemas/invoice.schema.json");
  });

  it("excludes single huge diffs via the per-file large_diff gate and records them in coverage", () => {
    const hugeAnchors = Array.from({ length: 120 }, (_, i) => ({
      id: `A${String(i + 1).padStart(4, "0")}`,
      hunkId: "H0001",
      oldPath: "src/huge.ts",
      newPath: "src/huge.ts",
      oldLine: null,
      newLine: i + 1,
      side: "RIGHT" as const,
      kind: "add" as const,
      contentHash: "abc123",
    }));

    const parsedDiff: ParsedDiff = {
      files: [
        {
          status: "modified",
          oldPath: "src/huge.ts",
          newPath: "src/huge.ts",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
        {
          status: "modified",
          oldPath: "src/small.ts",
          newPath: "src/small.ts",
          isBinary: false,
          isSubmodule: false,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        },
      ],
      anchors: hugeAnchors,
    };

    const coverage = classifyChangedFiles({
      snapshotId: "s2",
      parsedDiff,
      maxChangedLinesPerFile: 100,
    });

    expect(coverage.eligibleFiles).toEqual(["src/small.ts"]);
    expect(coverage.excludedFiles).toEqual(["src/huge.ts"]);
    expect(coverage.excludedByReason.large_diff).toBe(1);
  });
});

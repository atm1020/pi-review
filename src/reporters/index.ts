import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  CoverageReportSchema,
  ParsedDiffSchema,
  ReviewPlanSchema,
  ReviewReportSchema,
  type CoverageReport,
  type ParsedDiff,
  type ReviewPlan,
  type ReviewReport,
} from "../contracts/index.js";
import { escapeHtml, renderHtmlReport } from "./html-reporter.js";
import { writeJsonAtomic, writeTextAtomic } from "./json-reporter.js";
import {
  computeReportStats,
  getIncompleteCoverageReasons,
  renderFindingDetail,
  renderMarkdownReport,
  renderTerminalSummary,
} from "./markdown-reporter.js";

export {
  buildFixPrompt,
  findCandidateForComment,
  formatEvidenceRef,
  formatLocation,
  type BuildFixPromptParams,
} from "./fix-prompt.js";
export {
  escapeHtml,
  renderHtmlReport,
  type RenderHtmlReportParams,
} from "./html-reporter.js";
export { writeJsonAtomic, writeTextAtomic } from "./json-reporter.js";
export {
  computeReportStats,
  getIncompleteCoverageReasons,
  renderFindingDetail,
  renderMarkdownReport,
  renderTerminalSummary,
  type RenderMarkdownReportParams,
  type RenderTerminalSummaryParams,
  type ReportStats,
} from "./markdown-reporter.js";

export type ExportFormat = "md" | "html" | "all";

export interface ExportRunArtifactsOptions {
  format?: ExportFormat;
}

export interface ExportRunArtifactsResult {
  runDir: string;
  runId: string;
  report: ReviewReport;
  markdownPath?: string;
  htmlPath?: string;
}

async function readOptionalJson<T>(
  filePath: string,
  parser: (raw: unknown) => T,
): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parser(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Regenerates review.md and/or review.html strictly from saved review.json
 * (+ optional diff.json, coverage.json, plan.json) with ZERO model calls.
 */
export async function exportRunArtifacts(
  runDir: string,
  options?: ExportRunArtifactsOptions,
): Promise<ExportRunArtifactsResult> {
  const format: ExportFormat = options?.format ?? "all";
  const reportPath = path.join(runDir, "review.json");

  let rawReport: string;
  try {
    rawReport = await readFile(reportPath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot export artifacts: missing or unreadable review.json in ${runDir} (${detail}).`,
    );
  }

  const report = ReviewReportSchema.parse(JSON.parse(rawReport));
  const coverage = await readOptionalJson<CoverageReport>(
    path.join(runDir, "coverage.json"),
    (raw) => CoverageReportSchema.parse(raw),
  );
  const diff = await readOptionalJson<ParsedDiff>(
    path.join(runDir, "diff.json"),
    (raw) => ParsedDiffSchema.parse(raw),
  );
  const plan = await readOptionalJson<ReviewPlan>(
    path.join(runDir, "plan.json"),
    (raw) => ReviewPlanSchema.parse(raw),
  );

  let markdownPath: string | undefined;
  let htmlPath: string | undefined;

  if (format === "md" || format === "all") {
    markdownPath = path.join(runDir, "review.md");
    const markdown = renderMarkdownReport({ report, coverage, diff, plan });
    await writeTextAtomic(markdownPath, markdown);
  }

  if (format === "html" || format === "all") {
    htmlPath = path.join(runDir, "review.html");
    const html = renderHtmlReport({
      report,
      coverage,
      diff,
      diffText: diff?.diffText ?? null,
      plan,
    });
    await writeTextAtomic(htmlPath, html);
  }

  return {
    runDir,
    runId: report.runId,
    report,
    markdownPath,
    htmlPath,
  };
}

import type {
  CoverageReport,
  ParsedDiff,
  ReviewPlan,
  ReviewReport,
  Severity,
} from "../contracts/index.js";
import {
  buildFixPrompt,
  findCandidateForComment,
  formatEvidenceRef,
  formatLocation,
} from "./fix-prompt.js";

export interface ReportStats {
  totalComments: number;
  inlineComments: number;
  summaryComments: number;
  bySeverity: Record<Severity, number>;
  preExistingCount: number;
  totalCandidates: number;
  decisionsByStatus: Record<string, number>;
}

export function computeReportStats(report: ReviewReport): ReportStats {
  const bySeverity: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  let inlineComments = 0;
  let summaryComments = 0;

  for (const comment of report.comments) {
    bySeverity[comment.severity] += 1;
    if (comment.kind === "summary" || comment.location === null) {
      summaryComments += 1;
    } else {
      inlineComments += 1;
    }
  }

  const decisionsByStatus: Record<string, number> = {};
  for (const decision of report.decisions) {
    decisionsByStatus[decision.decision] =
      (decisionsByStatus[decision.decision] ?? 0) + 1;
  }

  return {
    totalComments: report.comments.length,
    inlineComments,
    summaryComments,
    bySeverity,
    preExistingCount: report.preExisting.length,
    totalCandidates: report.candidates.length,
    decisionsByStatus,
  };
}

export function getIncompleteCoverageReasons(params: {
  report: ReviewReport;
  coverage?: CoverageReport | null;
  plan?: ReviewPlan | null;
}): string[] {
  const reasons: string[] = [];
  const { report, coverage, plan } = params;

  if (report.status !== "complete") {
    reasons.push(`Review status is "${report.status}" (not complete).`);
  }
  if (report.snapshot.localEditsExcluded) {
    reasons.push("Uncommitted local edits were excluded from the frozen snapshot.");
  }
  if (coverage) {
    if (coverage.counts.excluded > 0) {
      const breakdown = Object.entries(coverage.excludedByReason)
        .filter(([, count]) => count > 0)
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ");
      reasons.push(
        `${coverage.counts.excluded} changed file(s) excluded by policy${breakdown ? ` (${breakdown})` : ""}.`,
      );
    }
    if (coverage.counts.unsupported > 0) {
      reasons.push(
        `${coverage.counts.unsupported} changed file(s) are unsupported for analysis.`,
      );
    }
  }
  if (plan?.overflow.hasOverflow) {
    reasons.push(
      `Plan overflow: ${plan.overflow.droppedTaskCount} task(s) dropped, ${plan.overflow.uncoveredEligibleFiles.length} uncovered eligible file(s), ${plan.overflow.partiallyCoveredEligibleFiles.length} partially covered file(s).`,
    );
  }
  if (report.errors.length > 0) {
    reasons.push(`${report.errors.length} execution error(s) recorded during the run.`);
  }

  return reasons;
}

export interface RenderMarkdownReportParams {
  report: ReviewReport;
  coverage?: CoverageReport | null;
  diff?: ParsedDiff | null;
  plan?: ReviewPlan | null;
}

export function renderMarkdownReport(params: RenderMarkdownReportParams): string {
  const { report, coverage, plan } = params;
  const stats = computeReportStats(report);
  const incompleteReasons = getIncompleteCoverageReasons({ report, coverage, plan });

  const lines: string[] = [];
  lines.push(`# Code Review Report — \`${report.runId}\``);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- **Status:** \`${report.status}\``);
  lines.push(
    `- **Snapshot:** \`${report.snapshot.id}\` (\`${report.snapshot.kind}\`, base=\`${report.snapshot.baseRef}\`, target=\`${report.snapshot.targetRef}\`)`,
  );
  lines.push(
    `- **Accepted Findings:** ${stats.totalComments} (${stats.inlineComments} inline, ${stats.summaryComments} summary)`,
  );
  lines.push(
    `- **By Severity:** critical=${stats.bySeverity.critical}, high=${stats.bySeverity.high}, medium=${stats.bySeverity.medium}, low=${stats.bySeverity.low}`,
  );
  lines.push(`- **Pre-existing Issues:** ${stats.preExistingCount}`);
  lines.push(`- **Candidates Evaluated:** ${stats.totalCandidates}`);
  if (coverage) {
    lines.push(
      `- **File Coverage:** ${coverage.totalChangedFiles} changed (${coverage.counts.eligible} eligible, ${coverage.counts.excluded} excluded, ${coverage.counts.unsupported} unsupported)`,
    );
  }
  lines.push(
    `- **Usage & Timing:** ${report.usage.totalTokens} tokens ($${report.usage.costTotal.toFixed(4)}), ${(report.timing.durationMs / 1000).toFixed(2)}s`,
  );
  lines.push("");

  if (incompleteReasons.length > 0) {
    lines.push("## Incomplete Coverage Notice");
    lines.push("");
    for (const reason of incompleteReasons) {
      lines.push(`- ${reason}`);
    }
    lines.push("");
  }

  const inlineComments = report.comments.filter(
    (c) => c.kind !== "summary" && c.location !== null,
  );
  const summaryComments = report.comments.filter(
    (c) => c.kind === "summary" || c.location === null,
  );

  lines.push("## Accepted Findings");
  lines.push("");

  if (report.comments.length === 0) {
    lines.push("No accepted findings.");
    lines.push("");
  } else {
    const renderCommentSection = (
      heading: string,
      items: readonly ReviewReport["comments"][number][],
    ) => {
      if (items.length === 0) return;
      lines.push(`### ${heading} (${items.length})`);
      lines.push("");
      for (const comment of items) {
        const candidate = findCandidateForComment(report, comment);
        const title = candidate?.title ?? comment.fingerprint;
        lines.push(
          `#### ${comment.id} [${comment.severity.toUpperCase()}] ${title}`,
        );
        lines.push("");
        lines.push(`- **Fingerprint:** \`${comment.fingerprint}\``);
        lines.push(`- **Kind:** \`${comment.kind}\``);
        lines.push(`- **Anchor:** ${comment.anchorId ? `\`${comment.anchorId}\`` : "none"}`);
        lines.push(`- **Location:** ${formatLocation(comment.location)}`);
        lines.push(`- **Decision:** \`${comment.decision}\``);
        lines.push("");
        lines.push(comment.body);
        lines.push("");
        if (comment.suggestion) {
          lines.push(`**Suggestion:** ${comment.suggestion}`);
          lines.push("");
        }
        lines.push("**Evidence:**");
        if (comment.evidence.length === 0) {
          lines.push("- (none)");
        } else {
          for (const ref of comment.evidence) {
            lines.push(`- \`${formatEvidenceRef(ref)}\``);
          }
        }
        lines.push("");
        lines.push("**Fix Prompt:**");
        lines.push("");
        lines.push("```text");
        lines.push(buildFixPrompt({ report, comment, candidate }));
        lines.push("```");
        lines.push("");
      }
    };

    renderCommentSection("Inline Findings", inlineComments);
    renderCommentSection("Summary Findings", summaryComments);
  }

  if (report.preExisting.length > 0) {
    lines.push(`## Pre-existing Issues (${report.preExisting.length})`);
    lines.push("");
    for (const issue of report.preExisting) {
      lines.push(`### ${issue.id} [${issue.severity.toUpperCase()}] ${issue.title}`);
      lines.push("");
      lines.push(`- **Fingerprint:** \`${issue.fingerprint}\``);
      lines.push(`- **Anchor:** ${issue.anchorId ? `\`${issue.anchorId}\`` : "none"}`);
      lines.push(`- **Location:** ${formatLocation(issue.location)}`);
      lines.push(`- **Reasons:** ${issue.reasons.join(" | ")}`);
      lines.push("");
      lines.push(issue.body);
      lines.push("");
      if (issue.suggestion) {
        lines.push(`**Suggestion:** ${issue.suggestion}`);
        lines.push("");
      }
      lines.push("**Evidence:**");
      for (const ref of issue.evidence) {
        lines.push(`- \`${formatEvidenceRef(ref)}\``);
      }
      lines.push("");
    }
  }

  if (report.errors.length > 0) {
    lines.push(`## Errors (${report.errors.length})`);
    lines.push("");
    for (const err of report.errors) {
      lines.push(`- ${err}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export interface RenderTerminalSummaryParams {
  report: ReviewReport;
  coverage?: CoverageReport | null;
  plan?: ReviewPlan | null;
  parentRunId?: string;
  reportPath?: string;
  markdownPath?: string;
  htmlPath?: string;
}

export function renderTerminalSummary(params: RenderTerminalSummaryParams): string {
  const { report, coverage, plan } = params;
  const stats = computeReportStats(report);
  const incompleteReasons = getIncompleteCoverageReasons({ report, coverage, plan });

  const sevParts = (["critical", "high", "medium", "low"] as const)
    .filter((s) => stats.bySeverity[s] > 0)
    .map((s) => `${s}:${stats.bySeverity[s]}`);
  const sevSummary = sevParts.length > 0 ? ` [${sevParts.join(", ")}]` : "";

  const parentSuffix = params.parentRunId ? ` (reverify of ${params.parentRunId})` : "";
  const lines: string[] = [
    `Review ${report.runId}${parentSuffix} ${report.status}: ${stats.totalComments} accepted finding(s)${sevSummary} (${stats.totalCandidates} candidate(s), ${stats.preExistingCount} pre-existing) | ${report.usage.totalTokens} tokens | ${(report.timing.durationMs / 1000).toFixed(1)}s`,
  ];

  if (incompleteReasons.length > 0) {
    lines.push(`Coverage notice: ${incompleteReasons.join(" ")}`);
  }

  if (report.errors.length > 0) {
    // Summarize top unique error reasons cleanly
    const reasonCounts = new Map<string, number>();
    for (const err of report.errors) {
      const colonIdx = err.indexOf(": ");
      const reason = colonIdx !== -1 ? err.slice(colonIdx + 2) : err;
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
    const topReasons = [...reasonCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([msg, count]) => (count > 1 ? `${msg} (×${count})` : msg));
    lines.push(`Errors: ${topReasons.join(" | ")}`);
  }

  if (params.reportPath || params.markdownPath || params.htmlPath) {
    const artifacts = [
      params.reportPath ? `json=${params.reportPath}` : null,
      params.markdownPath ? `md=${params.markdownPath}` : null,
      params.htmlPath ? `html=${params.htmlPath}` : null,
    ].filter((x): x is string => x !== null);
    lines.push(`Artifacts: ${artifacts.join(" | ")}`);
  }

  return lines.join("\n");
}

export function renderFindingDetail(params: {
  report: ReviewReport;
  findingId: string;
}): string | null {
  const { report, findingId } = params;
  const normalizedId = findingId.trim();

  const comment = report.comments.find(
    (c) => c.id.toLowerCase() === normalizedId.toLowerCase(),
  );
  if (comment) {
    const candidate = findCandidateForComment(report, comment);
    const decision = candidate
      ? report.decisions.find((d) => d.candidateId === candidate.id)
      : undefined;

    const lines: string[] = [
      `Finding ${comment.id} [${comment.severity.toUpperCase()}] (${comment.fingerprint}) — Run ${report.runId}`,
      `Kind: ${comment.kind}`,
      `Anchor: ${comment.anchorId ?? "none"} @ ${formatLocation(comment.location)}`,
      `Decision: ${comment.decision}`,
      "",
      comment.body,
    ];

    if (comment.suggestion) {
      lines.push("", `Suggestion: ${comment.suggestion}`);
    }

    lines.push("", "Evidence:");
    if (comment.evidence.length === 0) {
      lines.push("  (none)");
    } else {
      for (const ref of comment.evidence) {
        lines.push(`  - ${formatEvidenceRef(ref)}`);
      }
    }

    if (decision) {
      lines.push("", "Decision Record:");
      if (decision.record) {
        lines.push(decision.record);
      } else {
        lines.push(`  ${decision.decision}: ${decision.reasons.join(" | ")}`);
      }
    }

    lines.push("", "--- Copyable Fix Prompt ---");
    lines.push(buildFixPrompt({ report, comment, candidate }));

    return lines.join("\n");
  }

  const preExisting = report.preExisting.find(
    (p) => p.id.toLowerCase() === normalizedId.toLowerCase(),
  );
  if (preExisting) {
    const decision = report.decisions.find(
      (d) => d.candidateId === preExisting.candidateId,
    );
    const lines: string[] = [
      `Pre-existing ${preExisting.id} [${preExisting.severity.toUpperCase()}] (${preExisting.fingerprint}) — Run ${report.runId}`,
      `Anchor: ${preExisting.anchorId ?? "none"} @ ${formatLocation(preExisting.location)}`,
      `Reasons: ${preExisting.reasons.join(" | ")}`,
      "",
      preExisting.body,
    ];
    if (preExisting.suggestion) {
      lines.push("", `Suggestion: ${preExisting.suggestion}`);
    }
    lines.push("", "Evidence:");
    for (const ref of preExisting.evidence) {
      lines.push(`  - ${formatEvidenceRef(ref)}`);
    }
    if (decision?.record) {
      lines.push("", "Decision Record:", decision.record);
    }
    lines.push("", "--- Copyable Fix Prompt ---");
    lines.push(buildFixPrompt({ report, comment: preExisting }));
    return lines.join("\n");
  }

  return null;
}

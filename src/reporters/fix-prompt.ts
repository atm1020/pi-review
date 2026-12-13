import type {
  Candidate,
  EvidenceRef,
  Location,
  PreExistingIssue,
  ReviewComment,
  ReviewReport,
} from "../contracts/index.js";

export function formatLocation(location: Location | null): string {
  if (!location) {
    return "summary (no inline diff anchor)";
  }
  const filePath = location.side === "LEFT" ? location.oldPath : location.newPath;
  const lineRange =
    location.startLine === location.endLine
      ? `${location.startLine}`
      : `${location.startLine}-${location.endLine}`;
  return `${filePath}:${lineRange} (${location.side})`;
}

export function formatEvidenceRef(ref: EvidenceRef): string {
  const lineRange =
    ref.endLine && ref.endLine !== ref.line ? `${ref.line}-${ref.endLine}` : `${ref.line}`;
  const snippetPart = ref.snippet ? ` — ${ref.snippet.replace(/\s+/g, " ").trim()}` : "";
  return `${ref.revision}:${ref.path}:${lineRange}${snippetPart}`;
}

export function findCandidateForComment(
  report: ReviewReport,
  comment: ReviewComment,
): Candidate | undefined {
  return report.candidates.find(
    (c) =>
      c.fingerprint === comment.fingerprint &&
      (comment.anchorId === null || c.anchorId === comment.anchorId),
  ) ?? report.candidates.find((c) => c.fingerprint === comment.fingerprint);
}

function buildSuggestedRegressionCheck(params: {
  location: Location | null;
  candidate?: Candidate;
  fingerprint: string;
}): string {
  const fileHint = params.location
    ? params.location.side === "LEFT"
      ? params.location.oldPath
      : params.location.newPath
    : undefined;
  const symbolHint = params.candidate?.symbol;
  const triggerHint = params.candidate?.trigger;
  const effectHint = params.candidate?.effect;

  const parts: string[] = [];
  if (symbolHint && fileHint) {
    parts.push(`Add a focused regression test exercising \`${symbolHint}\` in \`${fileHint}\``);
  } else if (fileHint) {
    parts.push(`Add a focused regression test covering \`${fileHint}\``);
  } else {
    parts.push(`Add a focused regression test for \`${params.fingerprint}\``);
  }

  if (triggerHint && effectHint) {
    parts.push(`under the trigger "${triggerHint}" and assert that "${effectHint}" no longer occurs.`);
  } else if (triggerHint) {
    parts.push(`under the trigger "${triggerHint}" and verify the expected safe behavior.`);
  } else {
    parts.push("reproducing the reported condition before the fix and verifying it passes after the fix.");
  }

  return parts.join(" ");
}

export interface BuildFixPromptParams {
  report: ReviewReport;
  comment: ReviewComment | PreExistingIssue;
  candidate?: Candidate;
}

/**
 * Builds a copyable fix prompt containing the snapshot ID, claim, exact anchor/location,
 * cited evidence, suggested fix, and suggested regression check.
 */
export function buildFixPrompt(params: BuildFixPromptParams): string {
  const { report, comment } = params;
  const candidate =
    params.candidate ??
    ("candidateId" in comment
      ? report.candidates.find((c) => c.id === comment.candidateId)
      : findCandidateForComment(report, comment));

  const title =
    "title" in comment && comment.title
      ? comment.title
      : candidate?.title ?? comment.fingerprint;

  const anchorLine = comment.anchorId
    ? `${comment.anchorId} @ ${formatLocation(comment.location)}`
    : formatLocation(comment.location);

  const evidenceLines =
    comment.evidence.length > 0
      ? comment.evidence.map((ref) => `- ${formatEvidenceRef(ref)}`)
      : ["- (no explicit evidence lines recorded)"];

  const regressionCheck = buildSuggestedRegressionCheck({
    location: comment.location,
    candidate,
    fingerprint: comment.fingerprint,
  });

  const lines: string[] = [
    `Fix finding ${comment.id} [${comment.severity.toUpperCase()}] (${comment.fingerprint})`,
    `Run: ${report.runId}`,
    `Snapshot: ${report.snapshot.id} (${report.snapshot.kind}, base=${report.snapshot.baseRef}, target=${report.snapshot.targetRef})`,
    `Anchor: ${anchorLine}`,
    `Claim: ${title}`,
    `Details: ${comment.body}`,
  ];

  if (comment.suggestion) {
    lines.push(`Suggested fix: ${comment.suggestion}`);
  }

  lines.push("Cited evidence:");
  lines.push(...evidenceLines);
  lines.push(`Suggested regression check: ${regressionCheck}`);

  return lines.join("\n");
}

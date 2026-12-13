import type {
  CoverageReport,
  DiffFileEntry,
  ParsedDiff,
  ReviewComment,
  ReviewPlan,
  ReviewReport,
} from "../contracts/index.js";
import {
  buildFixPrompt,
  findCandidateForComment,
  formatLocation,
} from "./fix-prompt.js";
import {
  computeReportStats,
  getIncompleteCoverageReasons,
} from "./markdown-reporter.js";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface RenderedDiffLine {
  kind: "hunk" | "add" | "delete" | "context";
  oldLine: number | null;
  newLine: number | null;
  side: "LEFT" | "RIGHT" | null;
  text: string;
}

interface ParsedFileDiffLines {
  oldPath: string;
  newPath: string;
  lines: RenderedDiffLine[];
}

function parseUnifiedDiffLinesByFile(diffText: string): Map<string, ParsedFileDiffLines> {
  const result = new Map<string, ParsedFileDiffLines>();
  if (!diffText.trim()) return result;

  const rawLines = diffText.split(/\r?\n/);
  let current: ParsedFileDiffLines | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const stripGitPrefix = (raw: string): string => {
    const unquoted =
      raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) {
      return unquoted.slice(2);
    }
    return unquoted;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      const match = /^diff --git (.+?) (.+)$/.exec(line);
      const oldPath = match ? stripGitPrefix(match[1]!) : "";
      const newPath = match ? stripGitPrefix(match[2]!) : "";
      current = { oldPath, newPath, lines: [] };
      const key = newPath || oldPath;
      if (key) {
        result.set(key, current);
      }
      continue;
    }

    if (!current) continue;

    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        current.oldPath = stripGitPrefix(p);
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p !== "/dev/null") {
        current.newPath = stripGitPrefix(p);
        result.set(current.newPath, current);
      } else if (current.oldPath) {
        result.set(current.oldPath, current);
      }
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      inHunk = true;
      current.lines.push({
        kind: "hunk",
        oldLine: null,
        newLine: null,
        side: null,
        text: line,
      });
      continue;
    }

    if (!inHunk) continue;

    if (line.startsWith("+")) {
      current.lines.push({
        kind: "add",
        oldLine: null,
        newLine,
        side: "RIGHT",
        text: line.slice(1),
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      current.lines.push({
        kind: "delete",
        oldLine,
        newLine: null,
        side: "LEFT",
        text: line.slice(1),
      });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      current.lines.push({
        kind: "context",
        oldLine,
        newLine,
        side: "RIGHT",
        text: line.slice(1),
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return result;
}

function makeFileAnchorId(index: number): string {
  return `file-${index + 1}`;
}

export interface RenderHtmlReportParams {
  report: ReviewReport;
  coverage?: CoverageReport | null;
  diff?: ParsedDiff | null;
  diffText?: string | null;
  plan?: ReviewPlan | null;
}

export function renderHtmlReport(params: RenderHtmlReportParams): string {
  const { report, coverage, diff, plan } = params;
  const effectiveDiffText = params.diffText ?? diff?.diffText ?? "";
  const stats = computeReportStats(report);
  const incompleteReasons = getIncompleteCoverageReasons({ report, coverage, plan });

  // Build canonical ordered list of files to display in sidebar & diff sections
  const filePathSet = new Set<string>();
  const diffEntryByPath = new Map<string, DiffFileEntry>();
  if (diff) {
    for (const f of diff.files) {
      const p = f.newPath || f.oldPath;
      filePathSet.add(p);
      diffEntryByPath.set(p, f);
    }
  }
  for (const p of report.snapshot.changedFiles) {
    filePathSet.add(p);
  }
  for (const comment of report.comments) {
    if (comment.location) {
      const p =
        comment.location.side === "LEFT"
          ? comment.location.oldPath
          : comment.location.newPath;
      filePathSet.add(p);
    }
  }

  const orderedFiles = [...filePathSet].sort((a, b) => a.localeCompare(b));
  const fileAnchorByPath = new Map<string, string>();
  orderedFiles.forEach((p, idx) => {
    fileAnchorByPath.set(p, makeFileAnchorId(idx));
  });

  const parsedLinesByFile = parseUnifiedDiffLinesByFile(effectiveDiffText);

  const inlineCommentsByFile = new Map<string, ReviewComment[]>();
  const summaryComments: ReviewComment[] = [];

  for (const comment of report.comments) {
    if (comment.kind === "summary" || comment.location === null) {
      summaryComments.push(comment);
    } else {
      const p =
        comment.location.side === "LEFT"
          ? comment.location.oldPath
          : comment.location.newPath;
      const list = inlineCommentsByFile.get(p) ?? [];
      list.push(comment);
      inlineCommentsByFile.set(p, list);
    }
  }

  const renderEvidenceLinks = (comment: ReviewComment): string => {
    if (comment.evidence.length === 0) {
      return `<li class="muted">(no evidence lines recorded)</li>`;
    }
    return comment.evidence
      .map((ref) => {
        const lineRange =
          ref.endLine && ref.endLine !== ref.line
            ? `${ref.line}-${ref.endLine}`
            : `${ref.line}`;
        const label = `${ref.revision}:${ref.path}:${lineRange}`;
        const targetFileAnchor = fileAnchorByPath.get(ref.path);
        const href = targetFileAnchor ? `#${targetFileAnchor}` : "#summary";
        const snippetHtml = ref.snippet
          ? ` <code class="evidence-snippet">${escapeHtml(ref.snippet)}</code>`
          : "";
        return `<li><a class="evidence-link" href="${escapeHtml(href)}">${escapeHtml(label)}</a>${snippetHtml}</li>`;
      })
      .join("\n");
  };

  const renderFindingCard = (comment: ReviewComment): string => {
    const candidate = findCandidateForComment(report, comment);
    const title = candidate?.title ?? comment.fingerprint;
    const fixPrompt = buildFixPrompt({ report, comment, candidate });
    const locationStr = formatLocation(comment.location);
    const startLineAttr = comment.location ? String(comment.location.startLine) : "";
    const sideAttr = comment.location ? comment.location.side : "";
    const pathAttr = comment.location
      ? comment.location.side === "LEFT"
        ? comment.location.oldPath
        : comment.location.newPath
      : "";

    return `<article class="finding-card sev-${escapeHtml(comment.severity)}" data-finding-id="${escapeHtml(comment.id)}" data-severity="${escapeHtml(comment.severity)}" data-kind="${escapeHtml(comment.kind)}" data-anchor-id="${escapeHtml(comment.anchorId ?? "")}" data-path="${escapeHtml(pathAttr)}" data-side="${escapeHtml(sideAttr)}" data-start-line="${escapeHtml(startLineAttr)}">
  <header class="finding-header">
    <span class="badge badge-${escapeHtml(comment.severity)}">${escapeHtml(comment.severity.toUpperCase())}</span>
    <strong class="finding-id">${escapeHtml(comment.id)}</strong>
    <span class="finding-title">${escapeHtml(title)}</span>
    <span class="finding-meta">${escapeHtml(comment.anchorId ? `${comment.anchorId} · ` : "")}${escapeHtml(locationStr)}</span>
  </header>
  <p class="finding-body">${escapeHtml(comment.body)}</p>
  ${comment.suggestion ? `<p class="finding-suggestion"><strong>Suggestion:</strong> ${escapeHtml(comment.suggestion)}</p>` : ""}
  <div class="finding-evidence">
    <strong>Evidence:</strong>
    <ul>
      ${renderEvidenceLinks(comment)}
    </ul>
  </div>
  <details class="fix-prompt-box">
    <summary>Copyable Fix Prompt <button type="button" class="copy-btn" data-copy-target="prompt-${escapeHtml(comment.id)}">Copy</button></summary>
    <pre id="prompt-${escapeHtml(comment.id)}" class="fix-prompt">${escapeHtml(fixPrompt)}</pre>
  </details>
</article>`;
  };

  // Sidebar items
  const sidebarItemsHtml = orderedFiles
    .map((filePath) => {
      const anchor = fileAnchorByPath.get(filePath)!;
      const count = inlineCommentsByFile.get(filePath)?.length ?? 0;
      const badge =
        count > 0 ? `<span class="file-count-badge">${count}</span>` : "";
      return `<li><a href="#${escapeHtml(anchor)}" title="${escapeHtml(filePath)}"><span class="file-name">${escapeHtml(filePath)}</span>${badge}</a></li>`;
    })
    .join("\n");

  // File diff sections with inline comments anchored at their exact lines
  const fileSectionsHtml = orderedFiles
    .map((filePath) => {
      const anchor = fileAnchorByPath.get(filePath)!;
      const fileEntry = diffEntryByPath.get(filePath);
      const fileComments = [...(inlineCommentsByFile.get(filePath) ?? [])];
      const placedIds = new Set<string>();
      const parsedLines = parsedLinesByFile.get(filePath)?.lines ?? [];

      const rowsHtml: string[] = [];
      for (const line of parsedLines) {
        if (line.kind === "hunk") {
          rowsHtml.push(
            `<tr class="diff-hunk"><td colspan="3"><code>${escapeHtml(line.text)}</code></td></tr>`,
          );
          continue;
        }
        const prefix = line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " ";
        rowsHtml.push(
          `<tr class="diff-line diff-${line.kind}" data-old-line="${line.oldLine ?? ""}" data-new-line="${line.newLine ?? ""}">
  <td class="ln">${line.oldLine ?? ""}</td>
  <td class="ln">${line.newLine ?? ""}</td>
  <td class="code"><code>${prefix}${escapeHtml(line.text)}</code></td>
</tr>`,
        );

        // Attach inline comments anchored at this exact line and side
        const matching = fileComments.filter((c) => {
          if (placedIds.has(c.id) || !c.location) return false;
          if (c.location.side === "LEFT") {
            return line.side === "LEFT" && line.oldLine === c.location.startLine;
          }
          return line.side === "RIGHT" && line.newLine === c.location.startLine;
        });

        for (const comment of matching) {
          placedIds.add(comment.id);
          rowsHtml.push(
            `<tr class="inline-comment-row" data-severity="${escapeHtml(comment.severity)}" data-finding-id="${escapeHtml(comment.id)}"><td colspan="3">${renderFindingCard(comment)}</td></tr>`,
          );
        }
      }

      // Any inline comments for this file whose exact diff line wasn't present in parsedLines
      const unplaced = fileComments.filter((c) => !placedIds.has(c.id));
      const unplacedHtml =
        unplaced.length > 0
          ? `<div class="file-unplaced-comments">${unplaced.map(renderFindingCard).join("\n")}</div>`
          : "";

      const statusLabel = fileEntry ? fileEntry.status : "changed";
      const diffTableHtml =
        rowsHtml.length > 0
          ? `<table class="diff-table"><tbody>${rowsHtml.join("\n")}</tbody></table>`
          : `<p class="muted">No textual diff lines available for this file.</p>`;

      return `<section id="${escapeHtml(anchor)}" class="file-section" data-file-path="${escapeHtml(filePath)}">
  <header class="file-header">
    <h3>${escapeHtml(filePath)}</h3>
    <span class="file-status">${escapeHtml(statusLabel)}</span>
  </header>
  ${diffTableHtml}
  ${unplacedHtml}
</section>`;
    })
    .join("\n");

  const incompleteBannerHtml =
    incompleteReasons.length > 0
      ? `<div class="coverage-banner" role="alert" data-incomplete-coverage="true">
  <strong>Incomplete Coverage Notice</strong>
  <ul>
    ${incompleteReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("\n")}
  </ul>
</div>`
      : "";

  const summaryCommentsHtml =
    summaryComments.length > 0
      ? `<section id="summary-findings" class="summary-findings">
  <h2>Summary Findings (${summaryComments.length})</h2>
  ${summaryComments.map(renderFindingCard).join("\n")}
</section>`
      : "";

  const preExistingHtml =
    report.preExisting.length > 0
      ? `<section id="pre-existing" class="pre-existing-section">
  <h2>Pre-existing Issues (${report.preExisting.length})</h2>
  ${report.preExisting
    .map((issue) => {
      const fixPrompt = buildFixPrompt({ report, comment: issue });
      return `<article class="pre-existing-card" data-preexisting-id="${escapeHtml(issue.id)}" data-severity="${escapeHtml(issue.severity)}">
    <header class="finding-header">
      <span class="badge badge-${escapeHtml(issue.severity)}">${escapeHtml(issue.severity.toUpperCase())}</span>
      <strong>${escapeHtml(issue.id)}</strong>
      <span class="finding-title">${escapeHtml(issue.title)}</span>
      <span class="finding-meta">${escapeHtml(formatLocation(issue.location))}</span>
    </header>
    <p class="finding-body">${escapeHtml(issue.body)}</p>
    <p class="muted"><strong>Reasons:</strong> ${escapeHtml(issue.reasons.join(" | "))}</p>
    <details class="fix-prompt-box">
      <summary>Copyable Fix Prompt <button type="button" class="copy-btn" data-copy-target="prompt-${escapeHtml(issue.id)}">Copy</button></summary>
      <pre id="prompt-${escapeHtml(issue.id)}" class="fix-prompt">${escapeHtml(fixPrompt)}</pre>
    </details>
  </article>`;
    })
    .join("\n")}
</section>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Code Review Report — ${escapeHtml(report.runId)}</title>
  <style>
    :root {
      --bg: #0f172a;
      --panel: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --critical: #ef4444;
      --high: #f97316;
      --medium: #eab308;
      --low: #22c55e;
      --add-bg: rgba(34, 197, 94, 0.12);
      --del-bg: rgba(239, 68, 68, 0.14);
      --hunk-bg: rgba(56, 189, 248, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .layout {
      display: grid;
      grid-template-columns: 280px minmax(0, 1fr);
      min-height: 100vh;
    }
    .sidebar {
      border-right: 1px solid var(--border);
      background: var(--panel);
      padding: 16px;
      position: sticky;
      top: 0;
      height: 100vh;
      overflow-y: auto;
    }
    .sidebar h2 {
      font-size: 0.9rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin: 0 0 12px 0;
    }
    .sidebar ul {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .sidebar li a {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      color: var(--text);
      text-decoration: none;
      font-size: 0.875rem;
      word-break: break-all;
    }
    .sidebar li a:hover { background: rgba(148, 163, 184, 0.12); }
    .file-count-badge {
      background: var(--high);
      color: #0f172a;
      border-radius: 999px;
      padding: 1px 7px;
      font-size: 0.75rem;
      font-weight: 700;
      flex-shrink: 0;
    }
    .main {
      padding: 24px 32px;
      max-width: 1200px;
    }
    .summary-header {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
      margin-bottom: 20px;
    }
    .summary-header h1 { margin: 0 0 8px 0; font-size: 1.35rem; }
    .meta-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 12px 20px;
      font-size: 0.9rem;
      color: var(--muted);
    }
    .meta-grid strong { color: var(--text); }
    .coverage-banner {
      background: rgba(234, 179, 8, 0.14);
      border: 1px solid var(--medium);
      border-radius: 8px;
      padding: 12px 16px;
      margin-bottom: 20px;
    }
    .coverage-banner ul { margin: 6px 0 0 18px; padding: 0; }
    .filter-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      margin-bottom: 20px;
      padding: 12px 16px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .filter-bar label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      font-size: 0.875rem;
    }
    .file-section {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 20px;
      overflow: hidden;
    }
    .file-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 10px 16px;
      border-bottom: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.45);
    }
    .file-header h3 { margin: 0; font-size: 0.95rem; word-break: break-all; }
    .file-status { font-size: 0.75rem; color: var(--muted); text-transform: uppercase; }
    .diff-table {
      width: 100%;
      border-collapse: collapse;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.82rem;
    }
    .diff-table td { padding: 2px 8px; vertical-align: top; }
    .diff-table .ln {
      width: 48px;
      text-align: right;
      color: var(--muted);
      user-select: none;
      border-right: 1px solid var(--border);
    }
    .diff-table .code code { white-space: pre-wrap; word-break: break-word; }
    .diff-add { background: var(--add-bg); }
    .diff-delete { background: var(--del-bg); }
    .diff-hunk { background: var(--hunk-bg); color: var(--accent); }
    .finding-card, .pre-existing-card {
      background: #0b1220;
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: 8px;
      padding: 12px 14px;
      margin: 10px 0;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .sev-critical { border-left-color: var(--critical); }
    .sev-high { border-left-color: var(--high); }
    .sev-medium { border-left-color: var(--medium); }
    .sev-low { border-left-color: var(--low); }
    .finding-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }
    .finding-meta { color: var(--muted); font-size: 0.8rem; margin-left: auto; }
    .badge {
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 0.72rem;
      font-weight: 700;
      color: #0f172a;
    }
    .badge-critical { background: var(--critical); color: #fff; }
    .badge-high { background: var(--high); }
    .badge-medium { background: var(--medium); }
    .badge-low { background: var(--low); }
    .finding-body, .finding-suggestion { margin: 6px 0; }
    .finding-evidence ul { margin: 4px 0 8px 18px; padding: 0; }
    .evidence-link { color: var(--accent); text-decoration: none; }
    .evidence-link:hover { text-decoration: underline; }
    .evidence-snippet { color: var(--muted); font-size: 0.8rem; }
    .fix-prompt-box { margin-top: 8px; }
    .fix-prompt-box summary {
      cursor: pointer;
      color: var(--accent);
      font-size: 0.85rem;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .fix-prompt {
      background: #020617;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      overflow-x: auto;
      white-space: pre-wrap;
      font-size: 0.8rem;
      margin: 8px 0 0 0;
    }
    .copy-btn {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 8px;
      font-size: 0.75rem;
      cursor: pointer;
    }
    .copy-btn:hover { border-color: var(--accent); }
    .muted { color: var(--muted); }
    .hidden { display: none !important; }
    @media (max-width: 900px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar { position: static; height: auto; border-right: none; border-bottom: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <div class="layout">
    <nav class="sidebar" aria-label="Changed files">
      <h2>Files (${orderedFiles.length})</h2>
      <ul>
        ${sidebarItemsHtml || `<li class="muted">No changed files</li>`}
      </ul>
    </nav>
    <main class="main">
      <header id="summary" class="summary-header" data-run-id="${escapeHtml(report.runId)}" data-status="${escapeHtml(report.status)}" data-total-comments="${stats.totalComments}" data-count-critical="${stats.bySeverity.critical}" data-count-high="${stats.bySeverity.high}" data-count-medium="${stats.bySeverity.medium}" data-count-low="${stats.bySeverity.low}">
        <h1>Code Review Report — ${escapeHtml(report.runId)}</h1>
        <div class="meta-grid">
          <span><strong>Status:</strong> ${escapeHtml(report.status)}</span>
          <span><strong>Snapshot:</strong> ${escapeHtml(report.snapshot.id)} (${escapeHtml(report.snapshot.kind)})</span>
          <span><strong>Accepted Findings:</strong> ${stats.totalComments} (${stats.inlineComments} inline, ${stats.summaryComments} summary)</span>
          <span><strong>Critical:</strong> ${stats.bySeverity.critical}</span>
          <span><strong>High:</strong> ${stats.bySeverity.high}</span>
          <span><strong>Medium:</strong> ${stats.bySeverity.medium}</span>
          <span><strong>Low:</strong> ${stats.bySeverity.low}</span>
          <span><strong>Pre-existing:</strong> ${stats.preExistingCount}</span>
          <span><strong>Candidates:</strong> ${stats.totalCandidates}</span>
          <span><strong>Tokens:</strong> ${report.usage.totalTokens}</span>
        </div>
      </header>

      ${incompleteBannerHtml}

      <div class="filter-bar" role="region" aria-label="Severity filters">
        <strong>Filter by severity:</strong>
        <label><input type="checkbox" class="sev-filter" value="critical" checked /> Critical (${stats.bySeverity.critical})</label>
        <label><input type="checkbox" class="sev-filter" value="high" checked /> High (${stats.bySeverity.high})</label>
        <label><input type="checkbox" class="sev-filter" value="medium" checked /> Medium (${stats.bySeverity.medium})</label>
        <label><input type="checkbox" class="sev-filter" value="low" checked /> Low (${stats.bySeverity.low})</label>
      </div>

      ${summaryCommentsHtml}
      ${fileSectionsHtml}
      ${preExistingHtml}
    </main>
  </div>
  <script>
    (function () {
      var checkboxes = document.querySelectorAll('.sev-filter');
      function applyFilters() {
        var active = {};
        checkboxes.forEach(function (cb) { active[cb.value] = cb.checked; });
        document.querySelectorAll('[data-severity]').forEach(function (el) {
          var sev = el.getAttribute('data-severity');
          if (!sev) return;
          if (active[sev] === false) {
            el.classList.add('hidden');
          } else {
            el.classList.remove('hidden');
          }
        });
      }
      checkboxes.forEach(function (cb) { cb.addEventListener('change', applyFilters); });

      document.querySelectorAll('.copy-btn').forEach(function (btn) {
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var targetId = btn.getAttribute('data-copy-target');
          var pre = targetId ? document.getElementById(targetId) : null;
          if (!pre) return;
          var text = pre.textContent || '';
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              btn.textContent = 'Copied';
              setTimeout(function () { btn.textContent = 'Copy'; }, 1500);
            }).catch(function () {});
          }
        });
      });
    })();
  </script>
</body>
</html>
`;
}

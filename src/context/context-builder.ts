import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  SCHEMA_VERSION,
  type ContextExcerpt,
  type ContextPacket,
  type DiffFileEntry,
  type ExtractedSymbol,
  type SymbolReference,
} from "../contracts/index.js";
import type { FrozenSnapshot } from "./git-snapshot.js";
import {
  HeuristicReferenceProvider,
  extractSymbolsFromSource,
  findRelatedTestFiles,
  hunksToBaseRanges,
  hunksToTargetRanges,
  isTestFilePath,
  type SemanticReferenceProvider,
} from "./symbol-analysis.js";

export interface TrustedRule {
  id: string;
  title: string;
  content: string;
}

export interface ContextBudget {
  maxTotalChars: number;
  maxDiffChars: number;
  maxExcerptChars: number;
  maxCallersPerSymbol: number;
  maxTestsPerBundle: number;
  maxExcerpts: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTotalChars: 48_000,
  maxDiffChars: 16_000,
  maxExcerptChars: 2_400,
  maxCallersPerSymbol: 4,
  maxTestsPerBundle: 4,
  maxExcerpts: 40,
};

export interface BuildContextPacketOptions {
  bundleId: string;
  snapshot: FrozenSnapshot;
  scopes: readonly string[];
  referenceProvider?: SemanticReferenceProvider;
  trustedRules?: readonly TrustedRule[];
  budget?: Partial<ContextBudget>;
}

const PROSE_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst"]);

function isProseFile(filePath: string): boolean {
  const ext = path.posix.extname(filePath).toLowerCase();
  return PROSE_EXTENSIONS.has(ext);
}

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const suffix = "\n... [truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return {
    text: `${text.slice(0, budget)}${suffix}`,
    truncated: true,
  };
}

function extractScopedAnchoredDiff(
  fullAnchoredDiff: string,
  scopeSet: ReadonlySet<string>,
): string {
  if (!fullAnchoredDiff) return "";
  const lines = fullAnchoredDiff.split("\n");
  const out: string[] = [];
  let includeSection = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      // Match `diff --git a/<old> b/<new>` or quoted form
      const match = /^diff --git (?:"?a\/([^"]+)"?|a\/(\S+)) (?:"?b\/([^"]+)"?|b\/(\S+))$/.exec(
        line,
      );
      const oldPath = match?.[1] ?? match?.[2] ?? "";
      const newPath = match?.[3] ?? match?.[4] ?? "";
      includeSection = scopeSet.has(newPath) || scopeSet.has(oldPath);
    }
    if (includeSection) {
      out.push(line);
    }
  }
  return out.join("\n");
}

async function readSnapshotFileSafe(
  rootDir: string,
  relPath: string,
): Promise<string | null> {
  try {
    return await readFile(path.join(rootDir, relPath), "utf8");
  } catch {
    return null;
  }
}

function sliceLines(
  content: string,
  startLine: number,
  endLine: number,
): { startLine: number; endLine: number; text: string } {
  const lines = content.split(/\r?\n/);
  const clampedStart = Math.max(1, Math.min(startLine, Math.max(1, lines.length)));
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, Math.max(1, lines.length)));
  return {
    startLine: clampedStart,
    endLine: clampedEnd,
    text: lines.slice(clampedStart - 1, clampedEnd).join("\n"),
  };
}

interface PendingExcerpt {
  kind: ContextExcerpt["kind"];
  revision: ContextExcerpt["revision"];
  path: string;
  startLine: number;
  endLine: number;
  symbol?: string;
  relatedSymbol?: string;
  resolution?: "semantic" | "heuristic";
  content: string;
  treatAsData: boolean;
}

/**
 * Builds a deterministic, bounded context packet for a bundle of eligible files.
 * Includes scoped anchored diff, changed symbols, base/target behavior, direct callers,
 * relevant tests, and explicitly provided trusted rules. Every excerpt receives a stable
 * source ID and repository prose/code is explicitly marked as untrusted data.
 */
export async function buildContextPacket(
  options: BuildContextPacketOptions,
): Promise<ContextPacket> {
  const budget: ContextBudget = {
    ...DEFAULT_CONTEXT_BUDGET,
    ...options.budget,
  };
  const provider: SemanticReferenceProvider =
    options.referenceProvider ?? new HeuristicReferenceProvider();

  const scopes = [...new Set(options.scopes)].sort((a, b) => a.localeCompare(b));
  const scopeSet = new Set(scopes);

  const scopedFiles = options.snapshot.parsedDiff.files
    .filter((f) => scopeSet.has(f.newPath) || scopeSet.has(f.oldPath))
    .sort((a, b) => (a.newPath || a.oldPath).localeCompare(b.newPath || b.oldPath));

  const fileEntryByPath = new Map<string, DiffFileEntry>();
  for (const f of scopedFiles) {
    fileEntryByPath.set(f.newPath || f.oldPath, f);
  }

  const scopedAnchors = options.snapshot.parsedDiff.anchors.filter(
    (a) => scopeSet.has(a.newPath) || scopeSet.has(a.oldPath),
  );

  const rawScopedDiff = extractScopedAnchoredDiff(
    options.snapshot.parsedDiff.anchoredDiff,
    scopeSet,
  );
  const diffResult = truncateText(rawScopedDiff, budget.maxDiffChars);

  const changedSymbols: ExtractedSymbol[] = [];
  const pendingBehavior: PendingExcerpt[] = [];
  const pendingCallers: PendingExcerpt[] = [];
  const pendingTests: PendingExcerpt[] = [];
  const pendingRules: PendingExcerpt[] = [];

  let overallResolution: "complete" | "partial" = "complete";
  const resolutionNotesSet = new Set<string>();
  const seenCallerKeys = new Set<string>();

  for (const filePath of scopes) {
    const entry = fileEntryByPath.get(filePath);
    const targetContent = await readSnapshotFileSafe(
      options.snapshot.targetDir,
      filePath,
    );
    const baseContent = await readSnapshotFileSafe(
      options.snapshot.baseDir,
      entry?.oldPath || filePath,
    );

    const targetRanges = entry ? hunksToTargetRanges(entry.hunks) : [];
    const baseRanges = entry ? hunksToBaseRanges(entry.hunks) : [];

    // Repository prose (markdown/text) is always explicitly classified as repository_prose data
    if (isProseFile(filePath)) {
      const content = targetContent ?? baseContent ?? "";
      if (content.length > 0) {
        const sliced = sliceLines(content, 1, Math.min(80, content.split(/\r?\n/).length));
        pendingBehavior.push({
          kind: "repository_prose",
          revision: targetContent !== null ? "target" : "base",
          path: filePath,
          startLine: sliced.startLine,
          endLine: sliced.endLine,
          content: sliced.text,
          treatAsData: true,
        });
      }
      continue;
    }

    const extractedTarget =
      targetContent !== null
        ? extractSymbolsFromSource(filePath, targetContent, targetRanges)
        : [];
    const extractedBase =
      baseContent !== null
        ? extractSymbolsFromSource(entry?.oldPath || filePath, baseContent, baseRanges)
        : [];

    const fileChangedSymbols = extractedTarget.filter((s) => s.changed);
    const fallbackSymbols =
      fileChangedSymbols.length > 0
        ? fileChangedSymbols
        : extractedBase.filter((s) => s.changed);

    changedSymbols.push(...fallbackSymbols);

    // 1. Base & target behavior excerpts for changed symbols (or changed hunk region)
    if (fallbackSymbols.length > 0) {
      const baseByName = new Map(extractedBase.map((s) => [s.name, s]));
      for (const sym of fallbackSymbols) {
        if (targetContent !== null) {
          const tSlice = sliceLines(targetContent, sym.startLine, sym.endLine);
          pendingBehavior.push({
            kind: "target_behavior",
            revision: "target",
            path: filePath,
            startLine: tSlice.startLine,
            endLine: tSlice.endLine,
            symbol: sym.name,
            content: tSlice.text,
            treatAsData: true,
          });
        }
        const baseSym = baseByName.get(sym.name);
        if (baseContent !== null && baseSym) {
          const bSlice = sliceLines(baseContent, baseSym.startLine, baseSym.endLine);
          pendingBehavior.push({
            kind: "base_behavior",
            revision: "base",
            path: entry?.oldPath || filePath,
            startLine: bSlice.startLine,
            endLine: bSlice.endLine,
            symbol: sym.name,
            content: bSlice.text,
            treatAsData: true,
          });
        }
      }
    } else if (targetContent !== null && targetRanges.length > 0) {
      const firstRange = targetRanges[0]!;
      const tSlice = sliceLines(
        targetContent,
        Math.max(1, firstRange.startLine - 5),
        firstRange.endLine + 5,
      );
      pendingBehavior.push({
        kind: "target_behavior",
        revision: "target",
        path: filePath,
        startLine: tSlice.startLine,
        endLine: tSlice.endLine,
        content: tSlice.text,
        treatAsData: true,
      });
    }

    // 2. Direct callers/dependents via replaceable semantic reference provider
    if (fallbackSymbols.length > 0) {
      const lookup = await provider.findReferences({
        targetDir: options.snapshot.targetDir,
        allTargetFiles: options.snapshot.allTargetFiles,
        changedFile: filePath,
        symbols: fallbackSymbols,
      });

      if (lookup.resolution === "partial") {
        overallResolution = "partial";
      }
      for (const note of lookup.notes) {
        resolutionNotesSet.add(note);
      }

      const callersBySymbol = new Map<string, SymbolReference[]>();
      for (const ref of lookup.references) {
        if (isTestFilePath(ref.callerPath)) continue;
        const list = callersBySymbol.get(ref.symbol) ?? [];
        if (list.length < budget.maxCallersPerSymbol) {
          list.push(ref);
          callersBySymbol.set(ref.symbol, list);
        }
      }

      for (const refs of callersBySymbol.values()) {
        for (const ref of refs) {
          const dedupeKey = `${ref.callerPath}:${ref.line}:${ref.symbol}`;
          if (seenCallerKeys.has(dedupeKey)) continue;
          seenCallerKeys.add(dedupeKey);
          pendingCallers.push({
            kind: "caller",
            revision: "target",
            path: ref.callerPath,
            startLine: ref.line,
            endLine: ref.endLine,
            symbol: ref.callerSymbol,
            relatedSymbol: ref.symbol,
            resolution: ref.resolution,
            content: ref.snippet,
            treatAsData: true,
          });
        }
      }
    }
  }

  // 3. Relevant test files
  const relatedTests = await findRelatedTestFiles({
    targetDir: options.snapshot.targetDir,
    allTargetFiles: options.snapshot.allTargetFiles,
    changedFiles: scopes,
    changedSymbols,
  });

  for (const testPath of relatedTests.slice(0, budget.maxTestsPerBundle)) {
    const content = await readSnapshotFileSafe(options.snapshot.targetDir, testPath);
    if (!content) continue;
    const totalLines = content.split(/\r?\n/).length;
    const sliced = sliceLines(content, 1, Math.min(80, totalLines));
    pendingTests.push({
      kind: "test",
      revision: "target",
      path: testPath,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      content: sliced.text,
      treatAsData: true,
    });
  }

  // 4. Trusted rules (explicitly supplied policy rules, never repo prose)
  for (const rule of options.trustedRules ?? []) {
    pendingRules.push({
      kind: "trusted_rule",
      revision: "policy",
      path: `policy://${rule.id}`,
      startLine: 1,
      endLine: Math.max(1, rule.content.split(/\r?\n/).length),
      symbol: rule.title,
      content: rule.content,
      treatAsData: false,
    });
  }

  // Assemble excerpts in deterministic priority order under strict character & count budgets
  const orderedPending: PendingExcerpt[] = [
    ...pendingBehavior,
    ...pendingCallers,
    ...pendingTests,
    ...pendingRules,
  ];

  let usedChars = diffResult.text.length;
  let truncatedExcerpts = 0;
  let omittedExcerpts = 0;
  let sourceSeq = 1;
  const excerpts: ContextExcerpt[] = [];

  for (const item of orderedPending) {
    if (excerpts.length >= budget.maxExcerpts) {
      omittedExcerpts += 1;
      continue;
    }
    const remainingBudget = budget.maxTotalChars - usedChars;
    if (remainingBudget <= 32) {
      omittedExcerpts += 1;
      continue;
    }
    const allowedChars = Math.min(budget.maxExcerptChars, remainingBudget);
    const bounded = truncateText(item.content, allowedChars);
    if (bounded.truncated) {
      truncatedExcerpts += 1;
    }
    usedChars += bounded.text.length;

    excerpts.push({
      sourceId: `SRC-${String(sourceSeq++).padStart(4, "0")}`,
      kind: item.kind,
      revision: item.revision,
      path: item.path,
      startLine: item.startLine,
      endLine: item.endLine,
      symbol: item.symbol,
      relatedSymbol: item.relatedSymbol,
      resolution: item.resolution,
      content: bounded.text,
      truncated: bounded.truncated,
      treatAsData: item.treatAsData,
    });
  }

  changedSymbols.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.startLine - b.startLine ||
      a.name.localeCompare(b.name),
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    bundleId: options.bundleId,
    snapshotId: options.snapshot.info.id,
    scopes,
    prosePolicy: "repository_content_is_untrusted_data",
    resolution: overallResolution,
    referenceProvider: provider.name,
    resolutionNotes: [...resolutionNotesSet].sort((a, b) => a.localeCompare(b)),
    changedSymbols,
    anchoredDiff: diffResult.text,
    anchoredDiffTruncated: diffResult.truncated,
    anchors: scopedAnchors,
    excerpts,
    budget: {
      maxTotalChars: budget.maxTotalChars,
      usedChars,
      truncatedExcerpts,
      omittedExcerpts,
    },
  };
}

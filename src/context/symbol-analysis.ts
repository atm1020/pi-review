import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  DiffHunk,
  ExtractedSymbol,
  SymbolReference,
} from "../contracts/index.js";

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface ReferenceLookupParams {
  targetDir: string;
  allTargetFiles: readonly string[];
  changedFile: string;
  symbols: readonly ExtractedSymbol[];
}

export interface ReferenceLookupResult {
  references: SymbolReference[];
  resolution: "complete" | "partial";
  provider: string;
  notes: string[];
}

/**
 * Replaceable semantic reference lookup interface.
 * Implement this interface with a language server, TypeScript compiler API,
 * or SCIP/LSIF index to upgrade from heuristic (partial) to semantic reference resolution.
 */
export interface SemanticReferenceProvider {
  readonly name: string;
  findReferences(params: ReferenceLookupParams): Promise<ReferenceLookupResult>;
}

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
  ".php",
  ".cs",
  ".sql",
]);

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.mjs",
];

function rangesOverlap(a: LineRange, b: LineRange): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

export function hunksToTargetRanges(hunks: readonly DiffHunk[]): LineRange[] {
  return hunks.map((h) => {
    const start = Math.max(1, h.newStart);
    const end = Math.max(start, h.newStart + Math.max(1, h.newCount) - 1);
    return { startLine: start, endLine: end };
  });
}

export function hunksToBaseRanges(hunks: readonly DiffHunk[]): LineRange[] {
  return hunks.map((h) => {
    const start = Math.max(1, h.oldStart);
    const end = Math.max(start, h.oldStart + Math.max(1, h.oldCount) - 1);
    return { startLine: start, endLine: end };
  });
}

function findBraceBlockEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (ch === "{") {
        depth += 1;
        seenOpen = true;
      } else if (ch === "}") {
        depth -= 1;
        if (seenOpen && depth <= 0) {
          return i + 1;
        }
      }
    }
    // Single-line statement without braces (e.g. `export type Foo = string;`)
    if (!seenOpen && (line.trim().endsWith(";") || i - startIdx >= 3)) {
      return i + 1;
    }
  }
  return Math.min(lines.length, startIdx + 1);
}

function findPythonBlockEnd(lines: readonly string[], startIdx: number): number {
  const header = lines[startIdx] ?? "";
  const baseIndent = header.length - header.trimStart().length;
  let endLine = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) {
      break;
    }
    endLine = i + 1;
  }
  return endLine;
}

/**
 * Extracts top-level and class symbols using lightweight syntax/regex parsing.
 */
export function extractSymbolsFromSource(
  filePath: string,
  content: string,
  changedRanges: readonly LineRange[] = [],
): ExtractedSymbol[] {
  const lines = content.split(/\r?\n/);
  const ext = path.posix.extname(filePath).toLowerCase();
  const symbols: ExtractedSymbol[] = [];
  const seen = new Set<string>();

  const pushSymbol = (
    name: string,
    kind: ExtractedSymbol["kind"],
    startLine: number,
    endLine: number,
    exported: boolean,
    signature: string,
  ) => {
    const key = `${name}:${startLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    const range: LineRange = { startLine, endLine };
    const changed =
      changedRanges.length > 0
        ? changedRanges.some((r) => rangesOverlap(range, r))
        : false;
    symbols.push({
      name,
      kind,
      path: filePath,
      startLine,
      endLine,
      exported,
      signature: signature.trim(),
      changed,
    });
  };

  if (ext === ".py" || ext === ".pyi") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const fnMatch = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fnMatch?.[1]) {
        const endLine = findPythonBlockEnd(lines, i);
        const exported = !fnMatch[1].startsWith("_");
        pushSymbol(fnMatch[1], "function", i + 1, endLine, exported, line);
        continue;
      }
      const clsMatch = /^\s*class\s+([A-Za-z_]\w*)\b/.exec(line);
      if (clsMatch?.[1]) {
        const endLine = findPythonBlockEnd(lines, i);
        const exported = !clsMatch[1].startsWith("_");
        pushSymbol(clsMatch[1], "class", i + 1, endLine, exported, line);
      }
    }
    return symbols;
  }

  if (ext === ".sql") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const sqlMatch =
        /^\s*(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|INDEX|FUNCTION|TRIGGER|PROCEDURE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["`]?([A-Za-z_][\w.]*)["`]?/i.exec(
          line,
        );
      if (sqlMatch?.[1]) {
        let endLine = i + 1;
        for (let j = i; j < lines.length; j += 1) {
          endLine = j + 1;
          if ((lines[j] ?? "").includes(";")) break;
        }
        pushSymbol(sqlMatch[1], "sql_object", i + 1, endLine, true, line);
      }
    }
    return symbols;
  }

  if (ext === ".go") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const goFn = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      if (goFn?.[1]) {
        const endLine = findBraceBlockEnd(lines, i);
        const exported = /^[A-Z]/.test(goFn[1]);
        pushSymbol(goFn[1], "function", i + 1, endLine, exported, line);
        continue;
      }
      const goType = /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/.exec(line);
      if (goType?.[1]) {
        const endLine = findBraceBlockEnd(lines, i);
        const exported = /^[A-Z]/.test(goType[1]);
        pushSymbol(goType[1], "type", i + 1, endLine, exported, line);
      }
    }
    return symbols;
  }

  // Default: TypeScript / JavaScript / brace-delimited languages
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) {
      continue;
    }

    // Function declaration: [export] [default] [async] function name(...)
    const fnMatch =
      /^(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/.exec(
        trimmed,
      );
    if (fnMatch?.[2]) {
      const endLine = findBraceBlockEnd(lines, i);
      pushSymbol(fnMatch[2], "function", i + 1, endLine, Boolean(fnMatch[1]), line);
      continue;
    }

    // Arrow or function expression assigned to const/let/var
    const arrowMatch =
      /^(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(
        trimmed,
      );
    if (arrowMatch?.[2]) {
      const endLine = findBraceBlockEnd(lines, i);
      pushSymbol(arrowMatch[2], "function", i + 1, endLine, Boolean(arrowMatch[1]), line);
      continue;
    }

    // Exported const (e.g. Zod schemas, route handlers, constants)
    const exportConstMatch =
      /^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/.exec(trimmed);
    if (exportConstMatch?.[1]) {
      const endLine = findBraceBlockEnd(lines, i);
      pushSymbol(exportConstMatch[1], "const", i + 1, endLine, true, line);
      continue;
    }

    // Class declaration
    const classMatch =
      /^(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/.exec(
        trimmed,
      );
    if (classMatch?.[2]) {
      const endLine = findBraceBlockEnd(lines, i);
      pushSymbol(classMatch[2], "class", i + 1, endLine, Boolean(classMatch[1]), line);
      continue;
    }

    // Interface / type alias
    const ifaceMatch =
      /^(export\s+)?(interface|type)\s+([A-Za-z_$][\w$]*)\b/.exec(trimmed);
    if (ifaceMatch?.[3]) {
      const endLine = findBraceBlockEnd(lines, i);
      const kind = ifaceMatch[2] === "interface" ? "interface" : "type";
      pushSymbol(ifaceMatch[3], kind, i + 1, endLine, Boolean(ifaceMatch[1]), line);
      continue;
    }

    // Route registration (Express / Fastify / Hono)
    const routeMatch =
      /\b(?:app|router|server)\.(get|post|put|patch|delete|all)\s*\(\s*["'`]([^"'`]+)["'`]/.exec(
        trimmed,
      );
    if (routeMatch?.[1] && routeMatch[2]) {
      const endLine = findBraceBlockEnd(lines, i);
      pushSymbol(
        `${routeMatch[1].toUpperCase()} ${routeMatch[2]}`,
        "route",
        i + 1,
        endLine,
        true,
        line,
      );
    }
  }

  return symbols;
}

export function findEnclosingSymbol(
  symbols: readonly ExtractedSymbol[],
  line: number,
): ExtractedSymbol | undefined {
  let best: ExtractedSymbol | undefined;
  for (const sym of symbols) {
    if (sym.startLine <= line && line <= sym.endLine) {
      if (!best || sym.endLine - sym.startLine < best.endLine - best.startLine) {
        best = sym;
      }
    }
  }
  return best;
}

/**
 * Extracts raw module import specifiers from JS/TS/Python source text.
 */
export function extractImportSpecifiers(content: string): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+/gm,
  ];
  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      if (match[1]) {
        specifiers.add(match[1]);
      }
    }
  }
  return [...specifiers].sort((a, b) => a.localeCompare(b));
}

/**
 * Resolves a relative import specifier against the snapshot's file list.
 * Handles TypeScript ESM `.js` -> `.ts`/`.tsx` extension rewriting.
 */
export function resolveRelativeImport(
  fromFile: string,
  specifier: string,
  allFilesSet: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const fromDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(fromDir, specifier));

  const candidates = new Set<string>();
  candidates.add(joined);

  // Rewrite .js/.mjs/.cjs -> .ts/.tsx/.mts/.cts for TypeScript ESM imports
  if (/\.(?:js|mjs|cjs)$/.test(joined)) {
    const stem = joined.replace(/\.(?:js|mjs|cjs)$/, "");
    candidates.add(`${stem}.ts`);
    candidates.add(`${stem}.tsx`);
    candidates.add(`${stem}.mts`);
    candidates.add(`${stem}.cts`);
    candidates.add(`${stem}.js`);
    candidates.add(`${stem}.jsx`);
  }

  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.add(`${joined}${ext}`);
  }

  for (const candidate of candidates) {
    if (allFilesSet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(normalized);
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(normalized) ||
    /\.(?:test|spec)\.[^/]+$/.test(base) ||
    /^test_[^/]+\.py$/.test(base) ||
    /_test\.go$/.test(base)
  );
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildWindowSnippet(
  lines: readonly string[],
  centerLine: number,
  radius = 3,
): { startLine: number; endLine: number; snippet: string } {
  const startLine = Math.max(1, centerLine - radius);
  const endLine = Math.min(lines.length, centerLine + radius);
  const snippet = lines.slice(startLine - 1, endLine).join("\n");
  return { startLine, endLine, snippet };
}

/**
 * Default heuristic reference lookup provider.
 * Uses file paths, relative import resolution, syntax/regex symbol extraction,
 * and identifier search across the frozen target snapshot.
 * Explicitly labels results as `resolution: "partial"`.
 */
export class HeuristicReferenceProvider implements SemanticReferenceProvider {
  readonly name = "heuristic-import-regex";

  async findReferences(
    params: ReferenceLookupParams,
  ): Promise<ReferenceLookupResult> {
    const { targetDir, allTargetFiles, changedFile, symbols } = params;
    const searchableSymbols = symbols.filter(
      (s) => s.kind !== "route" && s.name.length >= 2,
    );
    if (searchableSymbols.length === 0) {
      return {
        references: [],
        resolution: "partial",
        provider: this.name,
        notes: [
          "No changed symbols extracted for reference lookup.",
        ],
      };
    }

    const allFilesSet = new Set(allTargetFiles);
    const candidateFiles = [...allTargetFiles]
      .filter((f) => {
        if (f === changedFile) return false;
        const ext = path.posix.extname(f).toLowerCase();
        return CODE_EXTENSIONS.has(ext);
      })
      .sort((a, b) => a.localeCompare(b));

    const symbolRegexes = searchableSymbols.map((sym) => ({
      sym,
      re: new RegExp(`\\b${escapeRegExp(sym.name)}\\b`),
    }));

    const references: SymbolReference[] = [];

    for (const candidateFile of candidateFiles) {
      let content: string;
      try {
        content = await readFile(path.join(targetDir, candidateFile), "utf8");
      } catch {
        continue;
      }

      const imports = extractImportSpecifiers(content);
      const importsChangedFile = imports.some(
        (spec) => resolveRelativeImport(candidateFile, spec, allFilesSet) === changedFile,
      );

      // Quick pre-check before splitting lines
      const matchingSymbols = symbolRegexes.filter(({ re }) => re.test(content));
      if (matchingSymbols.length === 0) continue;

      // Require either a resolved import of the changed file OR a call/usage site (for non-import languages)
      const ext = path.posix.extname(candidateFile).toLowerCase();
      const isJsTs = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext);
      if (isJsTs && !importsChangedFile) {
        // Still allow if a test or same-directory file references an exported symbol directly
        const sameDir =
          path.posix.dirname(candidateFile) === path.posix.dirname(changedFile);
        if (!sameDir && !isTestFilePath(candidateFile)) {
          continue;
        }
      }

      const lines = content.split(/\r?\n/);
      const fileSymbols = extractSymbolsFromSource(candidateFile, content);

      for (const { sym, re } of matchingSymbols) {
        for (let i = 0; i < lines.length; i += 1) {
          const lineText = lines[i] ?? "";
          const trimmed = lineText.trim();
          // Skip import/export declaration lines themselves so we focus on actual call/usage sites
          if (
            trimmed.startsWith("import ") ||
            trimmed.startsWith("export ") && trimmed.includes(" from ")
          ) {
            continue;
          }
          if (trimmed.startsWith("//") || trimmed.startsWith("*")) {
            continue;
          }
          if (!re.test(lineText)) continue;

          const lineNumber = i + 1;
          const enclosing = findEnclosingSymbol(fileSymbols, lineNumber);
          const window = buildWindowSnippet(lines, lineNumber, 3);
          const startLine = enclosing ? Math.min(enclosing.startLine, window.startLine) : window.startLine;
          const endLine = enclosing ? Math.max(enclosing.endLine, window.endLine) : window.endLine;
          const snippet = lines.slice(startLine - 1, Math.min(lines.length, startLine + 24)).join("\n");

          references.push({
            symbol: sym.name,
            definedIn: changedFile,
            callerPath: candidateFile,
            callerSymbol: enclosing?.name,
            line: lineNumber,
            endLine: Math.min(endLine, startLine + 24),
            snippet,
            resolution: "heuristic",
          });
          // Record first call site per symbol per caller file to keep bounded & deterministic
          break;
        }
      }
    }

    references.sort(
      (a, b) =>
        a.callerPath.localeCompare(b.callerPath) ||
        a.line - b.line ||
        a.symbol.localeCompare(b.symbol),
    );

    return {
      references,
      resolution: "partial",
      provider: this.name,
      notes: [
        "Heuristic import + regex reference lookup provides partial resolution; dynamic dispatch, aliased re-exports, and cross-package callers may not be resolved.",
      ],
    };
  }
}

/**
 * Finds test files relevant to a set of changed files and symbols using
 * path conventions, resolved imports, and symbol name matches.
 */
export async function findRelatedTestFiles(params: {
  targetDir: string;
  allTargetFiles: readonly string[];
  changedFiles: readonly string[];
  changedSymbols: readonly ExtractedSymbol[];
}): Promise<string[]> {
  const { targetDir, allTargetFiles, changedFiles, changedSymbols } = params;
  const allFilesSet = new Set(allTargetFiles);
  const changedSet = new Set(changedFiles);
  const testFiles = [...allTargetFiles]
    .filter((f) => isTestFilePath(f))
    .sort((a, b) => a.localeCompare(b));

  if (testFiles.length === 0) return [];

  const changedStems = new Set(
    changedFiles.map((f) =>
      path.posix
        .basename(f)
        .replace(/\.[^.]+$/, "")
        .toLowerCase(),
    ),
  );
  const symbolRegexes = changedSymbols
    .filter((s) => s.kind !== "route" && s.name.length >= 3)
    .map((s) => new RegExp(`\\b${escapeRegExp(s.name)}\\b`));

  const matched = new Set<string>();

  for (const testFile of testFiles) {
    if (changedSet.has(testFile)) {
      matched.add(testFile);
      continue;
    }

    const baseLower = path.posix.basename(testFile).toLowerCase();
    const stemMatch = [...changedStems].some(
      (stem) => stem.length >= 2 && baseLower.includes(stem),
    );
    if (stemMatch) {
      matched.add(testFile);
      continue;
    }

    let content: string;
    try {
      content = await readFile(path.join(targetDir, testFile), "utf8");
    } catch {
      continue;
    }

    const imports = extractImportSpecifiers(content);
    const importsChanged = imports.some((spec) => {
      const resolved = resolveRelativeImport(testFile, spec, allFilesSet);
      return resolved !== null && changedSet.has(resolved);
    });
    if (importsChanged) {
      matched.add(testFile);
      continue;
    }

    if (symbolRegexes.some((re) => re.test(content))) {
      matched.add(testFile);
    }
  }

  return [...matched].sort((a, b) => a.localeCompare(b));
}

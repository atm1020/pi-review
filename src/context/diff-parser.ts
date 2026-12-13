import { createHash } from "node:crypto";
import type {
  DiffAnchor,
  DiffFileEntry,
  DiffHunk,
  ParsedDiff,
} from "../contracts/index.js";

export interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: DiffFileEntry["status"];
  oldPath: string;
  newPath: string;
  isSubmodule: boolean;
}

export interface ParsedDiffWithText extends ParsedDiff {
  anchoredDiff: string;
  anchorById: Map<string, DiffAnchor>;
}

function mapRawStatus(code: string): DiffFileEntry["status"] {
  const ch = code[0];
  switch (ch) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "typechange";
    default:
      return "modified";
  }
}

/**
 * Parses `git diff --raw -z --find-renames` output into exact file entries.
 * Handles spaces, quotes, tabs, and non-ASCII filenames without escaping ambiguity.
 */
export function parseGitRawDiffZ(rawZ: string): RawDiffEntry[] {
  if (!rawZ) return [];
  const parts = rawZ.split("\0");
  const entries: RawDiffEntry[] = [];

  let i = 0;
  while (i < parts.length) {
    const header = parts[i];
    if (!header || !header.startsWith(":")) {
      i += 1;
      continue;
    }

    const meta = header.slice(1).split(" ");
    const oldMode = meta[0] ?? "000000";
    const newMode = meta[1] ?? "000000";
    const oldSha = meta[2] ?? "";
    const newSha = meta[3] ?? "";
    const statusCode = meta[4] ?? "M";
    const status = mapRawStatus(statusCode);

    const path1 = parts[i + 1] ?? "";
    let oldPath = path1;
    let newPath = path1;
    if (status === "renamed" || status === "copied") {
      newPath = parts[i + 2] ?? path1;
      i += 3;
    } else {
      i += 2;
    }

    if (!oldPath && !newPath) continue;

    entries.push({
      oldMode,
      newMode,
      oldSha,
      newSha,
      status,
      oldPath,
      newPath,
      isSubmodule: oldMode === "160000" || newMode === "160000",
    });
  }

  return entries;
}

function hashLineContent(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function unquoteGitPath(rawPath: string): string {
  if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
    // Handle standard C-style escapes Git may emit for control chars/quotes
    const inner = rawPath.slice(1, -1);
    return inner.replace(/\\([\\ntr"]|[0-7]{3})/g, (_m, seq: string) => {
      if (seq === "\\") return "\\";
      if (seq === "n") return "\n";
      if (seq === "t") return "\t";
      if (seq === "r") return "\r";
      if (seq === '"') return '"';
      return String.fromCharCode(Number.parseInt(seq, 8));
    });
  }
  return rawPath;
}

function stripDiffPrefix(p: string): string {
  const unquoted = unquoteGitPath(p.trim());
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) {
    return unquoted.slice(2);
  }
  return unquoted;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses a Git unified diff alongside `git diff --raw -z` metadata and assigns
 * deterministic snapshot-scoped anchor IDs (`A0001`, `A0002`, ...) to every eligible diff line.
 */
export function parseGitUnifiedDiff(
  unifiedDiff: string,
  rawEntries: readonly RawDiffEntry[] = [],
): ParsedDiffWithText {
  const files: DiffFileEntry[] = [];
  const anchors: DiffAnchor[] = [];
  const anchorById = new Map<string, DiffAnchor>();
  const anchoredLines: string[] = [];

  const rawQueue = [...rawEntries];
  const rawByNewPath = new Map<string, RawDiffEntry>();
  const rawByOldPath = new Map<string, RawDiffEntry>();
  for (const entry of rawEntries) {
    rawByNewPath.set(entry.newPath, entry);
    rawByOldPath.set(entry.oldPath, entry);
  }

  const lines = unifiedDiff.length > 0 ? unifiedDiff.split("\n") : [];
  // Remove single trailing empty element produced by final newline
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let hunkSeq = 1;
  let anchorSeq = 1;

  let currentFile: DiffFileEntry | null = null;
  let currentHunk: DiffHunk | null = null;
  let curOldLine = 0;
  let curNewLine = 0;
  let remainingOld = 0;
  let remainingNew = 0;
  let lastLineKind: "add" | "delete" | "context" | null = null;
  let rawCursor = 0;

  const finalizeCurrentFile = () => {
    if (currentFile) {
      files.push(currentFile);
      currentFile = null;
      currentHunk = null;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const hasCr = rawLine.endsWith("\r");
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith("diff --git ")) {
      finalizeCurrentFile();

      const matchedRaw = rawQueue[rawCursor];
      rawCursor += 1;

      currentFile = {
        status: matchedRaw?.status ?? "modified",
        oldPath: matchedRaw?.oldPath ?? "",
        newPath: matchedRaw?.newPath ?? "",
        isBinary: false,
        isSubmodule: matchedRaw?.isSubmodule ?? false,
        hasCrlf: false,
        missingFinalNewlineOld: false,
        missingFinalNewlineNew: false,
        hunks: [],
      };
      currentHunk = null;
      lastLineKind = null;
      anchoredLines.push(line);
      continue;
    }

    if (!currentFile) {
      continue;
    }

    // Header lines before hunks
    if (!currentHunk) {
      if (line.startsWith("rename from ")) {
        currentFile.status = "renamed";
        if (!currentFile.oldPath) {
          currentFile.oldPath = unquoteGitPath(line.slice("rename from ".length));
        }
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("rename to ")) {
        currentFile.status = "renamed";
        if (!currentFile.newPath) {
          currentFile.newPath = unquoteGitPath(line.slice("rename to ".length));
        }
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("new file mode ")) {
        currentFile.status = "added";
        if (line.includes("160000")) currentFile.isSubmodule = true;
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        currentFile.status = "deleted";
        if (line.includes("160000")) currentFile.isSubmodule = true;
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("index ") && line.endsWith(" 160000")) {
        currentFile.isSubmodule = true;
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        currentFile.isBinary = true;
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (p !== "/dev/null" && !currentFile.oldPath) {
          currentFile.oldPath = stripDiffPrefix(p);
        }
        anchoredLines.push(line);
        continue;
      }
      if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p !== "/dev/null" && !currentFile.newPath) {
          currentFile.newPath = stripDiffPrefix(p);
        }
        // Fallback fill for added/deleted files when rawEntries wasn't provided
        if (!currentFile.oldPath && currentFile.newPath) {
          currentFile.oldPath = currentFile.newPath;
        }
        if (!currentFile.newPath && currentFile.oldPath) {
          currentFile.newPath = currentFile.oldPath;
        }
        const byPath =
          rawByNewPath.get(currentFile.newPath) ?? rawByOldPath.get(currentFile.oldPath);
        if (byPath) {
          currentFile.status = byPath.status;
          currentFile.oldPath = byPath.oldPath;
          currentFile.newPath = byPath.newPath;
          currentFile.isSubmodule = currentFile.isSubmodule || byPath.isSubmodule;
        }
        anchoredLines.push(line);
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      // Submodules and binary files never get inline anchors
      if (currentFile.isSubmodule || currentFile.isBinary) {
        anchoredLines.push(line);
        continue;
      }
      const oldStart = Number.parseInt(hunkMatch[1] ?? "0", 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? "0", 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      const hunkId = `H${String(hunkSeq++).padStart(4, "0")}`;
      currentHunk = {
        id: hunkId,
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: line,
        anchorIds: [],
      };
      currentFile.hunks.push(currentHunk);
      curOldLine = oldStart;
      curNewLine = newStart;
      remainingOld = oldCount;
      remainingNew = newCount;
      lastLineKind = null;
      anchoredLines.push(`[${hunkId}] ${line}`);
      continue;
    }

    if (currentHunk && !currentFile.isSubmodule && !currentFile.isBinary) {
      if (line.startsWith("\\ No newline at end of file")) {
        if (lastLineKind === "delete") {
          currentFile.missingFinalNewlineOld = true;
        } else if (lastLineKind === "add") {
          currentFile.missingFinalNewlineNew = true;
        } else if (lastLineKind === "context") {
          currentFile.missingFinalNewlineOld = true;
          currentFile.missingFinalNewlineNew = true;
        }
        anchoredLines.push(line);
        continue;
      }

      if (remainingOld > 0 || remainingNew > 0) {
        const prefix = line[0];
        const text = line.slice(1);
        if (hasCr) {
          currentFile.hasCrlf = true;
        }

        if (prefix === "+" && remainingNew > 0) {
          const anchorId = `A${String(anchorSeq++).padStart(4, "0")}`;
          const anchor: DiffAnchor = {
            id: anchorId,
            hunkId: currentHunk.id,
            oldPath: currentFile.oldPath,
            newPath: currentFile.newPath,
            oldLine: null,
            newLine: curNewLine,
            side: "RIGHT",
            kind: "add",
            contentHash: hashLineContent(text),
          };
          anchors.push(anchor);
          anchorById.set(anchorId, anchor);
          currentHunk.anchorIds.push(anchorId);
          anchoredLines.push(`[${anchorId}] +${text}`);
          curNewLine += 1;
          remainingNew -= 1;
          lastLineKind = "add";
          continue;
        }

        if (prefix === "-" && remainingOld > 0) {
          const anchorId = `A${String(anchorSeq++).padStart(4, "0")}`;
          const anchor: DiffAnchor = {
            id: anchorId,
            hunkId: currentHunk.id,
            oldPath: currentFile.oldPath,
            newPath: currentFile.newPath,
            oldLine: curOldLine,
            newLine: null,
            side: "LEFT",
            kind: "delete",
            contentHash: hashLineContent(text),
          };
          anchors.push(anchor);
          anchorById.set(anchorId, anchor);
          currentHunk.anchorIds.push(anchorId);
          anchoredLines.push(`[${anchorId}] -${text}`);
          curOldLine += 1;
          remainingOld -= 1;
          lastLineKind = "delete";
          continue;
        }

        if (prefix === " " && remainingOld > 0 && remainingNew > 0) {
          const anchorId = `A${String(anchorSeq++).padStart(4, "0")}`;
          const anchor: DiffAnchor = {
            id: anchorId,
            hunkId: currentHunk.id,
            oldPath: currentFile.oldPath,
            newPath: currentFile.newPath,
            oldLine: curOldLine,
            newLine: curNewLine,
            side: "RIGHT",
            kind: "context",
            contentHash: hashLineContent(text),
          };
          anchors.push(anchor);
          anchorById.set(anchorId, anchor);
          currentHunk.anchorIds.push(anchorId);
          anchoredLines.push(`[${anchorId}]  ${text}`);
          curOldLine += 1;
          curNewLine += 1;
          remainingOld -= 1;
          remainingNew -= 1;
          lastLineKind = "context";
          continue;
        }
      }
    }

    anchoredLines.push(line);
  }

  finalizeCurrentFile();

  // Include any raw entries that produced no unified diff body (e.g. pure 100% rename or empty file)
  if (rawEntries.length > files.length) {
    const seen = new Set(files.map((f) => `${f.oldPath}->${f.newPath}`));
    for (const raw of rawEntries) {
      const key = `${raw.oldPath}->${raw.newPath}`;
      if (!seen.has(key)) {
        files.push({
          status: raw.status,
          oldPath: raw.oldPath,
          newPath: raw.newPath,
          isBinary: false,
          isSubmodule: raw.isSubmodule,
          hasCrlf: false,
          missingFinalNewlineOld: false,
          missingFinalNewlineNew: false,
          hunks: [],
        });
      }
    }
  }

  return {
    files,
    anchors,
    anchoredDiff: anchoredLines.join("\n"),
    anchorById,
  };
}

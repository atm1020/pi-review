import path from "node:path";
import {
  SCHEMA_VERSION,
  type CoverageReport,
  type DiffAnchor,
  type DiffFileEntry,
  type ExclusionReason,
  type FileDisposition,
  type ParsedDiff,
} from "../contracts/index.js";

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "uv.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "podfile.lock",
  "mix.lock",
  "pubspec.lock",
  "package.resolved",
  "gradle.lockfile",
]);

const DEPENDENCY_SEGMENTS = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "third-party",
  ".pnpm",
  "bower_components",
  "pods",
]);

const GENERATED_SEGMENTS = new Set([
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  "coverage",
  "__generated__",
  "generated",
  "gen",
]);

const GENERATED_FILENAME_PATTERNS: readonly RegExp[] = [
  /\.min\.(?:js|mjs|cjs|css)$/i,
  /\.map$/i,
  /\.pb\.(?:go|ts|js|cc|h)$/i,
  /_pb\.(?:js|ts|py)$/i,
  /\.generated\.[^/]+$/i,
  /\.gen\.[^/]+$/i,
  /\.g\.dart$/i,
  /\.snap$/i,
];

const GENERATED_HEADER_PATTERNS: readonly RegExp[] = [
  /@generated\b/i,
  /\bdo\s+not\s+edit\b/i,
  /\bcode\s+generated\s+by\b/i,
  /\bauto-?generated\b/i,
  /\bthis\s+file\s+is\s+automatically\s+generated\b/i,
];

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
  ".avif",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".a",
  ".o",
  ".obj",
  ".jar",
  ".war",
  ".class",
  ".pyc",
  ".pyo",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".eot",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".bin",
]);

const SUPPORTED_LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".rb": "ruby",
  ".php": "php",
  ".cs": "csharp",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".swift": "swift",
  ".scala": "scala",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".sql": "sql",
  ".prisma": "prisma",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".proto": "protobuf",
  ".avsc": "avro",
  ".json": "json",
  ".jsonc": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".xml": "xml",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".md": "markdown",
  ".mdx": "markdown",
  ".txt": "text",
};

const SUPPORTED_BASENAMES: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  jenkinsfile: "groovy",
  justfile: "justfile",
  procfile: "procfile",
  ".gitignore": "gitignore",
  ".editorconfig": "editorconfig",
  ".env.example": "dotenv",
};

export const DEFAULT_MAX_CHANGED_LINES_PER_FILE = 1000;

export interface ClassifyChangedFilesOptions {
  snapshotId: string;
  parsedDiff: ParsedDiff;
  /** Optional map of file path -> file text (used to detect generated headers). */
  fileContents?: ReadonlyMap<string, string>;
  /** Per-file changed-line gate (added + deleted). Files exceeding this are excluded as `large_diff`. */
  maxChangedLinesPerFile?: number;
}

export function detectLanguage(filePath: string): string | undefined {
  const base = path.posix.basename(filePath).toLowerCase();
  if (SUPPORTED_BASENAMES[base]) {
    return SUPPORTED_BASENAMES[base];
  }
  const ext = path.posix.extname(base);
  if (ext && SUPPORTED_LANGUAGE_BY_EXT[ext]) {
    return SUPPORTED_LANGUAGE_BY_EXT[ext];
  }
  return undefined;
}

function hasGeneratedHeader(content: string | undefined): boolean {
  if (!content) return false;
  const header = content.split("\n", 10).join("\n");
  return GENERATED_HEADER_PATTERNS.some((re) => re.test(header));
}

function classifySingleFile(
  entry: DiffFileEntry,
  counts: { added: number; deleted: number },
  content: string | undefined,
  maxChangedLinesPerFile: number,
): FileDisposition {
  const canonicalPath = entry.newPath || entry.oldPath;
  const normalized = canonicalPath.replace(/\\/g, "/");
  const segments = normalized.split("/").map((s) => s.toLowerCase());
  const dirSegments = segments.slice(0, -1);
  const baseLower = segments[segments.length - 1] ?? "";
  const extLower = path.posix.extname(baseLower);

  const baseRecord = {
    path: canonicalPath,
    oldPath: entry.oldPath || canonicalPath,
    newPath: entry.newPath || canonicalPath,
    changeStatus: entry.status,
    hunkCount: entry.hunks.length,
    addedLines: counts.added,
    deletedLines: counts.deleted,
  };

  if (entry.isSubmodule) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "submodule",
      reason: "Git submodule pointer change",
    };
  }

  if (entry.isBinary || (extLower && BINARY_EXTENSIONS.has(extLower))) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "binary",
      reason: entry.isBinary
        ? "Binary file detected in diff"
        : `Binary file extension (${extLower})`,
    };
  }

  if (LOCKFILE_NAMES.has(baseLower)) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "lockfile",
      reason: `Package lockfile (${path.posix.basename(normalized)})`,
    };
  }

  const matchedDepSegment = dirSegments.find((seg) => DEPENDENCY_SEGMENTS.has(seg));
  if (matchedDepSegment) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "dependency",
      reason: `Vendored or dependency path (${matchedDepSegment}/)`,
    };
  }

  const matchedGenSegment = dirSegments.find((seg) => GENERATED_SEGMENTS.has(seg));
  if (matchedGenSegment) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "generated",
      reason: `Generated output directory (${matchedGenSegment}/)`,
    };
  }

  if (GENERATED_FILENAME_PATTERNS.some((re) => re.test(baseLower))) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "generated",
      reason: `Generated file pattern (${path.posix.basename(normalized)})`,
    };
  }

  if (hasGeneratedHeader(content)) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "generated",
      reason: "File header marks content as generated",
    };
  }

  const language = detectLanguage(normalized);
  if (!language) {
    return {
      ...baseRecord,
      disposition: "unsupported",
      reason: extLower
        ? `Unsupported file extension (${extLower})`
        : "Unsupported file type without recognized extension",
    };
  }

  const changedLines = counts.added + counts.deleted;
  if (maxChangedLinesPerFile > 0 && changedLines > maxChangedLinesPerFile) {
    return {
      ...baseRecord,
      disposition: "excluded",
      exclusionReason: "large_diff",
      language,
      reason: `Diff exceeds per-file limit (${changedLines} changed lines > ${maxChangedLinesPerFile})`,
    };
  }

  return {
    ...baseRecord,
    disposition: "eligible",
    language,
  };
}

function countLinesByFile(
  anchors: readonly DiffAnchor[],
): Map<string, { added: number; deleted: number }> {
  const map = new Map<string, { added: number; deleted: number }>();
  for (const anchor of anchors) {
    const key = anchor.newPath || anchor.oldPath;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { added: 0, deleted: 0 };
      map.set(key, bucket);
    }
    if (anchor.kind === "add") {
      bucket.added += 1;
    } else if (anchor.kind === "delete") {
      bucket.deleted += 1;
    }
  }
  return map;
}

/**
 * Classifies every changed file in a parsed diff into eligible, excluded (with explicit
 * policy reason), or unsupported, and computes deterministic coverage accounting.
 */
export function classifyChangedFiles(
  options: ClassifyChangedFilesOptions,
): CoverageReport {
  const lineCounts = countLinesByFile(options.parsedDiff.anchors);
  const sortedEntries = [...options.parsedDiff.files].sort((a, b) => {
    const aPath = a.newPath || a.oldPath;
    const bPath = b.newPath || b.oldPath;
    return aPath.localeCompare(bPath);
  });

  const maxChangedLinesPerFile =
    options.maxChangedLinesPerFile ?? DEFAULT_MAX_CHANGED_LINES_PER_FILE;

  const excludedByReason: Record<ExclusionReason, number> = {
    generated: 0,
    lockfile: 0,
    dependency: 0,
    binary: 0,
    submodule: 0,
    large_diff: 0,
  };

  const files: FileDisposition[] = [];
  const eligibleFiles: string[] = [];
  const excludedFiles: string[] = [];
  const unsupportedFiles: string[] = [];

  for (const entry of sortedEntries) {
    const canonicalPath = entry.newPath || entry.oldPath;
    const counts = lineCounts.get(canonicalPath) ?? { added: 0, deleted: 0 };
    const content = options.fileContents?.get(canonicalPath);
    const disposition = classifySingleFile(
      entry,
      counts,
      content,
      maxChangedLinesPerFile,
    );
    files.push(disposition);

    if (disposition.disposition === "eligible") {
      eligibleFiles.push(disposition.path);
    } else if (disposition.disposition === "excluded") {
      excludedFiles.push(disposition.path);
      if (disposition.exclusionReason) {
        excludedByReason[disposition.exclusionReason] += 1;
      }
    } else {
      unsupportedFiles.push(disposition.path);
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    snapshotId: options.snapshotId,
    totalChangedFiles: files.length,
    counts: {
      eligible: eligibleFiles.length,
      excluded: excludedFiles.length,
      unsupported: unsupportedFiles.length,
    },
    excludedByReason,
    files,
    eligibleFiles,
    excludedFiles,
    unsupportedFiles,
  };
}

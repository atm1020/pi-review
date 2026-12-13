import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ReviewTarget, SnapshotInfo } from "../contracts/index.js";
import {
  parseGitRawDiffZ,
  parseGitUnifiedDiff,
  type ParsedDiffWithText,
} from "./diff-parser.js";

const execFileAsync = promisify(execFile);

/** Git's canonical empty tree SHA-1 used when reviewing a root commit. */
export const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface FrozenSnapshot {
  info: SnapshotInfo;
  snapshotRoot: string;
  baseDir: string;
  targetDir: string;
  diffText: string;
  parsedDiff: ParsedDiffWithText;
  allTargetFiles: string[];
}

export interface FreezeSnapshotOptions {
  repoRoot: string;
  runDir: string;
  target?: ReviewTarget;
  /** Legacy convenience alias for `{ kind: "base", baseRef }`. */
  baseRef?: string;
  /** Test hook invoked between reading tracked files in working mode to test concurrent edit detection. */
  onBeforeWorkingFileRead?: (relPath: string) => Promise<void>;
}

async function runGit(
  repoRoot: string,
  args: string[],
  options?: { encoding?: BufferEncoding },
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024,
      encoding: options?.encoding ?? "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout;
  } catch (err) {
    const detail =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr: unknown }).stderr).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`git ${args.slice(0, 3).join(" ")} failed: ${detail}`);
  }
}

async function runGitBuffer(repoRoot: string, args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
    encoding: "buffer",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

function assertSafeRelativePath(relPath: string): void {
  if (
    relPath.length === 0 ||
    path.isAbsolute(relPath) ||
    relPath.split("/").includes("..") ||
    relPath.startsWith(".git/") ||
    relPath === ".git"
  ) {
    throw new Error(`Unsafe repository relative path: ${relPath}`);
  }
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function writeReadOnlyFile(dest: string, content: Buffer): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, content);
  await chmod(dest, 0o444).catch(() => undefined);
}

interface TreeEntry {
  mode: string;
  sha: string;
  path: string;
}

function parseLsTreeZ(raw: string): TreeEntry[] {
  if (!raw) return [];
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const filePath = record.slice(tabIdx + 1);
    const mode = meta[0] ?? "";
    const type = meta[1] ?? "";
    const sha = meta[2] ?? "";
    if (type !== "blob") continue;
    if (filePath.startsWith(".review/")) continue;
    entries.push({ mode, sha, path: filePath });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function parseLsFilesStageZ(raw: string): TreeEntry[] {
  if (!raw) return [];
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const filePath = record.slice(tabIdx + 1);
    const mode = meta[0] ?? "";
    const sha = meta[1] ?? "";
    const stage = meta[2] ?? "0";
    if (stage !== "0") continue;
    if (mode === "160000") continue; // submodule gitlink
    if (filePath.startsWith(".review/")) continue;
    entries.push({ mode, sha, path: filePath });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

async function materializeTree(
  repoRoot: string,
  treeRef: string,
  destDir: string,
  collectHashes?: Record<string, string>,
): Promise<string[]> {
  if (treeRef === GIT_EMPTY_TREE) {
    return [];
  }
  const raw = await runGit(repoRoot, ["ls-tree", "-r", "-z", treeRef]);
  const entries = parseLsTreeZ(raw);
  const files: string[] = [];

  for (const entry of entries) {
    assertSafeRelativePath(entry.path);
    // Skip symlinks (mode 120000) from materializing live links outside snapshot;
    // store symlink target text safely as a regular read-only file.
    const content = await runGitBuffer(repoRoot, ["cat-file", "blob", entry.sha]);
    await writeReadOnlyFile(path.join(destDir, entry.path), content);
    files.push(entry.path);
    if (collectHashes) {
      collectHashes[entry.path] = sha256(content);
    }
  }
  return files;
}

/**
 * Freezes a consistent, read-only Git snapshot (`base/` and `target/`) without `.git` metadata
 * and generates a parsed diff with snapshot-scoped comment anchors.
 */
export async function freezeGitSnapshot(
  options: FreezeSnapshotOptions,
): Promise<FrozenSnapshot> {
  const { repoRoot, runDir } = options;
  const target: ReviewTarget =
    options.target ??
    (options.baseRef ? { kind: "base", baseRef: options.baseRef } : { kind: "working" });

  // 1. Detect unmerged index before proceeding
  const unmerged = (await runGit(repoRoot, ["ls-files", "-u", "-z"])).trim();
  if (unmerged.length > 0) {
    throw new Error(
      "Cannot construct a consistent review snapshot: the Git index has unmerged conflict entries. Resolve merge conflicts before running /review.",
    );
  }

  const snapshotRoot = path.join(runDir, "snapshot");
  const baseDir = path.join(snapshotRoot, "base");
  const targetDir = path.join(snapshotRoot, "target");
  await mkdir(baseDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });

  let baseTreeRef: string;
  let mergeBase: string | undefined;
  let targetRef: string;
  let localEditsExcluded = false;
  let rawDiffArgs: string[];
  let unifiedDiffArgs: string[];

  const commonDiffPrefix = [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--find-renames",
  ];

  if (target.kind === "working") {
    const headSha = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    baseTreeRef = headSha;
    targetRef = "WORKING_TREE";
    rawDiffArgs = [...commonDiffPrefix, "--raw", "-z", headSha, "--", ".", ":(exclude).review"];
    unifiedDiffArgs = [...commonDiffPrefix, "--unified=3", headSha, "--", ".", ":(exclude).review"];
  } else if (target.kind === "staged") {
    const headSha = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();
    baseTreeRef = headSha;
    targetRef = "INDEX";
    rawDiffArgs = [...commonDiffPrefix, "--cached", "--raw", "-z", headSha, "--", ".", ":(exclude).review"];
    unifiedDiffArgs = [...commonDiffPrefix, "--cached", "--unified=3", headSha, "--", ".", ":(exclude).review"];
  } else if (target.kind === "base") {
    let resolvedBaseRef: string;
    try {
      resolvedBaseRef = (
        await runGit(repoRoot, ["rev-parse", "--verify", `${target.baseRef}^{commit}`])
      ).trim();
    } catch {
      throw new Error(
        `Base ref "${target.baseRef}" could not be resolved to a valid commit. Fetch the branch or verify the ref name.`,
      );
    }
    const headSha = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    try {
      mergeBase = (await runGit(repoRoot, ["merge-base", resolvedBaseRef, headSha])).trim();
    } catch {
      throw new Error(
        `Could not find a common merge-base between "${target.baseRef}" and HEAD.`,
      );
    }
    baseTreeRef = mergeBase;
    targetRef = headSha;

    const trackedStatus = (
      await runGit(repoRoot, ["status", "--porcelain", "--untracked-files=no"])
    ).trim();
    localEditsExcluded = trackedStatus.length > 0;

    rawDiffArgs = [...commonDiffPrefix, "--raw", "-z", mergeBase, headSha, "--", ".", ":(exclude).review"];
    unifiedDiffArgs = [...commonDiffPrefix, "--unified=3", mergeBase, headSha, "--", ".", ":(exclude).review"];
  } else {
    // target.kind === "commit"
    let commitSha: string;
    try {
      commitSha = (
        await runGit(repoRoot, ["rev-parse", "--verify", `${target.rev}^{commit}`])
      ).trim();
    } catch {
      throw new Error(
        `Commit "${target.rev}" could not be resolved to a valid commit.`,
      );
    }
    let parentSha: string;
    try {
      parentSha = (
        await runGit(repoRoot, ["rev-parse", "--verify", `${commitSha}^1`])
      ).trim();
    } catch {
      // Root commit: diff against Git's empty tree
      parentSha = GIT_EMPTY_TREE;
    }
    baseTreeRef = parentSha;
    targetRef = commitSha;
    rawDiffArgs = [...commonDiffPrefix, "--raw", "-z", parentSha, commitSha, "--", ".", ":(exclude).review"];
    unifiedDiffArgs = [...commonDiffPrefix, "--unified=3", parentSha, commitSha, "--", ".", ":(exclude).review"];
  }

  // 2. Materialize base tree (read-only)
  await materializeTree(repoRoot, baseTreeRef, baseDir);

  // 3. Materialize target tree (read-only) and compute file hashes
  const fileHashes: Record<string, string> = {};
  let allTargetFiles: string[] = [];

  if (target.kind === "base" || target.kind === "commit") {
    allTargetFiles = await materializeTree(repoRoot, targetRef, targetDir, fileHashes);
  } else if (target.kind === "staged") {
    const rawStage = await runGit(repoRoot, ["ls-files", "--stage", "-z"]);
    const entries = parseLsFilesStageZ(rawStage);
    for (const entry of entries) {
      assertSafeRelativePath(entry.path);
      const content = await runGitBuffer(repoRoot, ["cat-file", "blob", entry.sha]);
      await writeReadOnlyFile(path.join(targetDir, entry.path), content);
      allTargetFiles.push(entry.path);
      fileHashes[entry.path] = sha256(content);
    }
  } else {
    // working mode: capture tracked working tree files with symlink containment & concurrent edit check
    const realRepoRoot = await realpath(repoRoot);
    const rawTracked = await runGit(repoRoot, ["ls-files", "-z"]);
    const trackedFiles = rawTracked
      .split("\0")
      .filter((p) => p.length > 0 && !p.startsWith(".review/"))
      .sort((a, b) => a.localeCompare(b));

    for (const relPath of trackedFiles) {
      assertSafeRelativePath(relPath);
      const src = path.join(repoRoot, relPath);
      let lst;
      try {
        lst = await lstat(src);
      } catch {
        // File deleted in working tree; omit from target
        continue;
      }

      if (lst.isSymbolicLink()) {
        const resolved = await realpath(src).catch(() => null);
        if (!resolved || !resolved.startsWith(`${realRepoRoot}${path.sep}`)) {
          throw new Error(
            `Symlink traversal blocked: "${relPath}" resolves outside repository root.`,
          );
        }
        // Materialize safely without creating an active symlink inside snapshot
        const content = await readFile(resolved);
        await writeReadOnlyFile(path.join(targetDir, relPath), content);
        allTargetFiles.push(relPath);
        fileHashes[relPath] = sha256(content);
        continue;
      }

      if (!lst.isFile()) {
        continue;
      }

      const beforeStat = await stat(src);
      if (options.onBeforeWorkingFileRead) {
        await options.onBeforeWorkingFileRead(relPath);
      }
      const content = await readFile(src);
      const afterStat = await stat(src);

      if (
        beforeStat.mtimeMs !== afterStat.mtimeMs ||
        beforeStat.size !== afterStat.size
      ) {
        throw new Error(
          `Concurrent working-tree modification detected on "${relPath}" while freezing snapshot. Retry /review once edits settle.`,
        );
      }

      await writeReadOnlyFile(path.join(targetDir, relPath), content);
      allTargetFiles.push(relPath);
      fileHashes[relPath] = sha256(content);
    }
  }

  // 4. Compute Git plumbing raw & unified diffs and parse anchors
  const rawDiffZ = await runGit(repoRoot, rawDiffArgs);
  const diffText = await runGit(repoRoot, unifiedDiffArgs);
  const rawEntries = parseGitRawDiffZ(rawDiffZ);
  const parsedDiff = parseGitUnifiedDiff(diffText, rawEntries);

  const changedFilesSet = new Set<string>();
  for (const f of parsedDiff.files) {
    if (f.newPath && !f.newPath.startsWith(".review/")) {
      changedFilesSet.add(f.newPath);
    } else if (f.oldPath && !f.oldPath.startsWith(".review/")) {
      changedFilesSet.add(f.oldPath);
    }
  }
  const changedFiles = [...changedFilesSet].sort((a, b) => a.localeCompare(b));

  // 5. Compute deterministic snapshot ID
  const snapshotHash = createHash("sha256");
  snapshotHash.update(`${target.kind}:${baseTreeRef}:${targetRef}\n`);
  for (const relPath of allTargetFiles) {
    snapshotHash.update(`${relPath}:${fileHashes[relPath] ?? ""}\n`);
  }
  const snapshotId = `${target.kind}-${snapshotHash.digest("hex").slice(0, 12)}`;

  return {
    info: {
      kind: target.kind,
      id: snapshotId,
      baseRef: baseTreeRef,
      mergeBase,
      targetRef,
      localEditsExcluded,
      changedFiles,
      fileHashes,
    },
    snapshotRoot,
    baseDir,
    targetDir,
    diffText,
    parsedDiff,
    allTargetFiles,
  };
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { SnapshotInfo } from "../contracts/index.js";

const execFileAsync = promisify(execFile);

export interface FrozenSnapshot {
  info: SnapshotInfo;
  snapshotRoot: string;
  baseDir: string;
  targetDir: string;
  diffText: string;
  allTargetFiles: string[];
}

async function runGit(
  repoRoot: string,
  args: string[],
  options?: { encoding?: BufferEncoding },
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoRoot,
    maxBuffer: 16 * 1024 * 1024,
    encoding: options?.encoding ?? "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

async function runGitBuffer(repoRoot: string, args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: repoRoot,
    maxBuffer: 16 * 1024 * 1024,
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

export interface FreezeSnapshotOptions {
  repoRoot: string;
  runDir: string;
  baseRef?: string;
}

/**
 * Materializes read-only base and target file trees without `.git` metadata.
 * Supports `--base <ref>` (merge-base..HEAD) or default working-tree review (HEAD vs tracked working files).
 */
export async function freezeGitSnapshot(
  options: FreezeSnapshotOptions,
): Promise<FrozenSnapshot> {
  const { repoRoot, runDir, baseRef } = options;
  const snapshotRoot = path.join(runDir, "snapshot");
  const baseDir = path.join(snapshotRoot, "base");
  const targetDir = path.join(snapshotRoot, "target");

  await mkdir(baseDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });

  const headSha = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"])).trim();

  let kind: SnapshotInfo["kind"] = "working";
  let resolvedBaseSha = headSha;
  let targetRef = "WORKING_TREE";
  let diffArgs: string[];
  let changedFilesArgs: string[];

  if (baseRef) {
    kind = "base";
    resolvedBaseSha = (
      await runGit(repoRoot, ["merge-base", baseRef, "HEAD"])
    ).trim();
    targetRef = headSha;
    diffArgs = ["diff", "--no-ext-diff", "--unified=3", resolvedBaseSha, headSha];
    changedFilesArgs = ["diff", "--name-only", "-z", resolvedBaseSha, headSha];
  } else {
    kind = "working";
    resolvedBaseSha = headSha;
    targetRef = "WORKING_TREE";
    diffArgs = ["diff", "--no-ext-diff", "--unified=3", headSha];
    changedFilesArgs = ["diff", "--name-only", "-z", headSha];
  }

  const diffText = await runGit(repoRoot, diffArgs);
  const rawChanged = await runGit(repoRoot, changedFilesArgs);
  const changedFiles = rawChanged
    .split("\0")
    .filter((p) => p.length > 0 && !p.startsWith(".review/"))
    .sort((a, b) => a.localeCompare(b));

  // List tracked files at base
  const rawBaseFiles = await runGit(repoRoot, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    resolvedBaseSha,
  ]);
  const baseFiles = rawBaseFiles
    .split("\0")
    .filter((p) => p.length > 0 && !p.startsWith(".review/"));

  for (const relPath of baseFiles) {
    assertSafeRelativePath(relPath);
    const content = await runGitBuffer(repoRoot, [
      "show",
      `${resolvedBaseSha}:${relPath}`,
    ]);
    const dest = path.join(baseDir, relPath);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }

  // Materialize target files
  const allTargetFiles: string[] = [];
  const hash = createHash("sha256");
  hash.update(`${kind}:${resolvedBaseSha}:${targetRef}\n`);

  if (kind === "base") {
    const rawTargetFiles = await runGit(repoRoot, [
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      headSha,
    ]);
    const targetFiles = rawTargetFiles
      .split("\0")
      .filter((p) => p.length > 0 && !p.startsWith(".review/"))
      .sort((a, b) => a.localeCompare(b));

    for (const relPath of targetFiles) {
      assertSafeRelativePath(relPath);
      const content = await runGitBuffer(repoRoot, ["show", `${headSha}:${relPath}`]);
      const dest = path.join(targetDir, relPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, content);
      allTargetFiles.push(relPath);
      hash.update(relPath).update("\0").update(content).update("\0");
    }
  } else {
    const rawTracked = await runGit(repoRoot, ["ls-files", "-z"]);
    const trackedFiles = rawTracked
      .split("\0")
      .filter((p) => p.length > 0 && !p.startsWith(".review/"))
      .sort((a, b) => a.localeCompare(b));

    for (const relPath of trackedFiles) {
      assertSafeRelativePath(relPath);
      const src = path.join(repoRoot, relPath);
      try {
        const st = await stat(src);
        if (!st.isFile()) continue;
        const content = await readFile(src);
        const dest = path.join(targetDir, relPath);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, content);
        allTargetFiles.push(relPath);
        hash.update(relPath).update("\0").update(content).update("\0");
      } catch {
        // File deleted in working tree; omit from target tree
      }
    }
  }

  const snapshotId = `${kind}-${hash.digest("hex").slice(0, 12)}`;

  return {
    info: {
      kind,
      id: snapshotId,
      baseRef: resolvedBaseSha,
      targetRef,
      changedFiles,
    },
    snapshotRoot,
    baseDir,
    targetDir,
    diffText,
    allTargetFiles,
  };
}

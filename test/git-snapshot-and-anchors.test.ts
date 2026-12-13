import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  freezeGitSnapshot,
  GIT_EMPTY_TREE,
} from "../src/context/git-snapshot.js";
import {
  buildReviewReport,
  emptyTokenUsage,
} from "../src/engine/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(): Promise<string> {
  const dir = await makeTempDir("pi-review-m2-");
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "Test User"]);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Milestone 2: Git snapshot target modes & consistency checks", () => {
  it("supports --staged mode (HEAD vs index, excluding unstaged edits) without mutating worktree/index", async () => {
    const repo = await initRepo();
    await writeFile(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "initial"]);

    // Stage v = 2, then make an unstaged edit v = 3
    await writeFile(path.join(repo, "app.ts"), "export const v = 2;\n", "utf8");
    await git(repo, ["add", "app.ts"]);
    await writeFile(path.join(repo, "app.ts"), "export const v = 3;\n", "utf8");

    const runDir = await makeTempDir("pi-review-run-");
    const snap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir,
      target: { kind: "staged" },
    });

    expect(snap.info.kind).toBe("staged");
    expect(snap.info.changedFiles).toEqual(["app.ts"]);
    expect(await readFile(path.join(snap.baseDir, "app.ts"), "utf8")).toBe(
      "export const v = 1;\n",
    );
    expect(await readFile(path.join(snap.targetDir, "app.ts"), "utf8")).toBe(
      "export const v = 2;\n",
    );
    // Real working tree still has unstaged v = 3
    expect(await readFile(path.join(repo, "app.ts"), "utf8")).toBe(
      "export const v = 3;\n",
    );
  });

  it("supports --base mode (merge-base..HEAD) and reports localEditsExcluded", async () => {
    const repo = await initRepo();
    await writeFile(path.join(repo, "a.ts"), "export const a = 1;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base commit"]);
    const baseSha = await git(repo, ["rev-parse", "HEAD"]);

    await git(repo, ["checkout", "-b", "feature"]);
    await writeFile(path.join(repo, "a.ts"), "export const a = 2;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "feature commit"]);

    // Make an uncommitted local edit that should be excluded in --base mode
    await writeFile(path.join(repo, "a.ts"), "export const a = 999;\n", "utf8");

    const runDir = await makeTempDir("pi-review-run-");
    const snap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir,
      target: { kind: "base", baseRef: "main" },
    });

    expect(snap.info.kind).toBe("base");
    expect(snap.info.mergeBase).toBe(baseSha);
    expect(snap.info.localEditsExcluded).toBe(true);
    expect(await readFile(path.join(snap.targetDir, "a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
  });

  it("supports --commit mode for both root commits (empty tree) and regular commits", async () => {
    const repo = await initRepo();
    await writeFile(path.join(repo, "root.ts"), "export const root = true;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "root commit"]);
    const rootSha = await git(repo, ["rev-parse", "HEAD"]);

    await writeFile(path.join(repo, "root.ts"), "export const root = false;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "second commit"]);
    const secondSha = await git(repo, ["rev-parse", "HEAD"]);

    const runDir1 = await makeTempDir("pi-review-run-");
    const rootSnap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir: runDir1,
      target: { kind: "commit", rev: rootSha },
    });
    expect(rootSnap.info.baseRef).toBe(GIT_EMPTY_TREE);
    expect(rootSnap.info.targetRef).toBe(rootSha);
    expect(rootSnap.info.changedFiles).toEqual(["root.ts"]);
    expect(rootSnap.parsedDiff.files[0]?.status).toBe("added");

    const runDir2 = await makeTempDir("pi-review-run-");
    const secondSnap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir: runDir2,
      target: { kind: "commit", rev: secondSha },
    });
    expect(secondSnap.info.baseRef).toBe(rootSha);
    expect(secondSnap.info.targetRef).toBe(secondSha);
    expect(secondSnap.parsedDiff.anchors.some((a) => a.side === "LEFT" && a.oldLine === 1)).toBe(true);
    expect(secondSnap.parsedDiff.anchors.some((a) => a.side === "RIGHT" && a.newLine === 1)).toBe(true);
  });

  it("keeps frozen snapshot immutable when the original working tree is edited afterwards", async () => {
    const repo = await initRepo();
    await writeFile(path.join(repo, "x.ts"), "const x = 1;\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "init"]);

    await writeFile(path.join(repo, "x.ts"), "const x = 2;\n", "utf8");
    const runDir = await makeTempDir("pi-review-run-");
    const snap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir,
      target: { kind: "working" },
    });

    // Mutate the original repo working tree after freeze
    await writeFile(path.join(repo, "x.ts"), "const x = 999999;\n", "utf8");

    // Frozen target snapshot MUST still have x = 2
    expect(await readFile(path.join(snap.targetDir, "x.ts"), "utf8")).toBe(
      "const x = 2;\n",
    );
  });

  it("detects unmerged indexes, missing base refs, concurrent working edits, and symlink escapes", async () => {
    // 1. Missing base ref
    const repo = await initRepo();
    await writeFile(path.join(repo, "f.ts"), "line1\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "init"]);

    await expect(
      freezeGitSnapshot({
        repoRoot: repo,
        runDir: await makeTempDir("pi-review-run-"),
        target: { kind: "base", baseRef: "nonexistent-branch" },
      }),
    ).rejects.toThrow(/could not be resolved/i);

    // 2. Concurrent working-tree modification detection
    await writeFile(path.join(repo, "f.ts"), "line1-edited\n", "utf8");
    await expect(
      freezeGitSnapshot({
        repoRoot: repo,
        runDir: await makeTempDir("pi-review-run-"),
        target: { kind: "working" },
        onBeforeWorkingFileRead: async (relPath) => {
          const p = path.join(repo, relPath);
          await writeFile(p, "concurrently-modified-content-longer\n", "utf8");
          const future = new Date(Date.now() + 5000);
          await utimes(p, future, future);
        },
      }),
    ).rejects.toThrow(/Concurrent working-tree modification detected/i);

    // 3. Symlink traversal outside repository root
    const outsideFile = path.join(await makeTempDir("pi-review-outside-"), "secret.txt");
    await writeFile(outsideFile, "TOP_SECRET", "utf8");
    await symlink(outsideFile, path.join(repo, "escape-link"));
    await git(repo, ["add", "escape-link"]);
    await expect(
      freezeGitSnapshot({
        repoRoot: repo,
        runDir: await makeTempDir("pi-review-run-"),
        target: { kind: "working" },
      }),
    ).rejects.toThrow(/Symlink traversal blocked/i);

    // 4. Unmerged index conflict detection
    const conflictRepo = await initRepo();
    await writeFile(path.join(conflictRepo, "c.txt"), "base\n", "utf8");
    await git(conflictRepo, ["add", "."]);
    await git(conflictRepo, ["commit", "-m", "base"]);
    await git(conflictRepo, ["checkout", "-b", "branch-a"]);
    await writeFile(path.join(conflictRepo, "c.txt"), "from-a\n", "utf8");
    await git(conflictRepo, ["add", "."]);
    await git(conflictRepo, ["commit", "-m", "a"]);
    await git(conflictRepo, ["checkout", "main"]);
    await writeFile(path.join(conflictRepo, "c.txt"), "from-main\n", "utf8");
    await git(conflictRepo, ["add", "."]);
    await git(conflictRepo, ["commit", "-m", "main"]);
    await git(conflictRepo, ["merge", "branch-a"]).catch(() => undefined);

    await expect(
      freezeGitSnapshot({
        repoRoot: conflictRepo,
        runDir: await makeTempDir("pi-review-run-"),
        target: { kind: "working" },
      }),
    ).rejects.toThrow(/unmerged conflict/i);
  });
});

describe("Milestone 2: Golden diff parser & snapshot-scoped comment anchors", () => {
  it("generates exact anchors for renames, deletions, CRLF, missing final newline, binary files, and unusual filenames", async () => {
    const repo = await initRepo();
    await mkdir(path.join(repo, "dir with spaces"), { recursive: true });

    // Initial files
    await writeFile(
      path.join(repo, "old-name.ts"),
      "line1\nline2\nline3\nline4\nline5\nline6\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "to-delete.ts"),
      "bye1\nbye2\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "crlf.ts"),
      "first\r\nsecond\r\n",
      "utf8",
    );
    await writeFile(
      path.join(repo, "no-eof.ts"),
      "alpha\nbeta",
      "utf8",
    );
    await writeFile(
      path.join(repo, "image.bin"),
      Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
    );
    await writeFile(
      path.join(repo, "dir with spaces", "café file.ts"),
      "export const cup = 1;\n",
      "utf8",
    );

    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "initial fixtures"]);

    // Apply edits:
    // 1. Rename + modify old-name.ts -> new-name.ts
    await git(repo, ["mv", "old-name.ts", "new-name.ts"]);
    await writeFile(
      path.join(repo, "new-name.ts"),
      "line1\nline2-changed\nline3\nline4\nline5\nline6\n",
      "utf8",
    );
    // 2. Delete to-delete.ts
    await git(repo, ["rm", "to-delete.ts"]);
    // 3. CRLF edit
    await writeFile(
      path.join(repo, "crlf.ts"),
      "first\r\nsecond-crlf\r\n",
      "utf8",
    );
    // 4. Missing final newline edit (still no final newline)
    await writeFile(
      path.join(repo, "no-eof.ts"),
      "alpha\ngamma",
      "utf8",
    );
    // 5. Binary edit
    await writeFile(
      path.join(repo, "image.bin"),
      Buffer.from([0x00, 0x09, 0x08, 0xff, 0xfe, 0x42]),
    );
    // 6. Unusual filename edit
    await writeFile(
      path.join(repo, "dir with spaces", "café file.ts"),
      "export const cup = 2;\n",
      "utf8",
    );

    const runDir = await makeTempDir("pi-review-run-");
    const snap = await freezeGitSnapshot({
      repoRoot: repo,
      runDir,
      target: { kind: "working" },
    });

    const byNew = new Map(snap.parsedDiff.files.map((f) => [f.newPath, f]));

    // Rename
    const renamed = byNew.get("new-name.ts");
    expect(renamed?.status).toBe("renamed");
    expect(renamed?.oldPath).toBe("old-name.ts");
    const renameAnchors = snap.parsedDiff.anchors.filter(
      (a) => a.newPath === "new-name.ts",
    );
    expect(
      renameAnchors.some(
        (a) => a.kind === "delete" && a.side === "LEFT" && a.oldLine === 2 && a.newLine === null,
      ),
    ).toBe(true);
    expect(
      renameAnchors.some(
        (a) => a.kind === "add" && a.side === "RIGHT" && a.newLine === 2 && a.oldLine === null,
      ),
    ).toBe(true);

    // Deleted file has LEFT anchors for removed lines
    const deleted = byNew.get("to-delete.ts");
    expect(deleted?.status).toBe("deleted");
    const deletedAnchors = snap.parsedDiff.anchors.filter(
      (a) => a.oldPath === "to-delete.ts",
    );
    expect(deletedAnchors.map((a) => ({ side: a.side, oldLine: a.oldLine }))).toEqual([
      { side: "LEFT", oldLine: 1 },
      { side: "LEFT", oldLine: 2 },
    ]);

    // CRLF detected
    expect(byNew.get("crlf.ts")?.hasCrlf).toBe(true);

    // Missing final newline detected on both sides without corrupting line numbers
    const noEof = byNew.get("no-eof.ts");
    expect(noEof?.missingFinalNewlineOld).toBe(true);
    expect(noEof?.missingFinalNewlineNew).toBe(true);
    const noEofAdd = snap.parsedDiff.anchors.find(
      (a) => a.newPath === "no-eof.ts" && a.kind === "add",
    );
    expect(noEofAdd?.newLine).toBe(2);

    // Binary file flagged with zero inline anchors
    const bin = byNew.get("image.bin");
    expect(bin?.isBinary).toBe(true);
    expect(
      snap.parsedDiff.anchors.filter((a) => a.newPath === "image.bin"),
    ).toHaveLength(0);

    // Unusual filename parsed cleanly
    const unusual = byNew.get("dir with spaces/café file.ts");
    expect(unusual?.status).toBe("modified");
    expect(
      snap.parsedDiff.anchors.some(
        (a) => a.newPath === "dir with spaces/café file.ts" && a.kind === "add" && a.newLine === 1,
      ),
    ).toBe(true);

    // TypeScript resolves inline comment position from anchorId, and falls back to summary when anchor is missing
    const report = buildReviewReport({
      runId: "anchor-test",
      snapshot: snap.info,
      status: "complete",
      candidates: [
        {
          id: "C001",
          fingerprint: "valid-anchor-bug",
          title: "Valid anchor bug",
          severity: "high",
          anchorId: noEofAdd!.id,
          // Deliberately wrong line from model — TypeScript MUST override from anchorMap!
          location: {
            oldPath: "wrong.ts",
            newPath: "wrong.ts",
            side: "LEFT",
            startLine: 999,
            endLine: 999,
          },
          body: "Inline finding",
          evidence: [{ revision: "target", path: "no-eof.ts", line: 2 }],
          originatingTaskIds: ["inv-01"],
        },
        {
          id: "C002",
          fingerprint: "missing-anchor-summary",
          title: "Binary summary issue",
          severity: "medium",
          anchorId: "A9999",
          location: {
            oldPath: "image.bin",
            newPath: "image.bin",
            side: "RIGHT",
            startLine: 1,
            endLine: 1,
          },
          body: "Summary finding for unavailable inline anchor",
          evidence: [{ revision: "target", path: "image.bin", line: 1 }],
          originatingTaskIds: ["inv-01"],
        },
      ],
      decisions: [
        {
          candidateId: "C001",
          decision: "accepted",
          reasons: ["Confirmed"],
          verdicts: [],
        },
        {
          candidateId: "C002",
          decision: "accepted",
          reasons: ["Confirmed"],
          verdicts: [],
        },
      ],
      anchorById: snap.parsedDiff.anchorById,
      usage: emptyTokenUsage(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      errors: [],
    });

    expect(report.comments).toHaveLength(2);
    expect(report.comments[0]).toMatchObject({
      kind: "inline",
      anchorId: noEofAdd!.id,
      location: {
        oldPath: "no-eof.ts",
        newPath: "no-eof.ts",
        side: "RIGHT",
        startLine: 2,
        endLine: 2,
      },
    });
    expect(report.comments[1]).toMatchObject({
      kind: "summary",
      anchorId: null,
      location: null,
    });
  });
});

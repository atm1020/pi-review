import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  SCHEMA_VERSION,
  WorkerSubmissionSchema,
  type AcceptedTaskResult,
  type EvidenceRef,
  type WorkerSubmission,
  type WorkerTaskInput,
} from "../../contracts/index.js";
import type { FrozenSnapshot } from "../../context/git-snapshot.js";
import { writeJsonAtomic } from "../../reporters/json-reporter.js";

export type AcceptanceRejectionKind =
  | "duplicate"
  | "stale"
  | "late"
  | "invalid_schema"
  | "identity_mismatch"
  | "invalid_anchor"
  | "invalid_evidence";

export type AcceptanceOutcome =
  | {
      accepted: true;
      acceptedPath: string;
      record: AcceptedTaskResult;
      submission: WorkerSubmission;
    }
  | {
      accepted: false;
      rejectionKind: AcceptanceRejectionKind;
      reason: string;
    };

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function countFileLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.length;
}

export interface TrustedResultAcceptorOptions {
  runId: string;
  runDir: string;
  snapshot: FrozenSnapshot;
}

/**
 * Trusted parent-side verifier and atomic acceptor for worker submissions.
 *
 * Enforces:
 * - No duplicate acceptance for a taskId
 * - No stale (wrong attempt) or late (after close/timeout/abort) acceptance
 * - Strict Zod schema + task identity / role / candidateId verification
 * - Anchor membership verification against snapshot.parsedDiff.anchorById
 * - Cited evidence file path containment & line-bound verification against frozen snapshot files
 * - Atomic persistence into accepted/<task-id>.json ONLY after all checks pass
 */
export class TrustedResultAcceptor {
  private readonly activeAttemptByTask = new Map<string, number>();
  private readonly acceptedTasks = new Map<string, string>();
  private readonly closedTasks = new Set<string>();
  private readonly lineCountCache = new Map<string, number | null>();
  private readonly realRootCache = new Map<"base" | "target", string>();

  constructor(private readonly options: TrustedResultAcceptorOptions) {}

  registerAttempt(taskId: string, attempt: number): void {
    if (this.acceptedTasks.has(taskId) || this.closedTasks.has(taskId)) {
      return;
    }
    const prev = this.activeAttemptByTask.get(taskId) ?? 0;
    if (attempt > prev) {
      this.activeAttemptByTask.set(taskId, attempt);
    }
  }

  closeTask(taskId: string): void {
    this.closedTasks.add(taskId);
  }

  isAccepted(taskId: string): boolean {
    return this.acceptedTasks.has(taskId);
  }

  getAcceptedPath(taskId: string): string | undefined {
    return this.acceptedTasks.get(taskId);
  }

  markAlreadyAccepted(taskId: string, acceptedPath: string): void {
    this.acceptedTasks.set(taskId, acceptedPath);
    this.closedTasks.add(taskId);
  }

  private async getRevisionRealRoot(revision: "base" | "target"): Promise<string> {
    const cached = this.realRootCache.get(revision);
    if (cached) return cached;
    const rawRoot =
      revision === "base"
        ? this.options.snapshot.baseDir
        : this.options.snapshot.targetDir;
    const resolved = await realpath(rawRoot);
    this.realRootCache.set(revision, resolved);
    return resolved;
  }

  private async getSnapshotLineCount(
    revision: "base" | "target",
    relPath: string,
  ): Promise<{ ok: true; lineCount: number } | { ok: false; reason: string }> {
    const normalized = normalizeRelPath(relPath);
    if (
      normalized.length === 0 ||
      path.isAbsolute(normalized) ||
      normalized.split("/").includes("..")
    ) {
      return {
        ok: false,
        reason: `Unsafe evidence path "${relPath}" (traversal or absolute path rejected).`,
      };
    }

    const cacheKey = `${revision}:${normalized}`;
    if (this.lineCountCache.has(cacheKey)) {
      const cached = this.lineCountCache.get(cacheKey);
      if (cached === null || cached === undefined) {
        return {
          ok: false,
          reason: `Cited file "${normalized}" does not exist in frozen ${revision} snapshot.`,
        };
      }
      return { ok: true, lineCount: cached };
    }

    const realRoot = await this.getRevisionRealRoot(revision);
    const candidate = path.resolve(realRoot, normalized);
    if (!candidate.startsWith(`${realRoot}${path.sep}`)) {
      this.lineCountCache.set(cacheKey, null);
      return {
        ok: false,
        reason: `Cited file "${relPath}" escapes frozen ${revision} snapshot root.`,
      };
    }

    try {
      const realCandidate = await realpath(candidate);
      if (!realCandidate.startsWith(`${realRoot}${path.sep}`)) {
        this.lineCountCache.set(cacheKey, null);
        return {
          ok: false,
          reason: `Cited file "${relPath}" symlink escapes frozen ${revision} snapshot root.`,
        };
      }
      const content = await readFile(realCandidate, "utf8");
      const count = countFileLines(content);
      this.lineCountCache.set(cacheKey, count);
      return { ok: true, lineCount: count };
    } catch {
      this.lineCountCache.set(cacheKey, null);
      return {
        ok: false,
        reason: `Cited file "${normalized}" not found in frozen ${revision} snapshot.`,
      };
    }
  }

  private async verifyEvidenceList(
    refs: readonly EvidenceRef[],
    contextLabel: string,
  ): Promise<string | null> {
    for (const ref of refs) {
      const fileCheck = await this.getSnapshotLineCount(ref.revision, ref.path);
      if (!fileCheck.ok) {
        return `${contextLabel}: ${fileCheck.reason}`;
      }
      if (ref.line < 1 || ref.line > fileCheck.lineCount) {
        return `${contextLabel}: cited line ${ref.line} in ${ref.revision}:${ref.path} is out of bounds (file has ${fileCheck.lineCount} lines).`;
      }
      if (ref.endLine !== undefined) {
        if (ref.endLine < ref.line || ref.endLine > fileCheck.lineCount) {
          return `${contextLabel}: cited endLine ${ref.endLine} in ${ref.revision}:${ref.path} is out of bounds (startLine=${ref.line}, file has ${fileCheck.lineCount} lines).`;
        }
      }
    }
    return null;
  }

  async verifyAndAccept(
    task: WorkerTaskInput,
    rawSubmission: unknown,
    opts?: { aborted?: boolean; timedOut?: boolean },
  ): Promise<AcceptanceOutcome> {
    // 1. Duplicate check
    if (this.acceptedTasks.has(task.taskId)) {
      return {
        accepted: false,
        rejectionKind: "duplicate",
        reason: `Duplicate submission ignored for already-accepted task ${task.taskId} (attempt ${task.attempt}).`,
      };
    }

    // 2. Late check (after timeout, abort, or task completion)
    if (opts?.aborted || opts?.timedOut || this.closedTasks.has(task.taskId)) {
      return {
        accepted: false,
        rejectionKind: "late",
        reason: `Late submission ignored for closed/aborted task ${task.taskId} (attempt ${task.attempt}).`,
      };
    }

    // 3. Stale attempt check
    const activeAttempt = this.activeAttemptByTask.get(task.taskId);
    if (activeAttempt !== undefined && activeAttempt !== task.attempt) {
      return {
        accepted: false,
        rejectionKind: "stale",
        reason: `Stale submission ignored for task ${task.taskId}: expected attempt ${activeAttempt}, got attempt ${task.attempt}.`,
      };
    }

    // 4. Zod schema verification
    const parsed = WorkerSubmissionSchema.safeParse(rawSubmission);
    if (!parsed.success) {
      return {
        accepted: false,
        rejectionKind: "invalid_schema",
        reason: `Invalid submission schema for ${task.taskId}: ${parsed.error.message}`,
      };
    }
    const submission = parsed.data;

    // 5. Task identity & role verification
    if (submission.taskId !== task.taskId) {
      return {
        accepted: false,
        rejectionKind: "identity_mismatch",
        reason: `Submission taskId mismatch: expected ${task.taskId}, got ${submission.taskId}.`,
      };
    }

    if (task.role === "investigator") {
      if (submission.kind !== "investigation") {
        return {
          accepted: false,
          rejectionKind: "identity_mismatch",
          reason: `Submission kind mismatch for investigator ${task.taskId}: got "${submission.kind}".`,
        };
      }

      // 6a. Anchor membership & cited evidence verification for every finding
      for (let i = 0; i < submission.findings.length; i += 1) {
        const finding = submission.findings[i]!;
        const anchor = this.options.snapshot.parsedDiff.anchorById.get(
          finding.anchorId,
        );
        if (!anchor) {
          return {
            accepted: false,
            rejectionKind: "invalid_anchor",
            reason: `Finding #${i + 1} (${finding.fingerprint}) references unknown anchorId "${finding.anchorId}" not in snapshot anchor map.`,
          };
        }

        if (finding.location.startLine > finding.location.endLine) {
          return {
            accepted: false,
            rejectionKind: "invalid_anchor",
            reason: `Finding #${i + 1} (${finding.fingerprint}) has inverted location line range (${finding.location.startLine}..${finding.location.endLine}).`,
          };
        }

        const expectedPath =
          finding.location.side === "LEFT"
            ? normalizeRelPath(anchor.oldPath)
            : normalizeRelPath(anchor.newPath);
        const claimedPath =
          finding.location.side === "LEFT"
            ? normalizeRelPath(finding.location.oldPath)
            : normalizeRelPath(finding.location.newPath);
        if (claimedPath !== expectedPath) {
          return {
            accepted: false,
            rejectionKind: "invalid_anchor",
            reason: `Finding #${i + 1} (${finding.fingerprint}) path "${claimedPath}" does not match anchor ${anchor.id} path "${expectedPath}".`,
          };
        }

        const evidenceErr = await this.verifyEvidenceList(
          finding.evidence,
          `Finding #${i + 1} (${finding.fingerprint})`,
        );
        if (evidenceErr) {
          return {
            accepted: false,
            rejectionKind: "invalid_evidence",
            reason: evidenceErr,
          };
        }
      }
    } else {
      if (submission.kind !== "validation") {
        return {
          accepted: false,
          rejectionKind: "identity_mismatch",
          reason: `Submission kind mismatch for validator ${task.taskId}: got "${submission.kind}".`,
        };
      }
      if (submission.role !== task.role) {
        return {
          accepted: false,
          rejectionKind: "identity_mismatch",
          reason: `Submission role mismatch for ${task.taskId}: expected ${task.role}, got ${submission.role}.`,
        };
      }
      if (task.candidate && submission.candidateId !== task.candidate.id) {
        return {
          accepted: false,
          rejectionKind: "identity_mismatch",
          reason: `Submission candidateId mismatch for ${task.taskId}: expected ${task.candidate.id}, got ${submission.candidateId}.`,
        };
      }

      // 6b. Cited evidence & counterevidence verification
      const evErr = await this.verifyEvidenceList(
        submission.evidence,
        `Validation evidence (${task.taskId})`,
      );
      if (evErr) {
        return {
          accepted: false,
          rejectionKind: "invalid_evidence",
          reason: evErr,
        };
      }
      const counterErr = await this.verifyEvidenceList(
        submission.counterevidence,
        `Validation counterevidence (${task.taskId})`,
      );
      if (counterErr) {
        return {
          accepted: false,
          rejectionKind: "invalid_evidence",
          reason: counterErr,
        };
      }
    }

    // Re-check race conditions after async file I/O before atomic acceptance
    if (this.acceptedTasks.has(task.taskId)) {
      return {
        accepted: false,
        rejectionKind: "duplicate",
        reason: `Duplicate submission ignored for already-accepted task ${task.taskId} (attempt ${task.attempt}).`,
      };
    }
    if (opts?.aborted || opts?.timedOut || this.closedTasks.has(task.taskId)) {
      return {
        accepted: false,
        rejectionKind: "late",
        reason: `Late submission ignored for closed/aborted task ${task.taskId} (attempt ${task.attempt}).`,
      };
    }
    const currentAttempt = this.activeAttemptByTask.get(task.taskId);
    if (currentAttempt !== undefined && currentAttempt !== task.attempt) {
      return {
        accepted: false,
        rejectionKind: "stale",
        reason: `Stale submission ignored for task ${task.taskId}: expected attempt ${currentAttempt}, got attempt ${task.attempt}.`,
      };
    }

    // 7. Atomic acceptance into accepted/<task-id>.json
    const acceptedPath = path.join(
      this.options.runDir,
      "accepted",
      `${task.taskId}.json`,
    );
    const record: AcceptedTaskResult = {
      schemaVersion: SCHEMA_VERSION,
      runId: this.options.runId,
      taskId: task.taskId,
      attempt: task.attempt,
      role: task.role,
      acceptedAt: new Date().toISOString(),
      submission,
    };

    // Reserve immediately before await to prevent concurrent duplicate acceptances
    this.acceptedTasks.set(task.taskId, acceptedPath);
    try {
      await writeJsonAtomic(acceptedPath, record);
    } catch (err) {
      this.acceptedTasks.delete(task.taskId);
      throw err;
    }

    return {
      accepted: true,
      acceptedPath,
      record,
      submission,
    };
  }
}

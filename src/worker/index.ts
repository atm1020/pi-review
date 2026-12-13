import { readFileSync } from "node:fs";
import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  InvestigatorSubmissionSchema,
  SCHEMA_VERSION,
  ValidatorSubmissionSchema,
  WorkerTaskInputSchema,
  type StartupVerification,
  type WorkerTaskInput,
} from "../contracts/index.js";

const MAX_READ_LINES = 200;
const MAX_SEARCH_MATCHES = 50;

function loadAssignedTask(): WorkerTaskInput {
  const taskFile = process.env.PI_REVIEW_TASK_FILE;
  if (!taskFile) {
    throw new Error("PI_REVIEW_TASK_FILE is required for pi-review worker extension");
  }
  const raw = readFileSync(taskFile, "utf8");
  return WorkerTaskInputSchema.parse(JSON.parse(raw));
}

async function resolveApprovedFile(
  task: WorkerTaskInput,
  revision: "base" | "target",
  relPath: string,
): Promise<string> {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!task.allowedFiles.includes(normalized)) {
    throw new Error(`Access denied: file "${relPath}" is not in the approved snapshot corpus.`);
  }
  const revRoot = path.resolve(task.snapshotRoot, revision);
  const candidate = path.resolve(revRoot, normalized);
  if (!candidate.startsWith(`${revRoot}${path.sep}`)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  const realRoot = await realpath(revRoot);
  const realCandidate = await realpath(candidate);
  if (!realCandidate.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Symlink escape rejected: ${relPath}`);
  }
  return realCandidate;
}

async function writeAtomicJson(targetPath: string, data: unknown): Promise<void> {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, targetPath);
}

export default function reviewWorkerExtension(pi: ExtensionAPI): void {
  const task = loadAssignedTask();
  let submitted = false;

  // Verify effective active tools at session startup and persist the check.
  pi.on("session_start", async () => {
    const activeTools = [...pi.getActiveTools()].sort((a, b) => a.localeCompare(b));
    const expectedTools = [...task.expectedTools].sort((a, b) => a.localeCompare(b));
    const expectedSet = new Set(expectedTools);
    const activeSet = new Set(activeTools);

    const unexpectedTools = activeTools.filter((t) => !expectedSet.has(t));
    const missingTools = expectedTools.filter((t) => !activeSet.has(t));
    const verified = unexpectedTools.length === 0 && missingTools.length === 0;

    const report: StartupVerification = {
      taskId: task.taskId,
      role: task.role,
      activeTools,
      expectedTools,
      verified,
      unexpectedTools,
      missingTools,
      timestamp: new Date().toISOString(),
    };

    await writeAtomicJson(task.startupCheckPath, report);

    if (!verified) {
      throw new Error(
        `Worker tool verification failed for ${task.taskId}: unexpected=[${unexpectedTools.join(", ")}] missing=[${missingTools.join(", ")}]`,
      );
    }
  });

  // 1. review_context
  pi.registerTool({
    name: "review_context",
    label: "Review Context",
    description: "Return the assigned task instructions, scopes, diff, and context packet.",
    parameters: Type.Object({}),
    async execute() {
      const payload = {
        runId: task.runId,
        taskId: task.taskId,
        attempt: task.attempt,
        role: task.role,
        instructions: task.instructions,
        allowedFiles: task.allowedFiles,
        contextPacket: task.contextPacket,
        candidate: task.candidate,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: { taskId: task.taskId, role: task.role },
      };
    },
  });

  // 2. review_read
  pi.registerTool({
    name: "review_read",
    label: "Review Read",
    description:
      "Read a bounded line range from an approved file in the frozen base or target snapshot.",
    parameters: Type.Object({
      revision: Type.Union([Type.Literal("base"), Type.Literal("target")], {
        description: "Snapshot revision to read ('base' or 'target')",
      }),
      path: Type.String({ description: "Repository-relative file path" }),
      startLine: Type.Optional(
        Type.Integer({ minimum: 1, description: "1-based start line (default 1)" }),
      ),
      endLine: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: `1-based inclusive end line (max ${MAX_READ_LINES} lines per call)`,
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const resolved = await resolveApprovedFile(task, params.revision, params.path);
      const raw = await readFile(resolved, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, params.startLine ?? 1);
      const requestedEnd = params.endLine ?? start + MAX_READ_LINES - 1;
      const end = Math.min(lines.length, start + MAX_READ_LINES - 1, requestedEnd);

      const numbered: string[] = [];
      for (let i = start; i <= end; i += 1) {
        numbered.push(`${i}: ${lines[i - 1] ?? ""}`);
      }

      return {
        content: [
          {
            type: "text",
            text: numbered.join("\n"),
          },
        ],
        details: {
          revision: params.revision,
          path: params.path,
          startLine: start,
          endLine: end,
          totalLines: lines.length,
        },
      };
    },
  });

  // 3. review_search
  pi.registerTool({
    name: "review_search",
    label: "Review Search",
    description:
      "Search for a substring across approved files in the frozen base or target snapshot.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "Exact case-sensitive search text" }),
      revision: Type.Optional(
        Type.Union([Type.Literal("base"), Type.Literal("target")], {
          description: "Snapshot revision (default 'target')",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const revision = params.revision ?? "target";
      const matches: Array<{ path: string; line: number; text: string }> = [];

      for (const relPath of task.allowedFiles) {
        if (matches.length >= MAX_SEARCH_MATCHES) break;
        try {
          const resolved = await resolveApprovedFile(task, revision, relPath);
          const content = await readFile(resolved, "utf8");
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i] ?? "";
            if (lineText.includes(params.query)) {
              matches.push({
                path: relPath,
                line: i + 1,
                text: lineText.slice(0, 240),
              });
              if (matches.length >= MAX_SEARCH_MATCHES) break;
            }
          }
        } catch {
          // File may not exist in base revision (e.g. newly added file)
        }
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ revision, matches }, null, 2) }],
        details: { count: matches.length, truncated: matches.length >= MAX_SEARCH_MATCHES },
      };
    },
  });

  // 4. review_submit
  pi.registerTool({
    name: "review_submit",
    label: "Review Submit",
    description:
      "Submit the single final structured result for this worker task and attempt.",
    parameters: Type.Object({
      payload: Type.Record(Type.String(), Type.Unknown(), {
        description:
          "Structured investigation or validation submission matching the role schema.",
      }),
    }),
    async execute(_toolCallId, params) {
      const makeDetails = (
        accepted: boolean,
        duplicate = false,
        taskId: string = task.taskId,
      ) => ({ accepted, duplicate, taskId });

      if (submitted) {
        return {
          content: [
            {
              type: "text",
              text: "Submission rejected: a terminal result was already submitted for this attempt.",
            },
          ],
          details: makeDetails(false, true),
        };
      }

      const candidatePayload = {
        schemaVersion: SCHEMA_VERSION,
        taskId: task.taskId,
        ...params.payload,
      };

      const parsed =
        task.role === "investigator"
          ? InvestigatorSubmissionSchema.safeParse({
              kind: "investigation",
              ...candidatePayload,
            })
          : ValidatorSubmissionSchema.safeParse({
              kind: "validation",
              role: task.role,
              candidateId: task.candidate?.id,
              ...candidatePayload,
            });

      if (!parsed.success) {
        return {
          content: [
            {
              type: "text",
              text: `Submission validation failed:\n${parsed.error.message}`,
            },
          ],
          details: makeDetails(false),
        };
      }

      if (parsed.data.taskId !== task.taskId) {
        return {
          content: [
            {
              type: "text",
              text: `Submission taskId mismatch: expected ${task.taskId}, got ${parsed.data.taskId}`,
            },
          ],
          details: makeDetails(false),
        };
      }

      await writeAtomicJson(task.submissionPath, parsed.data);
      submitted = true;

      return {
        content: [
          {
            type: "text",
            text: `Submission accepted for task ${task.taskId}.`,
          },
        ],
        details: makeDetails(true, false, task.taskId),
      };
    },
  });
}

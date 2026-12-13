import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  StartupVerificationSchema,
  WorkerSubmissionSchema,
  type StartupVerification,
  type TokenUsage,
  type WorkerProcessResult,
  type WorkerSubmission,
  type WorkerTaskInput,
} from "../../contracts/index.js";
import { emptyTokenUsage } from "../../engine/index.js";
import { IncrementalJsonlParser } from "./jsonl.js";
import { BoundedTextSink } from "./redaction.js";
import type { WorkerProcessAdapter, WorkerRunOptions } from "./types.js";

export interface ScriptedWorkerAdapterConfig {
  /** Path to a JS or TS script executed as an isolated OS child process. */
  scriptPath: string;
  /** Optional runner args before scriptPath (e.g., ["--import", "tsx"]). */
  nodeArgs?: string[];
  killGraceMs?: number;
  /** Optional extra environment variables for test fixtures. */
  extraEnv?: Record<string, string>;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited
    }
  }
}

/**
 * Spawns a real OS child process running a scripted worker fixture.
 * Exercises the exact same process lifecycle, clean environment, private attempt dir,
 * incremental JSONL stream, abort handling, and atomic submission verification as PiWorkerAdapter.
 */
export class ScriptedWorkerAdapter implements WorkerProcessAdapter {
  constructor(private readonly config: ScriptedWorkerAdapterConfig) {}

  async runTask(
    task: WorkerTaskInput,
    options: WorkerRunOptions = {},
  ): Promise<WorkerProcessResult> {
    const startedAt = Date.now();
    await mkdir(task.attemptDir, { recursive: true });

    const taskFilePath = path.join(task.attemptDir, "task.json");
    const eventsPath = path.join(task.attemptDir, "events.jsonl");
    const stderrPath = path.join(task.attemptDir, "stderr.log");
    await writeFile(taskFilePath, JSON.stringify(task, null, 2), "utf8");

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: task.attemptDir,
      NODE_ENV: "test",
      PI_REVIEW_TASK_FILE: taskFilePath,
      ...(this.config.extraEnv ?? {}),
    };

    const args = [...(this.config.nodeArgs ?? []), this.config.scriptPath];
    const eventsSink = new BoundedTextSink(256 * 1024);
    const stderrSink = new BoundedTextSink(256 * 1024);
    const parser = new IncrementalJsonlParser();

    let latestUsage: TokenUsage = emptyTokenUsage();
    let aborted = false;
    let spawnError: string | undefined;

    const child = spawn(process.execPath, args, {
      cwd: task.attemptDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: true,
    });

    options.onEvent?.({
      type: "worker_started",
      taskId: task.taskId,
      role: task.role,
      pid: child.pid,
      timestamp: startedAt,
    });

    const killGraceMs = this.config.killGraceMs ?? 1000;
    let graceTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const terminate = () => {
      if (aborted) return;
      aborted = true;
      killProcessGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        killProcessGroup(child, "SIGKILL");
      }, killGraceMs);
      graceTimer.unref();
    };

    const onAbort = () => terminate();
    if (options.signal) {
      if (options.signal.aborted) {
        terminate();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        spawnError = `Scripted worker timed out after ${options.timeoutMs}ms`;
        terminate();
      }, options.timeoutMs);
      timeoutTimer.unref();
    }

    const handleRecord = (record: {
      line: string;
      parsed?: Record<string, unknown>;
    }) => {
      eventsSink.append(`${record.line}\n`);
      if (record.parsed) {
        options.onEvent?.({
          type: "pi_event",
          taskId: task.taskId,
          role: task.role,
          event: record.parsed,
        });
        if (
          record.parsed.type === "message_update" &&
          typeof record.parsed.usage === "object" &&
          record.parsed.usage !== null
        ) {
          const u = record.parsed.usage as Record<string, unknown>;
          const cost =
            typeof u.cost === "object" && u.cost !== null
              ? (u.cost as Record<string, unknown>)
              : undefined;
          latestUsage = {
            input: typeof u.input === "number" ? u.input : 0,
            output: typeof u.output === "number" ? u.output : 0,
            cacheRead: typeof u.cacheRead === "number" ? u.cacheRead : 0,
            cacheWrite: typeof u.cacheWrite === "number" ? u.cacheWrite : 0,
            totalTokens: typeof u.totalTokens === "number" ? u.totalTokens : 0,
            costTotal: typeof cost?.total === "number" ? cost.total : 0,
          };
          options.onEvent?.({
            type: "usage_update",
            taskId: task.taskId,
            role: task.role,
            usage: latestUsage,
          });
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => parser.push(chunk, handleRecord));
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrSink.append(text);
      options.onEvent?.({
        type: "stderr_chunk",
        taskId: task.taskId,
        role: task.role,
        text,
      });
    });

    const { exitCode, signal } = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.on("error", (err) => {
        spawnError = err.message;
        resolve({ exitCode: null, signal: null });
      });
      child.on("close", (code, sig) => {
        resolve({ exitCode: code, signal: sig });
      });
    });

    if (graceTimer) clearTimeout(graceTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);

    parser.flush(handleRecord);
    await writeFile(eventsPath, eventsSink.toString(), "utf8");
    await writeFile(stderrPath, stderrSink.toString(), "utf8");

    const finishedAt = Date.now();

    let startupVerification: StartupVerification | undefined;
    try {
      const rawStartup = await readFile(task.startupCheckPath, "utf8");
      const parsed = StartupVerificationSchema.safeParse(JSON.parse(rawStartup));
      if (parsed.success) {
        startupVerification = parsed.data;
      }
    } catch {
      // Optional
    }

    let submission: WorkerSubmission | undefined;
    let submissionError: string | undefined;

    if (options.signal?.aborted) {
      aborted = true;
    }

    if (!aborted && !spawnError && exitCode === 0) {
      try {
        const rawSub = await readFile(task.submissionPath, "utf8");
        const parsed = WorkerSubmissionSchema.safeParse(JSON.parse(rawSub));
        if (!parsed.success) {
          submissionError = `Invalid submission schema: ${parsed.error.message}`;
        } else if (parsed.data.taskId !== task.taskId) {
          submissionError = `Submission taskId mismatch: expected ${task.taskId}, got ${parsed.data.taskId}`;
        } else if (
          task.role === "investigator" &&
          parsed.data.kind !== "investigation"
        ) {
          submissionError = `Submission kind mismatch: expected investigation, got ${parsed.data.kind}`;
        } else if (
          task.role !== "investigator" &&
          (parsed.data.kind !== "validation" ||
            parsed.data.role !== task.role ||
            (task.candidate && parsed.data.candidateId !== task.candidate.id))
        ) {
          submissionError = `Submission role/candidate mismatch for validator task ${task.taskId}`;
        } else {
          submission = parsed.data;
        }
      } catch (err) {
        submissionError = `Missing or unreadable submission: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    let status: WorkerProcessResult["status"];
    let error: string | undefined = spawnError ?? submissionError;

    if (aborted) {
      status = "aborted";
      error = error ?? "Worker aborted";
    } else if (spawnError || exitCode !== 0) {
      status = "failed";
      error = error ?? `Worker exited with code ${exitCode} (signal ${signal ?? "none"})`;
    } else if (startupVerification && !startupVerification.verified) {
      status = "invalid_submission";
      error = "Worker tool verification failed";
    } else if (!submission) {
      status = "invalid_submission";
      error = error ?? "Missing valid submission";
    } else {
      status = "succeeded";
    }

    const result: WorkerProcessResult = {
      taskId: task.taskId,
      attempt: task.attempt,
      role: task.role,
      status,
      submission,
      startupVerification,
      usage: latestUsage,
      exitCode,
      signal,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      eventsPath,
      stderrPath,
      error,
    };

    options.onEvent?.({
      type: "worker_finished",
      taskId: task.taskId,
      role: task.role,
      result,
    });

    return result;
  }
}

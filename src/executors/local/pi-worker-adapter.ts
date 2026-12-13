import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StartupVerificationSchema,
  WorkerSubmissionSchema,
  type InvestigationLens,
  type StartupVerification,
  type TokenUsage,
  type WorkerProcessResult,
  type WorkerSubmission,
  type WorkerTaskInput,
} from "../../contracts/index.js";
import { buildWorkerSystemPrompt, emptyTokenUsage } from "../../engine/index.js";
import { IncrementalJsonlParser } from "./jsonl.js";
import { BoundedTextSink, redactSecrets } from "./redaction.js";
import {
  checkSandboxCompatibility,
  SandboxEnforcementError,
  type SandboxCheckOptions,
  type SandboxCompatibilityReport,
} from "./sandbox-check.js";
import type { WorkerProcessAdapter, WorkerRunOptions } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKER_EXTENSION_PATH = path.resolve(
  __dirname,
  "../../worker/index.ts",
);

export const DEFAULT_PROVIDER = "openai-codex";

const ALLOWED_INFERENCE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
] as const;

export interface PiWorkerAdapterConfig {
  piBinary?: string;
  workerExtensionPath?: string;
  model?: string;
  /** Pi provider ID, e.g. "openai-codex" (ChatGPT Codex subscription) or "openai" (ChatGPT sign-in). */
  provider?: string;
  thinking?: string;
  /** Optional explicit Pi agent-dir override. If omitted, an isolated per-attempt agent-dir is created. */
  agentDir?: string;
  /** Path to host Pi auth.json used to project only the selected provider's credential into the isolated agent-dir. */
  sourceAuthPath?: string;
  /** Disable projecting auth.json from host (useful in offline isolation tests). */
  disableAuthProjection?: boolean;
  /** Set PI_OFFLINE=1 in the worker process (default false). */
  offline?: boolean;
  useNono?: boolean;
  /** Fail closed if required kernel/nono sandbox controls cannot be enforced before launching any worker. */
  requireSandbox?: boolean;
  nonoBinary?: string;
  nonoProfile?: string;
  /** Optional sandbox compatibility checker override (used for deterministic testing). */
  sandboxChecker?: (
    options?: SandboxCheckOptions,
  ) => Promise<SandboxCompatibilityReport>;
  sandboxCheckOptions?: Omit<
    SandboxCheckOptions,
    "requireNono" | "nonoBinary" | "snapshotRoot" | "attemptDir"
  >;
  maxLogBytes?: number;
  killGraceMs?: number;
  extraEnv?: Record<string, string>;
}

function defaultHostAuthPath(): string {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "auth.json");
}

function collectSecretStrings(value: unknown, out: string[]): void {
  if (typeof value === "string" && value.length >= 12) {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectSecretStrings(item, out);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "access" || k === "refresh" || k === "key" || k === "token" || k === "apiKey") {
        collectSecretStrings(v, out);
      }
    }
  }
}

/**
 * Projects ONLY the single configured provider's entry from host auth.json
 * into the worker's isolated agent-dir (mode 0600), so the worker can use a
 * ChatGPT subscription (`openai-codex` / `openai`) without accessing host
 * settings, extensions, sessions, or unrelated provider credentials.
 */
export async function projectProviderAuth(
  isolatedAgentDir: string,
  provider: string,
  sourceAuthPath?: string,
): Promise<{ projectedAuthPath: string | null; secrets: string[] }> {
  const srcPath = sourceAuthPath ?? defaultHostAuthPath();
  let raw: string;
  try {
    raw = await readFile(srcPath, "utf8");
  } catch {
    return { projectedAuthPath: null, secrets: [] };
  }

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(raw) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return { projectedAuthPath: null, secrets: [] };
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return { projectedAuthPath: null, secrets: [] };
  }

  const entry = parsed[provider];
  if (!entry || typeof entry !== "object") {
    return { projectedAuthPath: null, secrets: [] };
  }

  const secrets: string[] = [];
  collectSecretStrings(entry, secrets);

  const projectedAuthPath = path.join(isolatedAgentDir, "auth.json");
  await writeFile(
    projectedAuthPath,
    `${JSON.stringify({ [provider]: entry }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await chmod(projectedAuthPath, 0o600).catch(() => undefined);

  return { projectedAuthPath, secrets };
}

function buildCleanWorkerEnv(
  taskFilePath: string,
  options: { offline?: boolean; extraEnv?: Record<string, string> },
): { env: NodeJS.ProcessEnv; secretValues: string[] } {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: path.dirname(taskFilePath),
    LANG: process.env.LANG ?? "C.UTF-8",
    NODE_ENV: "production",
    PI_REVIEW_TASK_FILE: taskFilePath,
  };

  if (options.offline) {
    env.PI_OFFLINE = "1";
  }

  const secretValues: string[] = [];

  for (const key of ALLOWED_INFERENCE_ENV_KEYS) {
    const val = options.extraEnv?.[key] ?? process.env[key];
    if (val !== undefined && val !== "") {
      env[key] = val;
      if (key.includes("KEY") || key.includes("TOKEN")) {
        secretValues.push(val);
      }
    }
  }

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (!(k in env)) {
        env[k] = v;
      }
    }
  }

  return { env, secretValues };
}

function extractUsageFromPiEvent(event: Record<string, unknown>): TokenUsage | null {
  let rawUsage: unknown = undefined;
  if (event.type === "message_update" && typeof event.usage === "object" && event.usage !== null) {
    rawUsage = event.usage;
  } else if (
    event.type === "message_end" &&
    typeof event.message === "object" &&
    event.message !== null
  ) {
    rawUsage = (event.message as Record<string, unknown>).usage;
  }

  if (!rawUsage || typeof rawUsage !== "object") {
    return null;
  }

  const u = rawUsage as Record<string, unknown>;
  const cost =
    typeof u.cost === "object" && u.cost !== null
      ? (u.cost as Record<string, unknown>)
      : undefined;

  return {
    input: typeof u.input === "number" ? u.input : 0,
    output: typeof u.output === "number" ? u.output : 0,
    cacheRead: typeof u.cacheRead === "number" ? u.cacheRead : 0,
    cacheWrite: typeof u.cacheWrite === "number" ? u.cacheWrite : 0,
    totalTokens: typeof u.totalTokens === "number" ? u.totalTokens : 0,
    costTotal: typeof cost?.total === "number" ? cost.total : 0,
  };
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

export function buildPiWorkerArgs(
  task: WorkerTaskInput,
  config: PiWorkerAdapterConfig,
  isolatedAgentDir: string,
): { command: string; args: string[] } {
  const workerExtensionPath =
    config.workerExtensionPath ?? DEFAULT_WORKER_EXTENSION_PATH;
  const piBinary = config.piBinary ?? "pi";

  const lens =
    typeof task.contextPacket?.lens === "string"
      ? (task.contextPacket.lens as InvestigationLens)
      : undefined;
  const systemPrompt =
    task.systemPrompt ?? buildWorkerSystemPrompt(task.role, lens);

  const prompt =
    task.role === "investigator"
      ? `Investigate the assigned task (${lens ?? "correctness"} lens) using review_context, review_read, and review_search, then submit one complete result via review_submit.`
      : `Validate the assigned candidate independently (${task.role}) using review_context, review_read, and review_search, then submit one complete verdict via review_submit.`;

  const piArgs: string[] = [
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-mcp",
    "--no-themes",
    "--no-approve",
    "--no-builtin-tools",
    "--system-prompt",
    systemPrompt,
    "--agent-dir",
    config.agentDir ?? isolatedAgentDir,
    "--extension",
    workerExtensionPath,
    "--tools",
    task.expectedTools.join(","),
  ];

  // Pi requires --model when --provider is passed
  if (config.model) {
    if (config.provider) {
      piArgs.push("--provider", config.provider);
    }
    piArgs.push("--model", config.model);
  }
  if (config.thinking) {
    piArgs.push("--thinking", config.thinking);
  }

  piArgs.push("-p", prompt);

  if (config.useNono || config.requireSandbox) {
    const nonoBinary = config.nonoBinary ?? "nono";
    const profile =
      config.nonoProfile ??
      (task.role === "investigator" ? "review-investigator" : "review-validator");
    return {
      command: nonoBinary,
      args: ["run", "--profile", profile, "--", piBinary, ...piArgs],
    };
  }

  return {
    command: piBinary,
    args: piArgs,
  };
}

export class PiWorkerAdapter implements WorkerProcessAdapter {
  constructor(private readonly config: PiWorkerAdapterConfig = {}) {}

  async runTask(
    task: WorkerTaskInput,
    options: WorkerRunOptions = {},
  ): Promise<WorkerProcessResult> {
    const startedAt = Date.now();
    await mkdir(task.attemptDir, { recursive: true });

    // Fail closed before launching any worker when nono/sandbox enforcement is requested.
    if (this.config.useNono || this.config.requireSandbox) {
      const checker = this.config.sandboxChecker ?? checkSandboxCompatibility;
      const report = await checker({
        ...this.config.sandboxCheckOptions,
        requireNono: true,
        nonoBinary: this.config.nonoBinary,
        snapshotRoot: task.snapshotRoot,
        attemptDir: task.attemptDir,
      });
      if (!report.compatible) {
        throw new SandboxEnforcementError(report);
      }
    }

    const isolatedAgentDir = path.join(task.attemptDir, "agent-dir");
    await mkdir(isolatedAgentDir, { recursive: true });

    const taskFilePath = path.join(task.attemptDir, "task.json");
    const eventsPath = path.join(task.attemptDir, "events.jsonl");
    const stderrPath = path.join(task.attemptDir, "stderr.log");

    await writeFile(taskFilePath, JSON.stringify(task, null, 2), "utf8");

    const effectiveProvider = this.config.provider ?? DEFAULT_PROVIDER;
    let projectedAuthPath: string | null = null;
    const projectedSecrets: string[] = [];

    if (!this.config.agentDir && !this.config.disableAuthProjection) {
      const projection = await projectProviderAuth(
        isolatedAgentDir,
        effectiveProvider,
        this.config.sourceAuthPath,
      );
      projectedAuthPath = projection.projectedAuthPath;
      projectedSecrets.push(...projection.secrets);
    }

    const { command, args } = buildPiWorkerArgs(
      task,
      { ...this.config, provider: effectiveProvider },
      isolatedAgentDir,
    );
    const { env, secretValues } = buildCleanWorkerEnv(taskFilePath, {
      offline: this.config.offline,
      extraEnv: this.config.extraEnv,
    });
    const allSecrets = [...secretValues, ...projectedSecrets];

    const maxLogBytes = this.config.maxLogBytes ?? 512 * 1024;
    const eventsSink = new BoundedTextSink(maxLogBytes);
    const stderrSink = new BoundedTextSink(maxLogBytes);
    const parser = new IncrementalJsonlParser();

    let latestUsage: TokenUsage = emptyTokenUsage();
    let aborted = false;
    let spawnError: string | undefined;
    let lastModelError: string | undefined;

    try {
      const child = spawn(command, args, {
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

      const killGraceMs = this.config.killGraceMs ?? 2000;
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
          spawnError = `Worker timed out after ${options.timeoutMs}ms`;
          terminate();
        }, options.timeoutMs);
        timeoutTimer.unref();
      }

      const handleRecord = (record: {
        line: string;
        parsed?: Record<string, unknown>;
      }) => {
        const redactedLine = redactSecrets(record.line, allSecrets);
        eventsSink.append(`${redactedLine}\n`);
        if (record.parsed) {
          options.onEvent?.({
            type: "pi_event",
            taskId: task.taskId,
            role: task.role,
            event: record.parsed,
          });
          const usage = extractUsageFromPiEvent(record.parsed);
          if (usage && usage.totalTokens >= latestUsage.totalTokens) {
            latestUsage = usage;
            options.onEvent?.({
              type: "usage_update",
              taskId: task.taskId,
              role: task.role,
              usage: latestUsage,
            });
          }
          if (
            record.parsed.type === "message_end" &&
            typeof record.parsed.message === "object" &&
            record.parsed.message !== null
          ) {
            const msg = record.parsed.message as Record<string, unknown>;
            if (msg.stopReason === "error") {
              const errMsg =
                typeof msg.errorMessage === "string" && msg.errorMessage.trim().length > 0
                  ? msg.errorMessage.trim()
                  : "Model returned stopReason=error";
              lastModelError = redactSecrets(errMsg, allSecrets);
            }
          }
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        parser.push(chunk, handleRecord);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = redactSecrets(chunk.toString("utf8"), allSecrets);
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
        // Optional if worker crashed before session_start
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
        error = `Worker tool isolation check failed: unexpected=[${startupVerification.unexpectedTools.join(",")}] missing=[${startupVerification.missingTools.join(",")}]`;
      } else if (!submission && lastModelError) {
        status = "failed";
        error = `Model error: ${lastModelError}`;
      } else if (!submission) {
        status = "invalid_submission";
        error = error ?? "Worker completed without submitting a valid result";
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
    } finally {
      // Remove projected OAuth credential immediately so no tokens persist under .review/runs/
      if (projectedAuthPath) {
        await rm(projectedAuthPath, { force: true }).catch(() => undefined);
      }
    }
  }
}

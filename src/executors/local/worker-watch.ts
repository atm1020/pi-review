import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  TokenUsage,
  WorkerRole,
  WorkerSubmission,
  WorkerTaskInput,
} from "../../contracts/index.js";
import { addTokenUsage, emptyTokenUsage } from "../../engine/index.js";
import type { WorkerStreamEvent } from "./types.js";

export type WatchedWorkerStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "invalid_submission"
  | "aborted";

export type WatchLogKind =
  | "lifecycle"
  | "tool_start"
  | "tool_end"
  | "assistant"
  | "thinking"
  | "stderr"
  | "submission"
  | "error";

export interface WatchLogEntry {
  timestamp: number;
  kind: WatchLogKind;
  text: string;
}

export interface WatchToolCallRecord {
  toolCallId: string;
  toolName: string;
  argsSummary: string;
  status: "running" | "ok" | "error";
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface WatchedWorkerState {
  taskId: string;
  role: WorkerRole;
  attempt: number;
  status: WatchedWorkerStatus;
  pid?: number;
  provider?: string;
  model?: string;
  scopes: string[];
  candidateId?: string;
  activeTool?: string;
  activeToolArgs?: string;
  startedAt?: number;
  finishedAt?: number;
  usage: TokenUsage;
  error?: string;
  submissionSummary?: string;
  toolCalls: WatchToolCallRecord[];
  logs: WatchLogEntry[];
}

export type WatchStoreListener = () => void;

const DEFAULT_MAX_LOG_ENTRIES = 400;
const DEFAULT_MAX_TOOL_CALLS = 100;

function compactArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const obj = args as Record<string, unknown>;

  // Friendlier formatting for review_read & review_search
  if (typeof obj.path === "string" && typeof obj.revision === "string") {
    const range =
      typeof obj.startLine === "number" || typeof obj.endLine === "number"
        ? `:${obj.startLine ?? 1}-${obj.endLine ?? ""}`
        : "";
    return `${obj.revision}:${obj.path}${range}`;
  }
  if (typeof obj.query === "string") {
    const rev = typeof obj.revision === "string" ? `${obj.revision} ` : "";
    const q = obj.query.length > 40 ? `${obj.query.slice(0, 37)}...` : obj.query;
    return `${rev}"${q}"`;
  }

  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === "payload") {
      parts.push("payload={...}");
      continue;
    }
    const serialized =
      typeof v === "string"
        ? v.length > 48
          ? `"${v.slice(0, 45)}..."`
          : `"${v}"`
        : JSON.stringify(v);
    if (serialized !== undefined) {
      parts.push(
        `${k}=${serialized.length > 56 ? `${serialized.slice(0, 53)}...` : serialized}`,
      );
    }
  }
  return parts.join(", ");
}

function summarizeSubmission(submission: WorkerSubmission): string {
  if (submission.kind === "investigation") {
    const count = submission.findings.length;
    const titles = submission.findings
      .slice(0, 3)
      .map((f) => `${f.severity}:${f.title}`)
      .join(" | ");
    return `investigation(${submission.status}): ${count} finding(s)${titles ? ` — ${titles}` : ""}`;
  }
  return `validation(${submission.role}): ${submission.status} (introduced=${submission.introducedByChange}, evidence=${submission.evidence.length}, counter=${submission.counterevidence.length})`;
}

function extractUsageFromEvent(ev: Record<string, unknown>): TokenUsage | null {
  let raw: unknown;
  if (ev.type === "message_update" && typeof ev.usage === "object" && ev.usage !== null) {
    raw = ev.usage;
  } else if (
    ev.type === "message_end" &&
    typeof ev.message === "object" &&
    ev.message !== null
  ) {
    raw = (ev.message as Record<string, unknown>).usage;
  }
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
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

/**
 * Live + post-mortem store of worker activity, token usage, and tool calls
 * across investigators and validators.
 */
export class WorkerWatchStore {
  private readonly workers = new Map<string, WatchedWorkerState>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<WatchStoreListener>();
  private readonly textBuffers = new Map<string, Map<number, string>>();
  private readonly thinkingBuffers = new Map<string, Map<number, string>>();
  private readonly maxLogEntries: number;
  private readonly maxToolCalls: number;
  private toolSeq = 0;
  readonly runId: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;

  constructor(
    runId: string,
    options?: {
      maxLogEntries?: number;
      maxToolCalls?: number;
      provider?: string;
      model?: string;
    },
  ) {
    this.runId = runId;
    this.maxLogEntries = options?.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    this.maxToolCalls = options?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    this.defaultProvider = options?.provider;
    this.defaultModel = options?.model;
  }

  subscribe(listener: WatchStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private ensureWorker(taskId: string, role: WorkerRole, attempt = 1): WatchedWorkerState {
    let worker = this.workers.get(taskId);
    if (!worker) {
      worker = {
        taskId,
        role,
        attempt,
        status: "queued",
        provider: this.defaultProvider,
        model: this.defaultModel,
        scopes: [],
        usage: emptyTokenUsage(),
        toolCalls: [],
        logs: [],
      };
      this.workers.set(taskId, worker);
      this.order.push(taskId);
    } else if (attempt > worker.attempt) {
      worker.attempt = attempt;
    }
    return worker;
  }

  private appendLog(
    worker: WatchedWorkerState,
    kind: WatchLogKind,
    text: string,
    timestamp = Date.now(),
  ): void {
    const cleaned = text.replace(/\r/g, "").trimEnd();
    if (!cleaned) return;
    for (const line of cleaned.split("\n")) {
      worker.logs.push({ timestamp, kind, text: line });
    }
    if (worker.logs.length > this.maxLogEntries) {
      worker.logs.splice(0, worker.logs.length - this.maxLogEntries);
    }
  }

  registerPlannedTask(
    task: Pick<WorkerTaskInput, "taskId" | "role" | "attempt" | "candidate"> & {
      scopes?: string[];
    },
  ): void {
    const worker = this.ensureWorker(task.taskId, task.role, task.attempt);
    if (task.scopes && task.scopes.length > 0) {
      worker.scopes = [...task.scopes];
    }
    if (task.candidate?.id) {
      worker.candidateId = task.candidate.id;
    }
    this.notify();
  }

  handleEvent(event: WorkerStreamEvent): void {
    const worker = this.ensureWorker(event.taskId, event.role);

    switch (event.type) {
      case "worker_started": {
        worker.status = "running";
        worker.pid = event.pid;
        worker.startedAt = event.timestamp;
        this.appendLog(
          worker,
          "lifecycle",
          `Started ${event.role}${event.pid ? ` (pid ${event.pid})` : ""}`,
          event.timestamp,
        );
        break;
      }

      case "usage_update": {
        worker.usage = event.usage;
        break;
      }

      case "stderr_chunk": {
        this.appendLog(worker, "stderr", event.text);
        break;
      }

      case "pi_event": {
        this.handlePiEvent(worker, event.event);
        break;
      }

      case "worker_finished": {
        const r = event.result;
        worker.status = r.status;
        worker.attempt = r.attempt;
        worker.finishedAt = r.finishedAt;
        if (r.usage.totalTokens >= worker.usage.totalTokens) {
          worker.usage = r.usage;
        }
        worker.activeTool = undefined;
        worker.activeToolArgs = undefined;
        worker.error = r.error;
        if (r.submission) {
          worker.submissionSummary = summarizeSubmission(r.submission);
          this.appendLog(worker, "submission", worker.submissionSummary, r.finishedAt);
        }
        if (r.error) {
          this.appendLog(worker, "error", r.error, r.finishedAt);
        }
        this.appendLog(
          worker,
          "lifecycle",
          `Finished (${r.status}) in ${(r.durationMs / 1000).toFixed(1)}s · tokens=${worker.usage.totalTokens} · tools=${worker.toolCalls.length}`,
          r.finishedAt,
        );
        break;
      }
    }

    this.notify();
  }

  private handlePiEvent(worker: WatchedWorkerState, ev: Record<string, unknown>): void {
    const type = typeof ev.type === "string" ? ev.type : "";
    const now = Date.now();

    const maybeUsage = extractUsageFromEvent(ev);
    if (maybeUsage && maybeUsage.totalTokens >= worker.usage.totalTokens) {
      worker.usage = maybeUsage;
    }

    if (type === "tool_execution_start") {
      const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
      const toolCallId =
        typeof ev.toolCallId === "string"
          ? ev.toolCallId
          : `tc-${++this.toolSeq}`;
      const argsSummary = compactArgs(ev.args);
      worker.activeTool = toolName;
      worker.activeToolArgs = argsSummary;

      worker.toolCalls.push({
        toolCallId,
        toolName,
        argsSummary,
        status: "running",
        startedAt: now,
      });
      if (worker.toolCalls.length > this.maxToolCalls) {
        worker.toolCalls.splice(0, worker.toolCalls.length - this.maxToolCalls);
      }

      this.appendLog(worker, "tool_start", `▶ ${toolName}(${argsSummary})`, now);
      return;
    }

    if (type === "tool_execution_end") {
      const toolName = typeof ev.toolName === "string" ? ev.toolName : "tool";
      const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
      const isError = ev.isError === true;
      const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : undefined;

      // Update matching tool call record
      let matched: WatchToolCallRecord | undefined;
      if (toolCallId) {
        for (let i = worker.toolCalls.length - 1; i >= 0; i -= 1) {
          if (worker.toolCalls[i]?.toolCallId === toolCallId) {
            matched = worker.toolCalls[i];
            break;
          }
        }
      }
      if (!matched) {
        for (let i = worker.toolCalls.length - 1; i >= 0; i -= 1) {
          const rec = worker.toolCalls[i];
          if (rec && rec.toolName === toolName && rec.status === "running") {
            matched = rec;
            break;
          }
        }
      }
      if (matched) {
        matched.status = isError ? "error" : "ok";
        matched.finishedAt = now;
        matched.durationMs = durationMs ?? Math.max(0, now - matched.startedAt);
      }

      if (worker.activeTool === toolName) {
        worker.activeTool = undefined;
        worker.activeToolArgs = undefined;
      }

      const durLabel = durationMs !== undefined ? ` (${durationMs}ms)` : "";
      this.appendLog(
        worker,
        isError ? "error" : "tool_end",
        `${isError ? "✗" : "✓"} ${toolName}${durLabel}`,
        now,
      );
      return;
    }

    if (type === "message_update") {
      const ame =
        typeof ev.assistantMessageEvent === "object" && ev.assistantMessageEvent !== null
          ? (ev.assistantMessageEvent as Record<string, unknown>)
          : null;
      if (!ame) return;
      const subType = typeof ame.type === "string" ? ame.type : "";
      const contentIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;

      if (subType === "text_delta" && typeof ame.delta === "string") {
        let map = this.textBuffers.get(worker.taskId);
        if (!map) {
          map = new Map();
          this.textBuffers.set(worker.taskId, map);
        }
        map.set(contentIndex, (map.get(contentIndex) ?? "") + ame.delta);
      } else if (subType === "text_end") {
        const content =
          typeof ame.content === "string"
            ? ame.content
            : this.textBuffers.get(worker.taskId)?.get(contentIndex) ?? "";
        this.textBuffers.get(worker.taskId)?.delete(contentIndex);
        if (content.trim()) {
          this.appendLog(worker, "assistant", content, now);
        }
      } else if (subType === "thinking_delta" && typeof ame.delta === "string") {
        let map = this.thinkingBuffers.get(worker.taskId);
        if (!map) {
          map = new Map();
          this.thinkingBuffers.set(worker.taskId, map);
        }
        map.set(contentIndex, (map.get(contentIndex) ?? "") + ame.delta);
      } else if (subType === "thinking_end") {
        const content =
          typeof ame.content === "string"
            ? ame.content
            : this.thinkingBuffers.get(worker.taskId)?.get(contentIndex) ?? "";
        this.thinkingBuffers.get(worker.taskId)?.delete(contentIndex);
        const firstLine = content.trim().split("\n")[0];
        if (firstLine) {
          this.appendLog(
            worker,
            "thinking",
            `💭 ${firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine}`,
            now,
          );
        }
      }
      return;
    }

    if (
      (type === "message_start" || type === "message_end") &&
      typeof ev.message === "object" &&
      ev.message !== null
    ) {
      const msg = ev.message as Record<string, unknown>;
      if (typeof msg.provider === "string" && msg.provider.length > 0) {
        worker.provider = msg.provider;
      }
      if (typeof msg.model === "string" && msg.model.length > 0) {
        worker.model = msg.model;
      }
      if (type === "message_end" && msg.stopReason === "error") {
        const errMsg =
          typeof msg.errorMessage === "string" && msg.errorMessage.trim().length > 0
            ? msg.errorMessage.trim()
            : "Model returned stopReason=error";
        this.appendLog(worker, "error", `Model error: ${errMsg}`, now);
      }
      return;
    }

    if (type === "auto_retry_start") {
      const attempt = typeof ev.attempt === "number" ? ev.attempt : "?";
      const errMsg = typeof ev.errorMessage === "string" ? ev.errorMessage : "";
      this.appendLog(worker, "error", `Retry #${attempt}: ${errMsg}`, now);
    }
  }

  listWorkers(roleFilter: "all" | "investigators" | "validators" = "all"): WatchedWorkerState[] {
    const list = this.order
      .map((id) => this.workers.get(id))
      .filter((w): w is WatchedWorkerState => w !== undefined);

    if (roleFilter === "investigators") {
      return list.filter((w) => w.role === "investigator");
    }
    if (roleFilter === "validators") {
      return list.filter((w) => w.role !== "investigator");
    }
    return list;
  }

  getWorker(taskId: string): WatchedWorkerState | undefined {
    return this.workers.get(taskId);
  }

  getTotalUsage(): TokenUsage {
    let total = emptyTokenUsage();
    for (const worker of this.workers.values()) {
      total = addTokenUsage(total, worker.usage);
    }
    return total;
  }

  getTotalToolCalls(): number {
    let count = 0;
    for (const worker of this.workers.values()) {
      count += worker.toolCalls.length;
    }
    return count;
  }
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Hydrates a `WorkerWatchStore` from a saved run directory on disk
 * (`.review/runs/<run-id>/tasks/<task-id>/attempt-<n>/`).
 */
export async function loadWatchStoreFromRunDir(runDir: string): Promise<WorkerWatchStore> {
  const manifest = await readJsonSafe<{
    runId?: string;
    versions?: { provider?: string; model?: string };
  }>(path.join(runDir, "manifest.json"));
  const runId = manifest?.runId ?? path.basename(runDir);
  const store = new WorkerWatchStore(runId, {
    provider: manifest?.versions?.provider,
    model: manifest?.versions?.model,
  });

  const tasksDir = path.join(runDir, "tasks");
  let taskEntries: string[];
  try {
    taskEntries = (await readdir(tasksDir)).sort((a, b) => a.localeCompare(b));
  } catch {
    return store;
  }

  for (const taskId of taskEntries) {
    const taskPath = path.join(tasksDir, taskId);
    let attempts: string[];
    try {
      attempts = (await readdir(taskPath))
        .filter((name) => name.startsWith("attempt-"))
        .sort((a, b) => {
          const na = Number.parseInt(a.replace("attempt-", ""), 10) || 0;
          const nb = Number.parseInt(b.replace("attempt-", ""), 10) || 0;
          return nb - na;
        });
    } catch {
      continue;
    }

    const latestAttemptName = attempts[0];
    if (!latestAttemptName) continue;
    const attemptDir = path.join(taskPath, latestAttemptName);
    const task = await readJsonSafe<WorkerTaskInput>(path.join(attemptDir, "task.json"));
    if (!task) continue;

    const scopes = Array.isArray(task.contextPacket?.scopes)
      ? (task.contextPacket.scopes as string[])
      : [];
    store.registerPlannedTask({
      taskId: task.taskId,
      role: task.role,
      attempt: task.attempt,
      candidate: task.candidate,
      scopes,
    });

    // Replay saved JSONL events (also restores token usage & tool calls)
    try {
      const rawEvents = await readFile(path.join(attemptDir, "events.jsonl"), "utf8");
      for (const line of rawEvents.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          store.handleEvent({
            type: "pi_event",
            taskId: task.taskId,
            role: task.role,
            event: parsed,
          });
        } catch {
          // Ignore malformed line
        }
      }
    } catch {
      // Optional
    }

    // Replay stderr if non-empty
    try {
      const rawStderr = await readFile(path.join(attemptDir, "stderr.log"), "utf8");
      if (rawStderr.trim()) {
        store.handleEvent({
          type: "stderr_chunk",
          taskId: task.taskId,
          role: task.role,
          text: rawStderr,
        });
      }
    } catch {
      // Optional
    }

    const submission = await readJsonSafe<WorkerSubmission>(
      path.join(attemptDir, "submission.json"),
    );
    const verifErr = await readJsonSafe<{ error?: string }>(
      path.join(attemptDir, "verification-error.json"),
    );

    const status: WatchedWorkerStatus = verifErr?.error
      ? "invalid_submission"
      : submission
        ? "succeeded"
        : "failed";

    const hydratedUsage = store.getWorker(task.taskId)?.usage ?? emptyTokenUsage();

    store.handleEvent({
      type: "worker_finished",
      taskId: task.taskId,
      role: task.role,
      result: {
        taskId: task.taskId,
        attempt: task.attempt,
        role: task.role,
        status,
        submission: submission ?? undefined,
        usage: hydratedUsage,
        exitCode: status === "succeeded" ? 0 : 1,
        signal: null,
        startedAt: 0,
        finishedAt: 0,
        durationMs: 0,
        eventsPath: path.join(attemptDir, "events.jsonl"),
        stderrPath: path.join(attemptDir, "stderr.log"),
        error: verifErr?.error,
      },
    });
  }

  return store;
}

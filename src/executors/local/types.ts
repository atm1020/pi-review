import type {
  TokenUsage,
  WorkerProcessResult,
  WorkerRole,
  WorkerTaskInput,
} from "../../contracts/index.js";

export type WorkerStreamEvent =
  | { type: "worker_started"; taskId: string; role: WorkerRole; pid?: number; timestamp: number }
  | { type: "pi_event"; taskId: string; role: WorkerRole; event: Record<string, unknown> }
  | { type: "usage_update"; taskId: string; role: WorkerRole; usage: TokenUsage }
  | { type: "stderr_chunk"; taskId: string; role: WorkerRole; text: string }
  | { type: "worker_finished"; taskId: string; role: WorkerRole; result: WorkerProcessResult };

export interface WorkerRunOptions {
  signal?: AbortSignal;
  onEvent?: (event: WorkerStreamEvent) => void;
  timeoutMs?: number;
}

export interface WorkerProcessAdapter {
  runTask(
    task: WorkerTaskInput,
    options?: WorkerRunOptions,
  ): Promise<WorkerProcessResult>;
}

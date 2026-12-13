import type {
  WatchedWorkerState,
  WatchedWorkerStatus,
  WorkerWatchStore,
} from "../executors/local/worker-watch.js";

export type WatchRoleFilter = "all" | "investigators" | "validators";

export interface WatchThemeLike {
  fg?(color: string, text: string): string;
  bold?(text: string): string;
}

export interface WatchTuiLike {
  requestRender?(): void;
  terminal?: { rows?: number };
}

export interface ReviewWatchComponentOptions {
  store: WorkerWatchStore;
  tui?: WatchTuiLike;
  theme?: WatchThemeLike;
  initialTaskId?: string;
  onClose: () => void;
}

function statusIcon(status: WatchedWorkerStatus): string {
  switch (status) {
    case "running":
      return "●";
    case "succeeded":
      return "✓";
    case "failed":
    case "invalid_submission":
      return "✗";
    case "aborted":
      return "⊘";
    default:
      return "·";
  }
}

function formatDuration(worker: WatchedWorkerState, now = Date.now()): string {
  if (!worker.startedAt) return "-";
  const end = worker.finishedAt ?? now;
  const ms = Math.max(0, end - worker.startedAt);
  return `${(ms / 1000).toFixed(1)}s`;
}

function truncate(line: string, width: number): string {
  if (width <= 0) return "";
  if (line.length <= width) return line;
  if (width <= 3) return line.slice(0, width);
  return `${line.slice(0, width - 1)}…`;
}

function formatLogPrefix(kind: WatchedWorkerState["logs"][number]["kind"]): string {
  switch (kind) {
    case "lifecycle":
      return "[sys]  ";
    case "tool_start":
      return "[tool] ";
    case "tool_end":
      return "[done] ";
    case "assistant":
      return "[msg]  ";
    case "thinking":
      return "[plan] ";
    case "stderr":
      return "[err]  ";
    case "submission":
      return "[sub]  ";
    case "error":
      return "[FAIL] ";
  }
}

export class ReviewWatchComponent {
  private selectedIndex = 0;
  private roleFilter: WatchRoleFilter = "all";
  private followTail = true;
  private scrollOffset = 0;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: ReviewWatchComponentOptions) {
    if (options.initialTaskId) {
      const workers = options.store.listWorkers("all");
      const idx = workers.findIndex((w) => w.taskId === options.initialTaskId);
      if (idx !== -1) {
        this.selectedIndex = idx;
      }
    }
    this.unsubscribe = options.store.subscribe(() => {
      this.options.tui?.requestRender?.();
    });
  }

  getSelectedWorker(): WatchedWorkerState | undefined {
    const list = this.options.store.listWorkers(this.roleFilter);
    if (list.length === 0) return undefined;
    if (this.selectedIndex >= list.length) {
      this.selectedIndex = list.length - 1;
    }
    if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
    return list[this.selectedIndex];
  }

  getRoleFilter(): WatchRoleFilter {
    return this.roleFilter;
  }

  isFollowingTail(): boolean {
    return this.followTail;
  }

  private style(color: string, text: string): string {
    return this.options.theme?.fg ? this.options.theme.fg(color, text) : text;
  }

  private bold(text: string): string {
    return this.options.theme?.bold ? this.options.theme.bold(text) : text;
  }

  private viewportHeight(): number {
    const termRows = this.options.tui?.terminal?.rows ?? 32;
    return Math.max(8, Math.min(28, termRows - 10));
  }

  render(width: number): string[] {
    const safeWidth = Math.max(40, width);
    const workers = this.options.store.listWorkers(this.roleFilter);
    const selected = this.getSelectedWorker();
    const lines: string[] = [];

    // 1. Header
    const headerText = `pi-review watch [${this.options.store.runId}] · workers:${workers.length} · filter:${this.roleFilter} · follow:${this.followTail ? "ON" : "OFF"}`;
    lines.push(this.bold(this.style("accent", truncate(headerText, safeWidth))));
    lines.push("─".repeat(Math.min(safeWidth, 120)));

    // 2. Worker tab strip
    if (workers.length === 0) {
      lines.push(
        truncate(
          `No workers match filter "${this.roleFilter}" yet. Waiting for review tasks to start...`,
          safeWidth,
        ),
      );
    } else {
      const tabs = workers.map((w, idx) => {
        const label = `${idx + 1}:${statusIcon(w.status)} ${w.taskId}`;
        return idx === this.selectedIndex ? `[${label}]` : ` ${label} `;
      });
      lines.push(truncate(tabs.join(" "), safeWidth));
    }

    lines.push("─".repeat(Math.min(safeWidth, 120)));

    // 3. Selected worker metadata + log viewport
    const bodyHeight = this.viewportHeight();

    if (selected) {
      const metaParts = [
        `task=${selected.taskId}`,
        `role=${selected.role}`,
        `status=${selected.status}`,
        `attempt=${selected.attempt}`,
        `tokens=${selected.usage.totalTokens}`,
        `time=${formatDuration(selected)}`,
      ];
      if (selected.activeTool) {
        metaParts.push(`active=${selected.activeTool}`);
      }
      if (selected.candidateId) {
        metaParts.push(`candidate=${selected.candidateId}`);
      }
      lines.push(this.style("muted", truncate(metaParts.join("  "), safeWidth)));

      if (selected.scopes.length > 0) {
        lines.push(
          this.style("muted", truncate(`scopes: ${selected.scopes.join(", ")}`, safeWidth)),
        );
      }
      if (selected.submissionSummary) {
        lines.push(
          this.style("success", truncate(`result: ${selected.submissionSummary}`, safeWidth)),
        );
      }

      const formattedLogs = selected.logs.map(
        (entry) => `${formatLogPrefix(entry.kind)}${entry.text}`,
      );

      const maxScroll = Math.max(0, formattedLogs.length - bodyHeight);
      if (this.followTail) {
        this.scrollOffset = maxScroll;
      } else {
        this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
      }

      const visible = formattedLogs.slice(this.scrollOffset, this.scrollOffset + bodyHeight);
      if (visible.length === 0) {
        lines.push(this.style("muted", truncate("  (no output yet)", safeWidth)));
      } else {
        for (const row of visible) {
          lines.push(truncate(row, safeWidth));
        }
      }

      // Pad viewport to stable height
      const remaining = Math.max(0, bodyHeight - Math.max(1, visible.length));
      for (let i = 0; i < remaining; i += 1) {
        lines.push("");
      }
    } else {
      for (let i = 0; i < bodyHeight; i += 1) {
        lines.push("");
      }
    }

    // 4. Footer keybinding bar
    lines.push("─".repeat(Math.min(safeWidth, 120)));
    lines.push(
      this.style(
        "muted",
        truncate(
          "←/→/Tab: switch worker  1-9: jump  ↑/↓/PgUp/PgDn: scroll  f: follow tail  r: filter role  q/Esc: close",
          safeWidth,
        ),
      ),
    );

    return lines;
  }

  handleInput(data: string): void {
    const workers = this.options.store.listWorkers(this.roleFilter);

    // Close on q, Q, Esc, Ctrl+C
    if (data === "q" || data === "Q" || data === "\x1b" || data === "\x03") {
      this.dispose();
      this.options.onClose();
      return;
    }

    // Switch next worker: Tab, Right arrow, l
    if (data === "\t" || data === "\x1b[C" || data === "l") {
      if (workers.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % workers.length;
        this.scrollOffset = 0;
        this.followTail = true;
      }
      this.options.tui?.requestRender?.();
      return;
    }

    // Switch previous worker: Shift+Tab, Left arrow, h
    if (data === "\x1b[Z" || data === "\x1b[D" || data === "h") {
      if (workers.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + workers.length) % workers.length;
        this.scrollOffset = 0;
        this.followTail = true;
      }
      this.options.tui?.requestRender?.();
      return;
    }

    // Direct jump 1-9
    if (data.length === 1 && data >= "1" && data <= "9") {
      const idx = Number.parseInt(data, 10) - 1;
      if (idx < workers.length) {
        this.selectedIndex = idx;
        this.scrollOffset = 0;
        this.followTail = true;
        this.options.tui?.requestRender?.();
      }
      return;
    }

    // Scroll up: Up arrow, k
    if (data === "\x1b[A" || data === "k") {
      this.followTail = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.options.tui?.requestRender?.();
      return;
    }

    // Scroll down: Down arrow, j
    if (data === "\x1b[B" || data === "j") {
      this.followTail = false;
      this.scrollOffset += 1;
      this.options.tui?.requestRender?.();
      return;
    }

    // Page up / Page down
    if (data === "\x1b[5~") {
      this.followTail = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - this.viewportHeight());
      this.options.tui?.requestRender?.();
      return;
    }
    if (data === "\x1b[6~") {
      this.followTail = false;
      this.scrollOffset += this.viewportHeight();
      this.options.tui?.requestRender?.();
      return;
    }

    // Toggle follow tail / jump to bottom
    if (data === "f" || data === "G") {
      this.followTail = data === "G" ? true : !this.followTail;
      this.options.tui?.requestRender?.();
      return;
    }

    // Cycle role filter
    if (data === "r") {
      const order: WatchRoleFilter[] = ["all", "investigators", "validators"];
      const next = order[(order.indexOf(this.roleFilter) + 1) % order.length] ?? "all";
      this.roleFilter = next;
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.followTail = true;
      this.options.tui?.requestRender?.();
    }
  }

  invalidate(): void {
    // Stateless render; nothing cached to invalidate
  }

  dispose(): void {
    this.unsubscribe();
  }
}

/**
 * Plain-text fallback summary for non-TUI modes or headless CLI `pi-review watch`.
 */
export function renderWatchTextSummary(
  store: WorkerWatchStore,
  options?: { taskId?: string; tailLines?: number },
): string {
  const tailLines = options?.tailLines ?? 25;
  const workers = options?.taskId
    ? store.listWorkers("all").filter((w) => w.taskId === options.taskId)
    : store.listWorkers("all");

  if (workers.length === 0) {
    return options?.taskId
      ? `No worker found with taskId "${options.taskId}" in run ${store.runId}.`
      : `No worker activity recorded yet for run ${store.runId}.`;
  }

  const sections: string[] = [`=== pi-review watch [${store.runId}] (${workers.length} worker(s)) ===`];
  for (const w of workers) {
    const header = `\n${statusIcon(w.status)} ${w.taskId} [${w.role}] status=${w.status} tokens=${w.usage.totalTokens} time=${formatDuration(w)}`;
    sections.push(header);
    if (w.submissionSummary) {
      sections.push(`  result: ${w.submissionSummary}`);
    }
    const recent = w.logs.slice(-tailLines);
    if (recent.length === 0) {
      sections.push("  (no log entries)");
    } else {
      for (const entry of recent) {
        sections.push(`  ${formatLogPrefix(entry.kind)}${entry.text}`);
      }
    }
  }

  return sections.join("\n");
}

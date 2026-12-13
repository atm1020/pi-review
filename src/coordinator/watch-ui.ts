import type { ReviewProgressSnapshot, TokenUsage } from "../contracts/index.js";
import type {
  WatchedWorkerState,
  WatchedWorkerStatus,
  WatchToolCallRecord,
  WorkerWatchStore,
} from "../executors/local/worker-watch.js";

export type WatchRoleFilter = "all" | "investigators" | "validators";
export type WatchViewMode = "split" | "tools" | "log";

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

function toolStatusIcon(status: WatchToolCallRecord["status"]): string {
  switch (status) {
    case "running":
      return "●";
    case "ok":
      return "✓";
    case "error":
      return "✗";
  }
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatTokenBreakdown(usage: TokenUsage): string {
  const parts = [
    `in ${formatTokensCompact(usage.input)}`,
    `out ${formatTokensCompact(usage.output)}`,
  ];
  if (usage.cacheRead > 0 || usage.cacheWrite > 0) {
    parts.push(`cache ${formatTokensCompact(usage.cacheRead + usage.cacheWrite)}`);
  }
  const costPart = usage.costTotal > 0 ? ` · $${usage.costTotal.toFixed(4)}` : "";
  return `${formatTokensCompact(usage.totalTokens)} tok (${parts.join(" · ")}${costPart})`;
}

function formatDuration(worker: WatchedWorkerState, now = Date.now()): string {
  if (!worker.startedAt) return "-";
  const end = worker.finishedAt ?? now;
  const ms = Math.max(0, end - worker.startedAt);
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatToolDuration(tc: WatchToolCallRecord, now = Date.now()): string {
  if (tc.status === "running") {
    const ms = Math.max(0, now - tc.startedAt);
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s…` : `${ms}ms…`;
  }
  if (tc.durationMs === undefined) return "";
  return tc.durationMs >= 1000
    ? `${(tc.durationMs / 1000).toFixed(1)}s`
    : `${tc.durationMs}ms`;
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

function formatToolRow(tc: WatchToolCallRecord, idx: number, now = Date.now()): string {
  const num = String(idx + 1).padStart(2, " ");
  const icon = toolStatusIcon(tc.status);
  const dur = formatToolDuration(tc, now);
  const args = tc.argsSummary ? `(${tc.argsSummary})` : "()";
  return `  ${num}. ${icon} ${tc.toolName}${args}${dur ? `  [${dur}]` : ""}`;
}

export class ReviewWatchComponent {
  private selectedIndex = 0;
  private roleFilter: WatchRoleFilter = "all";
  private viewMode: WatchViewMode = "split";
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

  getViewMode(): WatchViewMode {
    return this.viewMode;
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
    const termRows = this.options.tui?.terminal?.rows ?? 34;
    return Math.max(10, Math.min(28, termRows - 11));
  }

  render(width: number): string[] {
    const safeWidth = Math.max(48, width);
    const divider = "─".repeat(Math.min(safeWidth, 120));
    const now = Date.now();
    const allWorkers = this.options.store.listWorkers("all");
    const workers = this.options.store.listWorkers(this.roleFilter);
    const selected = this.getSelectedWorker();
    const totalUsage = this.options.store.getTotalUsage();
    const totalTools = this.options.store.getTotalToolCalls();
    const runningCount = allWorkers.filter((w) => w.status === "running").length;
    const doneCount = allWorkers.filter((w) => w.status === "succeeded").length;
    const failedCount = allWorkers.filter(
      (w) => w.status === "failed" || w.status === "invalid_submission",
    ).length;

    const lines: string[] = [];

    // 1. Run header + aggregate token & tool telemetry
    const headerText = `pi-review watch [${this.options.store.runId}]  ● ${runningCount} active · ✓ ${doneCount} done${failedCount > 0 ? ` · ✗ ${failedCount} fail` : ""}  |  view:${this.viewMode}  filter:${this.roleFilter}  follow:${this.followTail ? "ON" : "OFF"}`;
    lines.push(this.bold(this.style("accent", truncate(headerText, safeWidth))));
    lines.push(
      this.style(
        "muted",
        truncate(
          `Run totals: ${formatTokenBreakdown(totalUsage)}  |  ${totalTools} tool call(s)`,
          safeWidth,
        ),
      ),
    );
    lines.push(divider);

    // 2. Worker tab strip with token & tool badges
    if (workers.length === 0) {
      lines.push(
        truncate(
          `No workers match filter "${this.roleFilter}" yet. Waiting for review tasks to start...`,
          safeWidth,
        ),
      );
    } else {
      const tabs = workers.map((w, idx) => {
        const tok = formatTokensCompact(w.usage.totalTokens);
        const label = `${idx + 1}:${statusIcon(w.status)} ${w.taskId} (${tok}·${w.toolCalls.length}⚙)`;
        return idx === this.selectedIndex ? `[${label}]` : ` ${label} `;
      });
      lines.push(truncate(tabs.join(" "), safeWidth));
    }

    lines.push(divider);

    // 3. Selected worker telemetry card + tool calls / log viewport
    const bodyHeight = this.viewportHeight();

    if (selected) {
      const activeBadge = selected.activeTool
        ? `  |  active: ▶ ${selected.activeTool}(${selected.activeToolArgs ?? ""})`
        : "";
      const cardLine1 = `${statusIcon(selected.status)} ${selected.taskId}  [${selected.role}]  status:${selected.status}  time:${formatDuration(selected, now)}${activeBadge}`;
      const cardLine2 = `Tokens: ${formatTokenBreakdown(selected.usage)}  |  Tools: ${selected.toolCalls.length} call(s)${selected.candidateId ? `  |  candidate:${selected.candidateId}` : ""}`;

      lines.push(this.bold(truncate(cardLine1, safeWidth)));
      lines.push(this.style("accent", truncate(cardLine2, safeWidth)));

      if (selected.scopes.length > 0) {
        lines.push(
          this.style("muted", truncate(`Scopes: ${selected.scopes.join(", ")}`, safeWidth)),
        );
      }
      if (selected.submissionSummary) {
        lines.push(
          this.style("success", truncate(`Result: ${selected.submissionSummary}`, safeWidth)),
        );
      }

      const toolRows = selected.toolCalls.map((tc, i) => formatToolRow(tc, i, now));
      const logRows = selected.logs.map(
        (entry) => `${formatLogPrefix(entry.kind)}${entry.text}`,
      );

      let contentLines: string[] = [];

      if (this.viewMode === "tools") {
        contentLines =
          toolRows.length > 0
            ? [this.bold("Tool Calls:"), ...toolRows]
            : [this.bold("Tool Calls:"), "  (no tool calls yet)"];
      } else if (this.viewMode === "log") {
        contentLines =
          logRows.length > 0
            ? [this.bold("Activity Log:"), ...logRows]
            : [this.bold("Activity Log:"), "  (no output yet)"];
      } else {
        // Split view: recent tool calls on top + scrollable activity log below
        const maxToolPanelRows = Math.max(3, Math.min(6, Math.floor(bodyHeight * 0.4)));
        const recentTools = toolRows.slice(-maxToolPanelRows);
        lines.push(this.bold(truncate(`Tool Calls (${toolRows.length}):`, safeWidth)));
        if (recentTools.length === 0) {
          lines.push(this.style("muted", truncate("  (no tool calls yet)", safeWidth)));
        } else {
          for (const row of recentTools) {
            lines.push(truncate(row, safeWidth));
          }
        }
        lines.push(this.style("muted", truncate("Activity Log:", safeWidth)));

        const logHeight = Math.max(4, bodyHeight - recentTools.length - 3);
        const maxScroll = Math.max(0, logRows.length - logHeight);
        if (this.followTail) {
          this.scrollOffset = maxScroll;
        } else {
          this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
        }

        const visibleLogs = logRows.slice(this.scrollOffset, this.scrollOffset + logHeight);
        if (visibleLogs.length === 0) {
          lines.push(this.style("muted", truncate("  (no output yet)", safeWidth)));
        } else {
          for (const row of visibleLogs) {
            lines.push(truncate(row, safeWidth));
          }
        }
        const pad = Math.max(0, logHeight - Math.max(1, visibleLogs.length));
        for (let i = 0; i < pad; i += 1) {
          lines.push("");
        }
      }

      if (this.viewMode !== "split") {
        const maxScroll = Math.max(0, contentLines.length - bodyHeight);
        if (this.followTail) {
          this.scrollOffset = maxScroll;
        } else {
          this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
        }
        const visible = contentLines.slice(this.scrollOffset, this.scrollOffset + bodyHeight);
        for (const row of visible) {
          lines.push(truncate(row, safeWidth));
        }
        const pad = Math.max(0, bodyHeight - visible.length);
        for (let i = 0; i < pad; i += 1) {
          lines.push("");
        }
      }
    } else {
      for (let i = 0; i < bodyHeight; i += 1) {
        lines.push("");
      }
    }

    // 4. Footer keybindings
    lines.push(divider);
    lines.push(
      this.style(
        "muted",
        truncate(
          "←/→/Tab: switch  1-9: jump  t: view(split/tools/log)  r: role filter  ↑/↓: scroll  f: follow  q/Esc: close",
          safeWidth,
        ),
      ),
    );

    return lines;
  }

  handleInput(data: string): void {
    const workers = this.options.store.listWorkers(this.roleFilter);

    if (data === "q" || data === "Q" || data === "\x1b" || data === "\x03") {
      this.dispose();
      this.options.onClose();
      return;
    }

    if (data === "\t" || data === "\x1b[C" || data === "l") {
      if (workers.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % workers.length;
        this.scrollOffset = 0;
        this.followTail = true;
      }
      this.options.tui?.requestRender?.();
      return;
    }

    if (data === "\x1b[Z" || data === "\x1b[D" || data === "h") {
      if (workers.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + workers.length) % workers.length;
        this.scrollOffset = 0;
        this.followTail = true;
      }
      this.options.tui?.requestRender?.();
      return;
    }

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

    if (data === "\x1b[A" || data === "k") {
      this.followTail = false;
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.options.tui?.requestRender?.();
      return;
    }

    if (data === "\x1b[B" || data === "j") {
      this.followTail = false;
      this.scrollOffset += 1;
      this.options.tui?.requestRender?.();
      return;
    }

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

    if (data === "f" || data === "G") {
      this.followTail = data === "G" ? true : !this.followTail;
      this.options.tui?.requestRender?.();
      return;
    }

    if (data === "r") {
      const order: WatchRoleFilter[] = ["all", "investigators", "validators"];
      this.roleFilter = order[(order.indexOf(this.roleFilter) + 1) % order.length] ?? "all";
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.followTail = true;
      this.options.tui?.requestRender?.();
      return;
    }

    if (data === "t") {
      const order: WatchViewMode[] = ["split", "tools", "log"];
      this.viewMode = order[(order.indexOf(this.viewMode) + 1) % order.length] ?? "split";
      this.scrollOffset = 0;
      this.followTail = true;
      this.options.tui?.requestRender?.();
    }
  }

  invalidate(): void {
    // Stateless render
  }

  dispose(): void {
    this.unsubscribe();
  }
}

/**
 * Compact live widget lines shown above the Pi editor while a review is active,
 * displaying aggregate token usage, tool call counts, and each active worker's current tool.
 */
export function renderLiveReviewWidget(
  store: WorkerWatchStore,
  progress: ReviewProgressSnapshot | null,
  options?: { maxWorkers?: number; maxWidth?: number },
): string[] {
  const maxWorkers = options?.maxWorkers ?? 4;
  const maxWidth = options?.maxWidth ?? 116;
  const now = Date.now();
  const workers = store.listWorkers("all");
  const totalUsage = progress?.usage ?? store.getTotalUsage();
  const totalTools = store.getTotalToolCalls();

  const phase = progress?.phase ?? "starting";
  const done = progress?.completedTasks ?? workers.filter((w) => w.status === "succeeded").length;
  const total = progress?.totalTasks ?? workers.length;
  const secs = progress ? `${(progress.elapsedMs / 1000).toFixed(1)}s` : "0.0s";

  const lines: string[] = [
    truncate(
      `pi-review [${progress?.runId ?? store.runId}] ${phase} ${done}/${total} · ${formatTokenBreakdown(totalUsage)} · ${totalTools} tool call(s) · ${secs}`,
      maxWidth,
    ),
  ];

  // Prioritize running workers first, then most recently updated
  const sorted = [...workers].sort((a, b) => {
    if (a.status === "running" && b.status !== "running") return -1;
    if (b.status === "running" && a.status !== "running") return 1;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });

  for (const w of sorted.slice(0, maxWorkers)) {
    const lastTool = w.toolCalls[w.toolCalls.length - 1];
    const toolLabel = w.activeTool
      ? `▶ ${w.activeTool}(${w.activeToolArgs ?? ""})`
      : lastTool
        ? `${toolStatusIcon(lastTool.status)} ${lastTool.toolName}(${lastTool.argsSummary})`
        : w.status;
    lines.push(
      truncate(
        `  ${statusIcon(w.status)} ${w.taskId}  ${formatTokensCompact(w.usage.totalTokens)} tok · ${w.toolCalls.length}⚙ · ${formatDuration(w, now)}  ${toolLabel}`,
        maxWidth,
      ),
    );
  }

  lines.push(
    truncate(
      `  Tip: /review-watch to switch between workers & inspect tool calls  |  /review-cancel to stop`,
      maxWidth,
    ),
  );

  return lines;
}

/**
 * Plain-text summary for non-TUI modes or headless inspection.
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

  const totalUsage = store.getTotalUsage();
  const totalTools = store.getTotalToolCalls();
  const sections: string[] = [
    `=== pi-review watch [${store.runId}] (${workers.length} worker(s)) ===`,
    `Run totals: ${formatTokenBreakdown(totalUsage)} | ${totalTools} tool call(s)`,
  ];

  for (const w of workers) {
    sections.push(
      `\n${statusIcon(w.status)} ${w.taskId} [${w.role}] status=${w.status} · ${formatTokenBreakdown(w.usage)} · ${w.toolCalls.length} tool call(s) · time=${formatDuration(w)}`,
    );
    if (w.submissionSummary) {
      sections.push(`  result: ${w.submissionSummary}`);
    }
    if (w.toolCalls.length > 0) {
      sections.push(`  tool calls:`);
      for (let i = 0; i < w.toolCalls.length; i += 1) {
        sections.push(`  ${formatToolRow(w.toolCalls[i]!, i)}`);
      }
    }
    const recent = w.logs.slice(-tailLines);
    if (recent.length > 0) {
      sections.push(`  recent log:`);
      for (const entry of recent) {
        sections.push(`    ${formatLogPrefix(entry.kind)}${entry.text}`);
      }
    }
  }

  return sections.join("\n");
}

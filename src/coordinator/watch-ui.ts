import type {
  CoverageReport,
  ReviewPlan,
  ReviewProgressSnapshot,
  TokenUsage,
} from "../contracts/index.js";
import type {
  WatchedWorkerState,
  WatchedWorkerStatus,
  WatchLogKind,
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

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  brightCyan: "\x1b[96m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
  gray: "\x1b[90m",
  bgCyanBlack: "\x1b[46;30;1m",
} as const;

type ColorRole =
  | "accent"
  | "model"
  | "running"
  | "success"
  | "error"
  | "warning"
  | "tool"
  | "muted"
  | "activeTab";

function colorize(
  role: ColorRole,
  text: string,
  theme?: WatchThemeLike,
): string {
  if (!text) return "";
  switch (role) {
    case "accent":
      return theme?.fg ? theme.fg("accent", text) : `${ANSI.brightCyan}${text}${ANSI.reset}`;
    case "model":
      return `${ANSI.magenta}${text}${ANSI.reset}`;
    case "running":
      return `${ANSI.yellow}${text}${ANSI.reset}`;
    case "success":
      return theme?.fg ? theme.fg("success", text) : `${ANSI.green}${text}${ANSI.reset}`;
    case "error":
      return theme?.fg ? theme.fg("error", text) : `${ANSI.red}${text}${ANSI.reset}`;
    case "warning":
      return theme?.fg ? theme.fg("warning", text) : `${ANSI.yellow}${text}${ANSI.reset}`;
    case "tool":
      return `${ANSI.cyan}${text}${ANSI.reset}`;
    case "muted":
      return theme?.fg ? theme.fg("muted", text) : `${ANSI.gray}${text}${ANSI.reset}`;
    case "activeTab":
      return `${ANSI.bgCyanBlack} ${text} ${ANSI.reset}`;
  }
}

function boldText(text: string, theme?: WatchThemeLike): string {
  return theme?.bold ? theme.bold(text) : `${ANSI.bold}${text}${ANSI.reset}`;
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

function coloredStatusIcon(status: WatchedWorkerStatus, theme?: WatchThemeLike): string {
  const icon = statusIcon(status);
  switch (status) {
    case "running":
      return colorize("running", icon, theme);
    case "succeeded":
      return colorize("success", icon, theme);
    case "failed":
    case "invalid_submission":
      return colorize("error", icon, theme);
    case "aborted":
      return colorize("warning", icon, theme);
    default:
      return colorize("muted", icon, theme);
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

function coloredToolStatusIcon(
  status: WatchToolCallRecord["status"],
  theme?: WatchThemeLike,
): string {
  const icon = toolStatusIcon(status);
  if (status === "running") return colorize("running", icon, theme);
  if (status === "ok") return colorize("success", icon, theme);
  return colorize("error", icon, theme);
}

export function formatModelLabel(provider?: string, model?: string): string {
  if (provider && model) return `${provider}/${model}`;
  if (model) return model;
  if (provider) return `${provider}/default`;
  return "default-model";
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

function truncatePlain(line: string, width: number): string {
  if (width <= 0) return "";
  if (line.length <= width) return line;
  if (width <= 3) return line.slice(0, width);
  return `${line.slice(0, width - 1)}…`;
}

/**
 * ANSI-safe truncation: counts only visible characters and appends a reset
 * code if truncation occurred after an ANSI sequence.
 */
function truncateAnsi(line: string, maxVisibleWidth: number): string {
  if (maxVisibleWidth <= 0) return "";
  let visible = 0;
  let i = 0;
  let hasAnsi = false;
  let out = "";

  while (i < line.length) {
    if (line[i] === "\x1b" && line[i + 1] === "[") {
      const mIdx = line.indexOf("m", i + 2);
      if (mIdx !== -1) {
        out += line.slice(i, mIdx + 1);
        hasAnsi = true;
        i = mIdx + 1;
        continue;
      }
    }
    if (visible >= maxVisibleWidth - 1) {
      // Check if there are any remaining visible chars beyond this one
      const restPlain = line.slice(i).replace(/\x1b\[[0-9;]*m/g, "");
      if (restPlain.length > 1) {
        out += "…";
        if (hasAnsi) out += ANSI.reset;
        return out;
      }
    }
    out += line[i];
    visible += 1;
    i += 1;
  }
  return out;
}

function formatLogPrefix(kind: WatchLogKind): string {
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

function colorLogLine(
  kind: WatchLogKind,
  text: string,
  width: number,
  theme?: WatchThemeLike,
): string {
  const plain = truncatePlain(`${formatLogPrefix(kind)}${text}`, width);
  switch (kind) {
    case "tool_start":
      return colorize("tool", plain, theme);
    case "tool_end":
    case "submission":
      return colorize("success", plain, theme);
    case "error":
    case "stderr":
      return colorize("error", plain, theme);
    case "thinking":
    case "lifecycle":
      return colorize("muted", plain, theme);
    default:
      return plain;
  }
}

function formatToolRowPlain(tc: WatchToolCallRecord, idx: number, now = Date.now()): string {
  const num = String(idx + 1).padStart(2, " ");
  const icon = toolStatusIcon(tc.status);
  const dur = formatToolDuration(tc, now);
  const args = tc.argsSummary ? `(${tc.argsSummary})` : "()";
  return `  ${num}. ${icon} ${tc.toolName}${args}${dur ? `  [${dur}]` : ""}`;
}

function formatToolRowColored(
  tc: WatchToolCallRecord,
  idx: number,
  width: number,
  now = Date.now(),
  theme?: WatchThemeLike,
): string {
  const num = colorize("muted", `${String(idx + 1).padStart(2, " ")}.`, theme);
  const icon = coloredToolStatusIcon(tc.status, theme);
  const name = colorize("tool", tc.toolName, theme);
  const args = tc.argsSummary ? `(${tc.argsSummary})` : "()";
  const dur = formatToolDuration(tc, now);
  const durPart = dur ? `  ${colorize("muted", `[${dur}]`, theme)}` : "";
  return truncateAnsi(`  ${num} ${icon} ${name}${args}${durPart}`, width);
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

  private viewportHeight(): number {
    const termRows = this.options.tui?.terminal?.rows ?? 34;
    return Math.max(10, Math.min(28, termRows - 11));
  }

  render(width: number): string[] {
    const safeWidth = Math.max(48, width);
    const theme = this.options.theme;
    const divider = colorize("muted", "─".repeat(Math.min(safeWidth, 120)), theme);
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

    // 1. Colored Run header + aggregate token & tool telemetry
    const runModel = formatModelLabel(
      this.options.store.defaultProvider,
      this.options.store.defaultModel,
    );
    const countsParts = [
      colorize("running", `● ${runningCount} active`, theme),
      colorize("success", `✓ ${doneCount} done`, theme),
    ];
    if (failedCount > 0) {
      countsParts.push(colorize("error", `✗ ${failedCount} fail`, theme));
    }

    const title = boldText(colorize("accent", `pi-review watch [${this.options.store.runId}]`, theme), theme);
    const flags = colorize(
      "muted",
      `view:${this.viewMode}  filter:${this.roleFilter}  follow:${this.followTail ? "ON" : "OFF"}`,
      theme,
    );
    lines.push(truncateAnsi(`${title}  ${countsParts.join(" · ")}  |  ${flags}`, safeWidth));

    const totalsLine = `${colorize("model", `Model: ${runModel}`, theme)}  |  Run totals: ${colorize("accent", formatTokenBreakdown(totalUsage), theme)}  |  ${colorize("tool", `${totalTools} tool call(s)`, theme)}`;
    lines.push(truncateAnsi(totalsLine, safeWidth));
    lines.push(divider);

    // 2. Worker tab strip with active highlight + colored status & badges
    if (workers.length === 0) {
      lines.push(
        colorize(
          "muted",
          truncatePlain(
            `No workers match filter "${this.roleFilter}" yet. Waiting for review tasks to start...`,
            safeWidth,
          ),
          theme,
        ),
      );
    } else {
      const tabs = workers.map((w, idx) => {
        const tok = formatTokensCompact(w.usage.totalTokens);
        const plainLabel = `${idx + 1}:${statusIcon(w.status)} ${w.taskId} (${tok}·${w.toolCalls.length}⚙)`;
        if (idx === this.selectedIndex) {
          return colorize("activeTab", plainLabel, theme);
        }
        return ` ${idx + 1}:${coloredStatusIcon(w.status, theme)} ${w.taskId} ${colorize("muted", `(${tok}·${w.toolCalls.length}⚙)`, theme)} `;
      });
      lines.push(truncateAnsi(tabs.join(" "), safeWidth));
    }

    lines.push(divider);

    // 3. Selected worker telemetry card + tool calls / log viewport
    const bodyHeight = this.viewportHeight();

    if (selected) {
      const workerModel = formatModelLabel(
        selected.provider ?? this.options.store.defaultProvider,
        selected.model ?? this.options.store.defaultModel,
      );
      const activeBadge = selected.activeTool
        ? `  |  active: ${colorize("running", `▶ ${selected.activeTool}(${selected.activeToolArgs ?? ""})`, theme)}`
        : "";
      const cardLine1 = `${coloredStatusIcon(selected.status, theme)} ${boldText(selected.taskId, theme)}  ${colorize("muted", `[${selected.role}]`, theme)}  ${colorize("model", `model:${workerModel}`, theme)}  status:${selected.status}  time:${formatDuration(selected, now)}${activeBadge}`;
      const cardLine2 = `Tokens: ${colorize("accent", formatTokenBreakdown(selected.usage), theme)}  |  Tools: ${colorize("tool", `${selected.toolCalls.length} call(s)`, theme)}${selected.candidateId ? `  |  candidate:${selected.candidateId}` : ""}`;

      lines.push(truncateAnsi(cardLine1, safeWidth));
      lines.push(truncateAnsi(cardLine2, safeWidth));

      if (selected.scopes.length > 0) {
        lines.push(
          colorize("muted", truncatePlain(`Scopes: ${selected.scopes.join(", ")}`, safeWidth), theme),
        );
      }
      if (selected.submissionSummary) {
        lines.push(
          colorize("success", truncatePlain(`Result: ${selected.submissionSummary}`, safeWidth), theme),
        );
      }

      const toolRows = selected.toolCalls.map((tc, i) =>
        formatToolRowColored(tc, i, safeWidth, now, theme),
      );
      const logRows = selected.logs.map((entry) =>
        colorLogLine(entry.kind, entry.text, safeWidth, theme),
      );

      let contentLines: string[] = [];

      if (this.viewMode === "tools") {
        contentLines =
          toolRows.length > 0
            ? [boldText(colorize("tool", `Tool Calls (${toolRows.length}):`, theme), theme), ...toolRows]
            : [boldText(colorize("tool", "Tool Calls (0):", theme), theme), colorize("muted", "  (no tool calls yet)", theme)];
      } else if (this.viewMode === "log") {
        contentLines =
          logRows.length > 0
            ? [boldText("Activity Log:", theme), ...logRows]
            : [boldText("Activity Log:", theme), colorize("muted", "  (no output yet)", theme)];
      } else {
        const maxToolPanelRows = Math.max(3, Math.min(6, Math.floor(bodyHeight * 0.4)));
        const recentTools = toolRows.slice(-maxToolPanelRows);
        lines.push(boldText(colorize("tool", `Tool Calls (${toolRows.length}):`, theme), theme));
        if (recentTools.length === 0) {
          lines.push(colorize("muted", "  (no tool calls yet)", theme));
        } else {
          for (const row of recentTools) {
            lines.push(row);
          }
        }
        lines.push(boldText(colorize("muted", "Activity Log:", theme), theme));

        const logHeight = Math.max(4, bodyHeight - recentTools.length - 3);
        const maxScroll = Math.max(0, logRows.length - logHeight);
        if (this.followTail) {
          this.scrollOffset = maxScroll;
        } else {
          this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));
        }

        const visibleLogs = logRows.slice(this.scrollOffset, this.scrollOffset + logHeight);
        if (visibleLogs.length === 0) {
          lines.push(colorize("muted", "  (no output yet)", theme));
        } else {
          for (const row of visibleLogs) {
            lines.push(row);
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
          lines.push(row);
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
      colorize(
        "muted",
        truncatePlain(
          "←/→/Tab: switch  1-9: jump  t: view(split/tools/log)  r: role filter  ↑/↓: scroll  f: follow  q/Esc: close",
          safeWidth,
        ),
        theme,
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
 * Colored live widget lines shown above the Pi editor while a review is active,
 * displaying the active model, aggregate token usage, tool call counts, and each active worker.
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
  const done =
    progress?.completedTasks ?? workers.filter((w) => w.status === "succeeded").length;
  const total = progress?.totalTasks ?? workers.length;
  const secs = progress ? `${(progress.elapsedMs / 1000).toFixed(1)}s` : "0.0s";
  const modelLabel = formatModelLabel(store.defaultProvider, store.defaultModel);

  const lines: string[] = [
    truncateAnsi(
      `${boldText(colorize("accent", `pi-review [${progress?.runId ?? store.runId}]`))} ${colorize("running", `${phase} ${done}/${total}`)} · ${colorize("model", modelLabel)} · ${colorize("muted", secs)}`,
      maxWidth,
    ),
    truncateAnsi(
      `  ${colorize("accent", formatTokenBreakdown(totalUsage))} · ${colorize("tool", `${totalTools} tool call(s)`)}`,
      maxWidth,
    ),
  ];

  const sorted = [...workers].sort((a, b) => {
    if (a.status === "running" && b.status !== "running") return -1;
    if (b.status === "running" && a.status !== "running") return 1;
    return (b.startedAt ?? 0) - (a.startedAt ?? 0);
  });

  for (const w of sorted.slice(0, maxWorkers)) {
    const lastTool = w.toolCalls[w.toolCalls.length - 1];
    const toolLabel = w.activeTool
      ? colorize("running", `▶ ${w.activeTool}(${w.activeToolArgs ?? ""})`)
      : lastTool
        ? colorize(
            lastTool.status === "error" ? "error" : "tool",
            `${toolStatusIcon(lastTool.status)} ${lastTool.toolName}(${lastTool.argsSummary})`,
          )
        : colorize("muted", w.status);
    lines.push(
      truncateAnsi(
        `  ${coloredStatusIcon(w.status)} ${boldText(w.taskId)}  ${colorize("accent", `${formatTokensCompact(w.usage.totalTokens)} tok`)} · ${colorize("tool", `${w.toolCalls.length}⚙`)} · ${colorize("muted", formatDuration(w, now))}  ${toolLabel}`,
        maxWidth,
      ),
    );
  }

  lines.push(
    colorize(
      "muted",
      truncatePlain(
        "  Tip: /review-watch to switch between workers & inspect tool calls  |  /review-cancel to stop",
        maxWidth,
      ),
    ),
  );

  return lines;
}

/**
 * Formats a concise human-readable plan preview shown to the user before spinning up agents.
 */
export function formatPlanPreviewSummary(params: {
  targetLabel: string;
  modelLabel: string;
  concurrency: number;
  coverage: CoverageReport;
  plan: ReviewPlan;
  localEditsExcluded?: boolean;
}): string {
  const { targetLabel, modelLabel, concurrency, coverage, plan } = params;
  const cleanTarget = targetLabel.replace(/^\((.*)\)$/, "$1");
  const lines: string[] = [
    `Review Plan (${cleanTarget})`,
    `Model: ${modelLabel} | Max parallel workers: ${concurrency}`,
    `Files: ${coverage.counts.eligible} eligible, ${coverage.counts.excluded} excluded, ${coverage.counts.unsupported} unsupported`,
  ];
  if (params.localEditsExcluded) {
    lines.push("Note: uncommitted local edits are excluded in --base mode.");
  }
  lines.push(`\nPlanned investigators (${plan.tasks.length}):`);
  for (let i = 0; i < plan.tasks.length; i += 1) {
    const t = plan.tasks[i]!;
    const scopesPreview =
      t.scopes.length <= 3
        ? t.scopes.join(", ")
        : `${t.scopes.slice(0, 3).join(", ")} (+${t.scopes.length - 3} more)`;
    lines.push(`  ${i + 1}. ${t.taskId} [${t.lens}] -> ${modelLabel} (${scopesPreview})`);
  }
  if (plan.overflow.droppedTasks.length > 0) {
    lines.push(
      `Overflow: ${plan.overflow.droppedTasks.length} task(s) beyond pilot limit (${plan.overflow.uncoveredEligibleFiles.length} uncovered file(s)).`,
    );
  }
  lines.push(
    `Validation: 2 isolated validators per unique finding (+1 tie-breaker if they disagree), using ${modelLabel}.`,
  );
  return lines.join("\n");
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
  const runModel = formatModelLabel(store.defaultProvider, store.defaultModel);
  const sections: string[] = [
    `=== pi-review watch [${store.runId}] (${workers.length} worker(s)) ===`,
    `Model: ${runModel} | Run totals: ${formatTokenBreakdown(totalUsage)} | ${totalTools} tool call(s)`,
  ];

  for (const w of workers) {
    const workerModel = formatModelLabel(
      w.provider ?? store.defaultProvider,
      w.model ?? store.defaultModel,
    );
    sections.push(
      `\n${statusIcon(w.status)} ${w.taskId} [${w.role}] model=${workerModel} status=${w.status} · ${formatTokenBreakdown(w.usage)} · ${w.toolCalls.length} tool call(s) · time=${formatDuration(w)}`,
    );
    if (w.submissionSummary) {
      sections.push(`  result: ${w.submissionSummary}`);
    }
    if (w.toolCalls.length > 0) {
      sections.push(`  tool calls:`);
      for (let i = 0; i < w.toolCalls.length; i += 1) {
        sections.push(`  ${formatToolRowPlain(w.toolCalls[i]!, i)}`);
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

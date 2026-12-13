import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ReviewReportSchema,
  RunManifestSchema,
  type ReviewProgressSnapshot,
  type ReviewReport,
  type ReviewTarget,
  type RunManifest,
} from "../contracts/index.js";
import { PiWorkerAdapter } from "../executors/local/pi-worker-adapter.js";
import {
  resumeLocalReview,
  reverifyLocalReview,
} from "../executors/local/resume.js";
import {
  previewLocalReviewPlan,
  runLocalReview,
  type LocalReviewRunOutcome,
} from "../executors/local/runner.js";
import type { WorkerProcessAdapter } from "../executors/local/types.js";
import {
  loadWatchStoreFromRunDir,
  WorkerWatchStore,
} from "../executors/local/worker-watch.js";
import {
  exportRunArtifacts,
  renderFindingDetail,
  renderTerminalSummary,
  type ExportFormat,
} from "../reporters/index.js";
import {
  formatModelLabel,
  formatPlanPreviewSummary,
  renderLiveReviewWidget,
  renderWatchTextSummary,
  ReviewWatchComponent,
} from "./watch-ui.js";

interface ActiveRunState {
  controller: AbortController;
  progress: ReviewProgressSnapshot | null;
  watchStore: WorkerWatchStore;
  promise: Promise<void>;
}

export interface ParsedReviewArgs {
  target?: ReviewTarget;
  baseRef?: string;
  model?: string;
  provider?: string;
  maxConcurrency?: number;
  useNono?: boolean;
  outputDir?: string;
  yes?: boolean;
  error?: string;
}

export function parseReviewCommandArgs(rawArgs: string): ParsedReviewArgs {
  const tokens = rawArgs.trim().length > 0 ? rawArgs.trim().split(/\s+/) : [];
  const parsed: ParsedReviewArgs = {};
  let staged = false;
  let baseRef: string | undefined;
  let commitRev: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--staged") {
      staged = true;
    } else if (token === "--base") {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { error: "Missing value for --base" };
      }
      baseRef = val;
      i += 1;
    } else if (token === "--commit") {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { error: "Missing value for --commit" };
      }
      commitRev = val;
      i += 1;
    } else if (token === "--model") {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { error: "Missing value for --model" };
      }
      parsed.model = val;
      i += 1;
    } else if (token === "--provider") {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { error: "Missing value for --provider" };
      }
      parsed.provider = val;
      i += 1;
    } else if (token === "--concurrency") {
      const val = tokens[i + 1];
      const n = val ? Number.parseInt(val, 10) : Number.NaN;
      if (!Number.isInteger(n) || n < 1 || n > 16) {
        return { error: "Invalid --concurrency value (expected integer 1..16)" };
      }
      parsed.maxConcurrency = n;
      i += 1;
    } else if (token === "--output-dir") {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { error: "Missing value for --output-dir" };
      }
      parsed.outputDir = val;
      i += 1;
    } else if (token === "--use-nono") {
      parsed.useNono = true;
    } else if (token === "--yes" || token === "-y") {
      parsed.yes = true;
    } else {
      return { error: `Unknown argument: ${token}` };
    }
  }

  const targetFlagsCount =
    (staged ? 1 : 0) + (baseRef ? 1 : 0) + (commitRev ? 1 : 0);
  if (targetFlagsCount > 1) {
    return {
      error:
        "Incompatible target flags: specify at most one of --staged, --base <ref>, or --commit <rev>.",
    };
  }

  if (staged) {
    parsed.target = { kind: "staged" };
  } else if (baseRef) {
    parsed.target = { kind: "base", baseRef };
    parsed.baseRef = baseRef;
  } else if (commitRev) {
    parsed.target = { kind: "commit", rev: commitRev };
  } else {
    parsed.target = { kind: "working" };
  }

  return parsed;
}

export interface SavedRunSummary {
  runId: string;
  runDir: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  acceptedComments: number;
  candidates: number;
  parentRunId?: string;
  runKind?: string;
}

function resolveOutputRoot(cwd: string, outputDir?: string): string {
  if (!outputDir) {
    return path.join(cwd, ".review", "runs");
  }
  return path.isAbsolute(outputDir) ? outputDir : path.resolve(cwd, outputDir);
}

export async function listSavedRuns(outputRoot: string): Promise<SavedRunSummary[]> {
  let entries: string[];
  try {
    entries = await readdir(outputRoot);
  } catch {
    return [];
  }

  const summaries: SavedRunSummary[] = [];
  for (const entry of entries) {
    const runDir = path.join(outputRoot, entry);
    let manifest: RunManifest | null = null;
    let report: ReviewReport | null = null;

    try {
      const rawManifest = await readFile(path.join(runDir, "manifest.json"), "utf8");
      manifest = RunManifestSchema.parse(JSON.parse(rawManifest));
    } catch {
      // Optional if only review.json exists
    }

    try {
      const rawReport = await readFile(path.join(runDir, "review.json"), "utf8");
      report = ReviewReportSchema.parse(JSON.parse(rawReport));
    } catch {
      // Optional if run is still running or incomplete without report
    }

    if (!manifest && !report) continue;

    summaries.push({
      runId: manifest?.runId ?? report!.runId,
      runDir,
      status: report?.status ?? manifest!.status,
      startedAt: manifest?.startedAt ?? report!.timing.startedAt,
      finishedAt: manifest?.finishedAt ?? report?.timing.finishedAt,
      acceptedComments: report?.comments.length ?? 0,
      candidates: report?.candidates.length ?? 0,
      parentRunId: manifest?.parentRunId,
      runKind: manifest?.runKind,
    });
  }

  summaries.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return summaries;
}

function updateLiveWidget(
  ctx: ExtensionContext,
  state: ActiveRunState | null,
): void {
  const ui = ctx.ui as ExtensionContext["ui"] & {
    setWidget?: (id: string, lines: string[] | undefined) => void;
  };
  if (typeof ui.setWidget !== "function") return;
  if (!state) {
    ui.setWidget("pi-review", undefined);
    return;
  }
  ui.setWidget("pi-review", renderLiveReviewWidget(state.watchStore, state.progress));
}

function formatProgressLine(
  p: ReviewProgressSnapshot,
  modelLabel?: string,
): string {
  const secs = (p.elapsedMs / 1000).toFixed(1);
  const roles = p.activeRoles.length > 0 ? p.activeRoles.join(",") : "idle";
  const errSuffix = p.errors.length > 0 ? ` | errors:${p.errors.length}` : "";
  const modelPart = modelLabel ? ` [${modelLabel}]` : "";
  return `review[${p.runId}]${modelPart} ${p.phase} ${p.completedTasks}/${p.totalTasks} active:${p.activeCount}(${roles}) tokens:${p.usage.totalTokens} ${secs}s${errSuffix}`;
}

function parseSimpleFlags(rawArgs: string): {
  positionals: string[];
  flags: Map<string, string | boolean>;
  error?: string;
} {
  const tokens = rawArgs.trim().length > 0 ? rawArgs.trim().split(/\s+/) : [];
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  const booleanFlags = new Set(["--use-nono"]);
  const valueFlags = new Set([
    "--run",
    "--format",
    "--output-dir",
    "--model",
    "--provider",
    "--concurrency",
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (booleanFlags.has(token)) {
      flags.set(token, true);
    } else if (valueFlags.has(token)) {
      const val = tokens[i + 1];
      if (!val || val.startsWith("--")) {
        return { positionals, flags, error: `Missing value for ${token}` };
      }
      flags.set(token, val);
      i += 1;
    } else if (token.startsWith("--")) {
      return { positionals, flags, error: `Unknown flag: ${token}` };
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

export interface CoordinatorExtensionOptions {
  createAdapter?: (params: {
    model?: string;
    provider?: string;
    useNono: boolean;
  }) => WorkerProcessAdapter;
}

export function createReviewCoordinatorExtension(
  extOptions?: CoordinatorExtensionOptions,
): (pi: ExtensionAPI) => void {
  const makeAdapter =
    extOptions?.createAdapter ??
    ((params: { model?: string; provider?: string; useNono: boolean }) =>
      new PiWorkerAdapter({
        model: params.model,
        provider: params.provider,
        useNono: params.useNono,
      }));

  return function reviewCoordinatorExtension(pi: ExtensionAPI): void {
    let activeRun: ActiveRunState | null = null;
    let lastOutcome: LocalReviewRunOutcome | null = null;
    let lastWatchStore: WorkerWatchStore | null = null;

    pi.on("session_shutdown", async () => {
      if (activeRun) {
        activeRun.controller.abort();
        await activeRun.promise.catch(() => undefined);
        activeRun = null;
      }
    });

    pi.registerCommand("review", {
      description:
        "Run local multi-agent code review ([--staged | --base <ref> | --commit <rev>] [--model <id>] [--concurrency <n>] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        if (activeRun) {
          ctx.ui.notify(
            "A review run is already active in this session. Use /review-status or /review-cancel.",
            "warning",
          );
          return;
        }

        const parsed = parseReviewCommandArgs(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review arguments: ${parsed.error}`, "error");
          return;
        }

        const controller = new AbortController();
        let effectiveProvider =
          parsed.provider ??
          process.env.PI_REVIEW_PROVIDER ??
          ctx.model?.provider ??
          "openai-codex";
        let effectiveModel =
          parsed.model ?? process.env.PI_REVIEW_MODEL ?? ctx.model?.id;
        const outputRoot = parsed.outputDir
          ? resolveOutputRoot(ctx.cwd, parsed.outputDir)
          : undefined;
        const maxConcurrency = parsed.maxConcurrency ?? 4;

        const targetLabel =
          parsed.target?.kind === "base"
            ? `against ${parsed.target.baseRef}`
            : parsed.target?.kind === "staged"
              ? "(staged index)"
              : parsed.target?.kind === "commit"
                ? `for commit ${parsed.target.rev}`
                : "(working tree)";

        // Before spinning up any agents in interactive Pi UI, compute the deterministic plan
        // (0 model calls) and ask the user to confirm the planned agents & model.
        if (
          ctx.hasUI &&
          !parsed.yes &&
          typeof ctx.ui.select === "function"
        ) {
          ctx.ui.setStatus("pi-review", "review: planning agents...");
          let preview;
          try {
            preview = await previewLocalReviewPlan({
              repoRoot: ctx.cwd,
              target: parsed.target,
            });
          } catch (err: unknown) {
            ctx.ui.setStatus("pi-review", undefined);
            const message = err instanceof Error ? err.message : String(err);
            ctx.ui.notify(`Could not plan review: ${message}`, "error");
            return;
          }
          ctx.ui.setStatus("pi-review", undefined);

          if (preview.plan.tasks.length === 0) {
            ctx.ui.notify(
              `No eligible changes to review ${targetLabel} (${preview.coverage.counts.excluded} excluded, ${preview.coverage.counts.unsupported} unsupported).`,
              "info",
            );
            return;
          }

          let confirmed = false;
          while (!confirmed) {
            const currentModelLabel = formatModelLabel(
              effectiveProvider,
              effectiveModel,
            );
            ctx.ui.notify(
              formatPlanPreviewSummary({
                targetLabel,
                modelLabel: currentModelLabel,
                concurrency: maxConcurrency,
                coverage: preview.coverage,
                plan: preview.plan,
                localEditsExcluded: preview.localEditsExcluded,
              }),
              "info",
            );

            const startOpt = `Start ${preview.plan.tasks.length} investigator(s) with ${currentModelLabel}`;
            const changeOpt = `Change provider/model (currently ${currentModelLabel})`;
            const cancelOpt = "Cancel";

            const choice = await ctx.ui.select(
              `Launch ${preview.plan.tasks.length} planned review agent(s) with ${currentModelLabel}?`,
              [startOpt, changeOpt, cancelOpt],
            );

            if (!choice || choice === cancelOpt) {
              ctx.ui.notify("Review canceled before launching any agents.", "info");
              return;
            }
            if (choice === changeOpt) {
              if (typeof ctx.ui.input === "function") {
                const entered = await ctx.ui.input(
                  "Enter provider/model (e.g. openai-codex/gpt-5.6-luna or xai/grok-4):",
                  currentModelLabel,
                );
                if (entered && entered.trim().length > 0) {
                  const trimmed = entered.trim();
                  const slashIdx = trimmed.indexOf("/");
                  if (slashIdx > 0) {
                    effectiveProvider = trimmed.slice(0, slashIdx);
                    effectiveModel = trimmed.slice(slashIdx + 1);
                  } else {
                    effectiveModel = trimmed;
                  }
                }
              }
              continue;
            }
            confirmed = true;
          }
        }

        const adapter = makeAdapter({
          model: effectiveModel,
          provider: effectiveProvider,
          useNono: parsed.useNono ?? false,
        });

        const watchStore = new WorkerWatchStore("active", {
          provider: effectiveProvider,
          model: effectiveModel,
        });
        const runModelLabel = formatModelLabel(effectiveProvider, effectiveModel);
        const state: ActiveRunState = {
          controller,
          progress: null,
          watchStore,
          promise: Promise.resolve(),
        };
        activeRun = state;
        lastWatchStore = watchStore;

        ctx.ui.setStatus("pi-review", `review [${runModelLabel}]: starting...`);
        updateLiveWidget(ctx, state);
        ctx.ui.notify(
          `Started local code review ${targetLabel} with ${runModelLabel}. Parent session remains interactive (use /review-watch to inspect live investigators & validators).`,
          "info",
        );

        state.promise = runLocalReview({
          repoRoot: ctx.cwd,
          outputRoot,
          target: parsed.target,
          versions: {
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          },
          maxConcurrency,
          adapter,
          signal: controller.signal,
          onProgress: (progress) => {
            state.progress = progress;
            ctx.ui.setStatus("pi-review", formatProgressLine(progress, runModelLabel));
            updateLiveWidget(ctx, state);
          },
          onWorkerEvent: (ev) => {
            state.watchStore.handleEvent(ev);
            updateLiveWidget(ctx, state);
          },
        })
          .then((outcome) => {
            lastOutcome = outcome;
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            ctx.ui.notify(
              renderTerminalSummary({
                report: outcome.report,
                coverage: outcome.coverage,
                plan: outcome.plan,
                reportPath: outcome.reportPath,
                markdownPath: outcome.markdownPath,
                htmlPath: outcome.htmlPath,
              }),
              outcome.report.status === "complete" ? "info" : "warning",
            );
          })
          .catch((err: unknown) => {
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            const message = err instanceof Error ? err.message : String(err);
            ctx.ui.notify(`Review failed: ${message}`, "error");
          })
          .finally(() => {
            if (activeRun === state) {
              activeRun = null;
            }
          });
      },
    });

    pi.registerCommand("review-status", {
      description: "Show status of the active or most recent local code review run",
      handler: async (_args: string, ctx: ExtensionContext) => {
        if (activeRun?.progress) {
          ctx.ui.notify(formatProgressLine(activeRun.progress), "info");
          return;
        }
        if (activeRun) {
          ctx.ui.notify("Review run is initializing...", "info");
          return;
        }
        if (lastOutcome) {
          ctx.ui.notify(
            renderTerminalSummary({
              report: lastOutcome.report,
              coverage: lastOutcome.coverage,
              plan: lastOutcome.plan,
              parentRunId: lastOutcome.manifest.parentRunId,
              reportPath: lastOutcome.reportPath,
              markdownPath: lastOutcome.markdownPath,
              htmlPath: lastOutcome.htmlPath,
            }),
            "info",
          );
          return;
        }
        ctx.ui.notify("No active or completed review run in this session.", "info");
      },
    });

    pi.registerCommand("review-cancel", {
      description: "Cancel the currently active local code review run",
      handler: async (_args: string, ctx: ExtensionContext) => {
        if (!activeRun) {
          ctx.ui.notify("No active review run to cancel.", "info");
          return;
        }
        activeRun.controller.abort();
        ctx.ui.notify("Cancellation requested for active review run.", "warning");
      },
    });

    pi.registerCommand("review-list", {
      description: "List saved local code review runs ([--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-list arguments: ${parsed.error}`, "error");
          return;
        }
        const outputDir = parsed.flags.get("--output-dir");
        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );
        const runs = await listSavedRuns(outputRoot);
        if (runs.length === 0) {
          ctx.ui.notify(`No saved review runs found in ${outputRoot}.`, "info");
          return;
        }

        const lines = [
          `Saved review runs (${runs.length}) in ${outputRoot}:`,
          ...runs.map((r) => {
            const linked = r.parentRunId ? ` [reverify of ${r.parentRunId}]` : "";
            return `- ${r.runId} | status=${r.status} | findings=${r.acceptedComments} (${r.candidates} candidates) | ${r.startedAt}${linked}`;
          }),
        ];
        ctx.ui.notify(lines.join("\n"), "info");
      },
    });

    pi.registerCommand("review-show", {
      description:
        "Show full finding details and copyable fix prompt (<findingId> [--run <runId>] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-show arguments: ${parsed.error}`, "error");
          return;
        }
        const findingId = parsed.positionals[0];
        if (!findingId) {
          ctx.ui.notify(
            "Usage: /review-show <findingId> [--run <runId>] [--output-dir <path>]",
            "error",
          );
          return;
        }

        const outputDir = parsed.flags.get("--output-dir");
        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );
        const requestedRunId = parsed.flags.get("--run");

        let targetRunDir: string | null = null;
        let targetRunId: string | null = null;

        if (typeof requestedRunId === "string") {
          targetRunId = requestedRunId;
          targetRunDir = path.join(outputRoot, requestedRunId);
        } else if (
          !outputDir &&
          lastOutcome &&
          path.dirname(lastOutcome.runDir) === outputRoot
        ) {
          targetRunId = lastOutcome.runId;
          targetRunDir = lastOutcome.runDir;
        } else {
          const runs = await listSavedRuns(outputRoot);
          if (runs.length > 0) {
            targetRunId = runs[0]!.runId;
            targetRunDir = runs[0]!.runDir;
          }
        }

        if (!targetRunDir || !targetRunId) {
          ctx.ui.notify(
            `No saved review runs found in ${outputRoot}. Run /review first or pass --run <runId>.`,
            "error",
          );
          return;
        }

        let report: ReviewReport;
        try {
          const raw = await readFile(path.join(targetRunDir, "review.json"), "utf8");
          report = ReviewReportSchema.parse(JSON.parse(raw));
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          ctx.ui.notify(
            `Could not load review.json for run ${targetRunId}: ${detail}`,
            "error",
          );
          return;
        }

        const rendered = renderFindingDetail({ report, findingId });
        if (!rendered) {
          const available = [
            ...report.comments.map((c) => c.id),
            ...report.preExisting.map((p) => p.id),
          ];
          const availText =
            available.length > 0 ? available.join(", ") : "(none)";
          ctx.ui.notify(
            `Finding "${findingId}" not found in run ${report.runId}. Available IDs in this run: ${availText}`,
            "warning",
          );
          return;
        }

        ctx.ui.notify(rendered, "info");
      },
    });

    pi.registerCommand("review-export", {
      description:
        "Re-render review.md and/or review.html from saved review.json with zero model calls (--run <runId> [--format md|html|all] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-export arguments: ${parsed.error}`, "error");
          return;
        }

        const runFlag = parsed.flags.get("--run");
        const runId =
          typeof runFlag === "string" ? runFlag : parsed.positionals[0];
        if (!runId) {
          ctx.ui.notify(
            "Usage: /review-export --run <runId> [--format md|html|all] [--output-dir <path>]",
            "error",
          );
          return;
        }

        const formatRaw = parsed.flags.get("--format");
        let format: ExportFormat = "all";
        if (typeof formatRaw === "string") {
          if (formatRaw !== "md" && formatRaw !== "html" && formatRaw !== "all") {
            ctx.ui.notify(
              `Invalid --format "${formatRaw}" (expected md, html, or all).`,
              "error",
            );
            return;
          }
          format = formatRaw;
        }

        const outputDir = parsed.flags.get("--output-dir");
        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );
        const runDir = path.join(outputRoot, runId);

        try {
          const exported = await exportRunArtifacts(runDir, { format });
          const files = [exported.markdownPath, exported.htmlPath].filter(
            (p): p is string => Boolean(p),
          );
          ctx.ui.notify(
            `Exported artifacts for ${exported.runId} (0 model calls): ${files.join(", ")}`,
            "info",
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          ctx.ui.notify(`Export failed: ${message}`, "error");
        }
      },
    });

    pi.registerCommand("review-resume", {
      description:
        "Resume an incomplete or canceled review run (<runId> [--concurrency <n>] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        if (activeRun) {
          ctx.ui.notify(
            "A review run is already active in this session. Use /review-status or /review-cancel.",
            "warning",
          );
          return;
        }

        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-resume arguments: ${parsed.error}`, "error");
          return;
        }

        const runFlag = parsed.flags.get("--run");
        const runId =
          typeof runFlag === "string" ? runFlag : parsed.positionals[0];
        if (!runId) {
          ctx.ui.notify(
            "Usage: /review-resume <runId> [--concurrency <n>] [--output-dir <path>]",
            "error",
          );
          return;
        }

        const concurrencyRaw = parsed.flags.get("--concurrency");
        let maxConcurrency: number | undefined;
        if (typeof concurrencyRaw === "string") {
          const n = Number.parseInt(concurrencyRaw, 10);
          if (!Number.isInteger(n) || n < 1 || n > 16) {
            ctx.ui.notify(
              "Invalid --concurrency value (expected integer 1..16).",
              "error",
            );
            return;
          }
          maxConcurrency = n;
        }

        const outputDir = parsed.flags.get("--output-dir");
        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );
        const runDir = path.join(outputRoot, runId);

        const modelFlag = parsed.flags.get("--model");
        const providerFlag = parsed.flags.get("--provider");
        const effectiveProvider =
          typeof providerFlag === "string"
            ? providerFlag
            : process.env.PI_REVIEW_PROVIDER ?? ctx.model?.provider;
        const effectiveModel =
          typeof modelFlag === "string"
            ? modelFlag
            : process.env.PI_REVIEW_MODEL ?? ctx.model?.id;

        const adapter = makeAdapter({
          model: effectiveModel,
          provider: effectiveProvider ?? "openai-codex",
          useNono: parsed.flags.get("--use-nono") === true,
        });

        const controller = new AbortController();
        const watchStore = new WorkerWatchStore(runId, {
          provider: typeof providerFlag === "string" ? providerFlag : undefined,
          model: typeof modelFlag === "string" ? modelFlag : undefined,
        });
        const runModelLabel = formatModelLabel(
          typeof providerFlag === "string" ? providerFlag : undefined,
          typeof modelFlag === "string" ? modelFlag : undefined,
        );
        const state: ActiveRunState = {
          controller,
          progress: null,
          watchStore,
          promise: Promise.resolve(),
        };
        activeRun = state;
        lastWatchStore = watchStore;

        ctx.ui.setStatus("pi-review", `review[${runId}]: resuming...`);
        updateLiveWidget(ctx, state);
        ctx.ui.notify(
          `Resuming review run ${runId}. Parent session remains interactive (use /review-watch to inspect live workers).`,
          "info",
        );

        state.promise = resumeLocalReview({
          runDir,
          adapter,
          maxConcurrency,
          versions:
            typeof modelFlag === "string" || typeof providerFlag === "string"
              ? {
                  ...(typeof modelFlag === "string" ? { model: modelFlag } : {}),
                  ...(typeof providerFlag === "string"
                    ? { provider: providerFlag }
                    : {}),
                }
              : undefined,
          signal: controller.signal,
          onProgress: (progress) => {
            state.progress = progress;
            ctx.ui.setStatus("pi-review", formatProgressLine(progress, runModelLabel));
            updateLiveWidget(ctx, state);
          },
          onWorkerEvent: (ev) => {
            state.watchStore.handleEvent(ev);
            updateLiveWidget(ctx, state);
          },
        })
          .then((outcome) => {
            lastOutcome = outcome;
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            ctx.ui.notify(
              `${renderTerminalSummary({
                report: outcome.report,
                coverage: outcome.coverage,
                plan: outcome.plan,
                reportPath: outcome.reportPath,
                markdownPath: outcome.markdownPath,
                htmlPath: outcome.htmlPath,
              })}\nReused ${outcome.reusedTaskIds.length} accepted task(s).`,
              outcome.report.status === "complete" ? "info" : "warning",
            );
          })
          .catch((err: unknown) => {
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            const message = err instanceof Error ? err.message : String(err);
            ctx.ui.notify(`Resume failed: ${message}`, "error");
          })
          .finally(() => {
            if (activeRun === state) {
              activeRun = null;
            }
          });
      },
    });

    pi.registerCommand("review-verify", {
      description:
        "Reverify a saved run using saved discovery evidence without mutating the original (<runId> [--model <id>] [--concurrency <n>] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        if (activeRun) {
          ctx.ui.notify(
            "A review run is already active in this session. Use /review-status or /review-cancel.",
            "warning",
          );
          return;
        }

        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-verify arguments: ${parsed.error}`, "error");
          return;
        }

        const runFlag = parsed.flags.get("--run");
        const runId =
          typeof runFlag === "string" ? runFlag : parsed.positionals[0];
        if (!runId) {
          ctx.ui.notify(
            "Usage: /review-verify <runId> [--model <id>] [--concurrency <n>] [--output-dir <path>]",
            "error",
          );
          return;
        }

        const concurrencyRaw = parsed.flags.get("--concurrency");
        let maxConcurrency: number | undefined;
        if (typeof concurrencyRaw === "string") {
          const n = Number.parseInt(concurrencyRaw, 10);
          if (!Number.isInteger(n) || n < 1 || n > 16) {
            ctx.ui.notify(
              "Invalid --concurrency value (expected integer 1..16).",
              "error",
            );
            return;
          }
          maxConcurrency = n;
        }

        const outputDir = parsed.flags.get("--output-dir");
        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );
        const sourceRunDir = path.join(outputRoot, runId);

        const modelFlag = parsed.flags.get("--model");
        const providerFlag = parsed.flags.get("--provider");
        const effectiveProvider =
          typeof providerFlag === "string"
            ? providerFlag
            : process.env.PI_REVIEW_PROVIDER ??
              ctx.model?.provider ??
              "openai-codex";
        const effectiveModel =
          typeof modelFlag === "string"
            ? modelFlag
            : process.env.PI_REVIEW_MODEL ?? ctx.model?.id;

        const adapter = makeAdapter({
          model: effectiveModel,
          provider: effectiveProvider,
          useNono: parsed.flags.get("--use-nono") === true,
        });

        const controller = new AbortController();
        const watchStore = new WorkerWatchStore(`verify-${runId}`, {
          provider: effectiveProvider,
          model: effectiveModel,
        });
        const runModelLabel = formatModelLabel(effectiveProvider, effectiveModel);
        const state: ActiveRunState = {
          controller,
          progress: null,
          watchStore,
          promise: Promise.resolve(),
        };
        activeRun = state;
        lastWatchStore = watchStore;

        ctx.ui.setStatus("pi-review", `reverify[${runId}]: starting...`);
        updateLiveWidget(ctx, state);
        ctx.ui.notify(
          `Started reverification of ${runId} (reusing saved discovery evidence). Parent session remains interactive (use /review-watch to inspect live validators).`,
          "info",
        );

        state.promise = reverifyLocalReview({
          sourceRunDir,
          outputRoot,
          adapter,
          maxConcurrency,
          versions: {
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          },
          signal: controller.signal,
          onProgress: (progress) => {
            state.progress = progress;
            ctx.ui.setStatus("pi-review", formatProgressLine(progress, runModelLabel));
            updateLiveWidget(ctx, state);
          },
          onWorkerEvent: (ev) => {
            state.watchStore.handleEvent(ev);
            updateLiveWidget(ctx, state);
          },
        })
          .then((outcome) => {
            lastOutcome = outcome;
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            ctx.ui.notify(
              renderTerminalSummary({
                report: outcome.report,
                coverage: outcome.coverage,
                plan: outcome.plan,
                parentRunId: outcome.manifest.parentRunId,
                reportPath: outcome.reportPath,
                markdownPath: outcome.markdownPath,
                htmlPath: outcome.htmlPath,
              }),
              outcome.report.status === "complete" ? "info" : "warning",
            );
          })
          .catch((err: unknown) => {
            ctx.ui.setStatus("pi-review", undefined);
            updateLiveWidget(ctx, null);
            const message = err instanceof Error ? err.message : String(err);
            ctx.ui.notify(`Reverification failed: ${message}`, "error");
          })
          .finally(() => {
            if (activeRun === state) {
              activeRun = null;
            }
          });
      },
    });

    pi.registerCommand("review-watch", {
      description:
        "Watch and switch between live or saved investigators and validators ([--run <runId>] [--task <taskId>] [--output-dir <path>])",
      handler: async (args: string, ctx: ExtensionContext) => {
        const parsed = parseSimpleFlags(args);
        if (parsed.error) {
          ctx.ui.notify(`Invalid /review-watch arguments: ${parsed.error}`, "error");
          return;
        }

        const runFlag = parsed.flags.get("--run");
        const taskFlag = parsed.flags.get("--task");
        const outputDir = parsed.flags.get("--output-dir");
        const requestedRunId =
          typeof runFlag === "string" ? runFlag : parsed.positionals[0];
        const initialTaskId =
          typeof taskFlag === "string" ? taskFlag : undefined;

        const outputRoot = resolveOutputRoot(
          ctx.cwd,
          typeof outputDir === "string" ? outputDir : undefined,
        );

        let store: WorkerWatchStore | null = null;

        if (requestedRunId) {
          store = await loadWatchStoreFromRunDir(path.join(outputRoot, requestedRunId));
        } else if (activeRun) {
          store = activeRun.watchStore;
        } else if (lastWatchStore && lastWatchStore.listWorkers("all").length > 0) {
          store = lastWatchStore;
        } else {
          const runs = await listSavedRuns(outputRoot);
          const latest = runs[0];
          if (latest) {
            store = await loadWatchStoreFromRunDir(latest.runDir);
          }
        }

        if (!store) {
          ctx.ui.notify(
            "No active or saved review run to watch. Start one with /review first.",
            "info",
          );
          return;
        }

        const uiWithCustom = ctx.ui as ExtensionContext["ui"] & {
          custom?: <T>(
            factory: (
              tui: { requestRender?: () => void; terminal?: { rows?: number } },
              theme: { fg?: (c: string, t: string) => string; bold?: (t: string) => string },
              keybindings: unknown,
              done: (value: T) => void,
            ) => ReviewWatchComponent,
          ) => Promise<T>;
        };

        if (ctx.mode === "tui" && typeof uiWithCustom.custom === "function") {
          await uiWithCustom.custom<void>((tui, theme, _keybindings, done) => {
            return new ReviewWatchComponent({
              store,
              tui,
              theme,
              initialTaskId,
              onClose: () => done(undefined),
            });
          });
          return;
        }

        ctx.ui.notify(
          renderWatchTextSummary(store, { taskId: initialTaskId }),
          "info",
        );
      },
    });
  };
}

export default function reviewCoordinatorExtension(pi: ExtensionAPI): void {
  createReviewCoordinatorExtension()(pi);
}

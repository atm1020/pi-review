import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ReviewProgressSnapshot, ReviewTarget } from "../contracts/index.js";
import { PiWorkerAdapter } from "../executors/local/pi-worker-adapter.js";
import {
  runLocalReview,
  type LocalReviewRunOutcome,
} from "../executors/local/runner.js";

interface ActiveRunState {
  controller: AbortController;
  progress: ReviewProgressSnapshot | null;
  promise: Promise<void>;
}

export interface ParsedReviewArgs {
  target?: ReviewTarget;
  baseRef?: string;
  model?: string;
  provider?: string;
  maxConcurrency?: number;
  useNono?: boolean;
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
    } else if (token === "--use-nono") {
      parsed.useNono = true;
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

function formatProgressLine(p: ReviewProgressSnapshot): string {
  const secs = (p.elapsedMs / 1000).toFixed(1);
  const roles = p.activeRoles.length > 0 ? p.activeRoles.join(",") : "idle";
  const errSuffix = p.errors.length > 0 ? ` | errors:${p.errors.length}` : "";
  return `review[${p.runId}] ${p.phase} ${p.completedTasks}/${p.totalTasks} active:${p.activeCount}(${roles}) tokens:${p.usage.totalTokens} ${secs}s${errSuffix}`;
}

export default function reviewCoordinatorExtension(pi: ExtensionAPI): void {
  let activeRun: ActiveRunState | null = null;
  let lastOutcome: LocalReviewRunOutcome | null = null;

  pi.on("session_shutdown", async () => {
    if (activeRun) {
      activeRun.controller.abort();
      await activeRun.promise.catch(() => undefined);
      activeRun = null;
    }
  });

  pi.registerCommand("review", {
    description:
      "Run local multi-agent code review ([--staged | --base <ref> | --commit <rev>] [--model <id>] [--concurrency <n>])",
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
      const effectiveProvider =
        parsed.provider ?? process.env.PI_REVIEW_PROVIDER ?? ctx.model?.provider ?? "openai-codex";
      const effectiveModel =
        parsed.model ?? process.env.PI_REVIEW_MODEL ?? ctx.model?.id;

      const adapter = new PiWorkerAdapter({
        model: effectiveModel,
        provider: effectiveProvider,
        useNono: parsed.useNono ?? false,
      });

      const state: ActiveRunState = {
        controller,
        progress: null,
        promise: Promise.resolve(),
      };
      activeRun = state;

      const targetLabel =
        parsed.target?.kind === "base"
          ? `against ${parsed.target.baseRef}`
          : parsed.target?.kind === "staged"
            ? "(staged index)"
            : parsed.target?.kind === "commit"
              ? `for commit ${parsed.target.rev}`
              : "(working tree)";

      ctx.ui.setStatus("pi-review", "review: starting...");
      ctx.ui.notify(
        `Started local code review ${targetLabel}. Parent session remains interactive.`,
        "info",
      );

      // Run asynchronously so the parent Pi session stays responsive.
      state.promise = runLocalReview({
        repoRoot: ctx.cwd,
        target: parsed.target,
        maxConcurrency: parsed.maxConcurrency ?? 4,
        adapter,
        signal: controller.signal,
        onProgress: (progress) => {
          state.progress = progress;
          ctx.ui.setStatus("pi-review", formatProgressLine(progress));
        },
      })
        .then((outcome) => {
          lastOutcome = outcome;
          ctx.ui.setStatus("pi-review", undefined);
          const localNotice = outcome.report.snapshot.localEditsExcluded
            ? " (uncommitted local edits were excluded)"
            : "";
          ctx.ui.notify(
            `Review ${outcome.runId} ${outcome.report.status}${localNotice}: ${outcome.report.comments.length} accepted finding(s) (${outcome.report.candidates.length} candidate(s)). Report: ${outcome.reportPath}`,
            outcome.report.status === "complete" ? "info" : "warning",
          );
        })
        .catch((err: unknown) => {
          ctx.ui.setStatus("pi-review", undefined);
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
        const r = lastOutcome.report;
        ctx.ui.notify(
          `Last run ${r.runId}: status=${r.status}, comments=${r.comments.length}, candidates=${r.candidates.length}, tokens=${r.usage.totalTokens}, duration=${(r.timing.durationMs / 1000).toFixed(1)}s, report=${lastOutcome.reportPath}`,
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
}

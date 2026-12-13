#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ReviewReportSchema,
  type ReviewReport,
  type ReviewTarget,
} from "../contracts/index.js";
import { listSavedRuns } from "../coordinator/index.js";
import {
  DEFAULT_PROVIDER,
  PiWorkerAdapter,
} from "../executors/local/pi-worker-adapter.js";
import {
  resumeLocalReview,
  reverifyLocalReview,
} from "../executors/local/resume.js";
import { runLocalReview } from "../executors/local/runner.js";
import {
  checkSandboxCompatibility,
  formatSandboxCompatibilityReport,
  type SandboxCheckOptions,
  type SandboxCompatibilityReport,
} from "../executors/local/sandbox-check.js";
import type { WorkerProcessAdapter } from "../executors/local/types.js";
import {
  exportRunArtifacts,
  renderFindingDetail,
  renderTerminalSummary,
  type ExportFormat,
} from "../reporters/index.js";

export type ParsedCliCommand =
  | {
      kind: "review";
      repo?: string;
      target: ReviewTarget;
      outputDir?: string;
      model?: string;
      provider?: string;
      maxConcurrency?: number;
      useNono: boolean;
      requireSandbox: boolean;
    }
  | {
      kind: "list";
      repo?: string;
      outputDir?: string;
    }
  | {
      kind: "show";
      findingId: string;
      runId?: string;
      repo?: string;
      outputDir?: string;
    }
  | {
      kind: "export";
      runId: string;
      format: ExportFormat;
      repo?: string;
      outputDir?: string;
    }
  | {
      kind: "resume";
      runId: string;
      repo?: string;
      outputDir?: string;
      model?: string;
      provider?: string;
      maxConcurrency?: number;
      useNono: boolean;
      requireSandbox: boolean;
    }
  | {
      kind: "verify";
      runId: string;
      repo?: string;
      outputDir?: string;
      model?: string;
      provider?: string;
      maxConcurrency?: number;
      useNono: boolean;
      requireSandbox: boolean;
    }
  | {
      kind: "sandbox-check";
      requireNono: boolean;
      json: boolean;
    }
  | {
      kind: "help";
    }
  | {
      kind: "error";
      message: string;
    };

export const CLI_USAGE = `pi-review — Local multi-agent code review CLI

Usage:
  pi-review review [--repo <path>] [--staged | --base <ref> | --commit <rev>]
                   [--output-dir <path>] [--model <id>] [--provider <id>]
                   [--concurrency <n>] [--use-nono] [--require-sandbox]
  pi-review list [--repo <path>] [--output-dir <path>]
  pi-review show <findingId> [--run <runId>] [--repo <path>] [--output-dir <path>]
  pi-review export --run <runId> [--format md|html|all] [--repo <path>] [--output-dir <path>]
  pi-review resume <runId> [--repo <path>] [--output-dir <path>] [--model <id>] [--provider <id>]
                   [--concurrency <n>] [--use-nono] [--require-sandbox]
  pi-review verify <runId> [--repo <path>] [--output-dir <path>] [--model <id>] [--provider <id>]
                   [--concurrency <n>] [--use-nono] [--require-sandbox]
  pi-review sandbox-check [--require-nono] [--json]
  pi-review --help
`;

function nextFlagValue(
  tokens: readonly string[],
  index: number,
  flag: string,
): { value?: string; error?: string } {
  const val = tokens[index + 1];
  if (!val || val.startsWith("--")) {
    return { error: `Missing value for ${flag}` };
  }
  return { value: val };
}

function parseConcurrency(raw: string): { value?: number; error?: string } {
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 16) {
    return { error: "Invalid --concurrency value (expected integer 1..16)" };
  }
  return { value: n };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  if (argv.length === 0) {
    return { kind: "help" };
  }

  const sub = argv[0]!;
  if (sub === "-h" || sub === "--help" || sub === "help") {
    return { kind: "help" };
  }

  const rest = argv.slice(1);

  if (sub === "review") {
    let repo: string | undefined;
    let staged = false;
    let baseRef: string | undefined;
    let commitRev: string | undefined;
    let outputDir: string | undefined;
    let model: string | undefined;
    let provider: string | undefined;
    let maxConcurrency: number | undefined;
    let useNono = false;
    let requireSandbox = false;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      } else if (token === "--staged") {
        staged = true;
      } else if (token === "--use-nono") {
        useNono = true;
      } else if (token === "--require-sandbox") {
        requireSandbox = true;
      } else if (token === "--repo") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        repo = res.value;
        i += 1;
      } else if (token === "--base") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        baseRef = res.value;
        i += 1;
      } else if (token === "--commit") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        commitRev = res.value;
        i += 1;
      } else if (token === "--output-dir") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        outputDir = res.value;
        i += 1;
      } else if (token === "--model") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        model = res.value;
        i += 1;
      } else if (token === "--provider") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        provider = res.value;
        i += 1;
      } else if (token === "--concurrency") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        const parsedConc = parseConcurrency(res.value!);
        if (parsedConc.error) return { kind: "error", message: parsedConc.error };
        maxConcurrency = parsedConc.value;
        i += 1;
      } else {
        return { kind: "error", message: `Unknown argument for review: ${token}` };
      }
    }

    const targetFlagsCount =
      (staged ? 1 : 0) + (baseRef ? 1 : 0) + (commitRev ? 1 : 0);
    if (targetFlagsCount > 1) {
      return {
        kind: "error",
        message:
          "Incompatible target flags: specify at most one of --staged, --base <ref>, or --commit <rev>.",
      };
    }

    const target: ReviewTarget = staged
      ? { kind: "staged" }
      : baseRef
        ? { kind: "base", baseRef }
        : commitRev
          ? { kind: "commit", rev: commitRev }
          : { kind: "working" };

    return {
      kind: "review",
      repo,
      target,
      outputDir,
      model,
      provider,
      maxConcurrency,
      useNono,
      requireSandbox,
    };
  }

  if (sub === "list") {
    let repo: string | undefined;
    let outputDir: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token === "--repo") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        repo = res.value;
        i += 1;
      } else if (token === "--output-dir") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        outputDir = res.value;
        i += 1;
      } else {
        return { kind: "error", message: `Unknown argument for list: ${token}` };
      }
    }
    return { kind: "list", repo, outputDir };
  }

  if (sub === "show") {
    let findingId: string | undefined;
    let runId: string | undefined;
    let repo: string | undefined;
    let outputDir: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token === "--run") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        runId = res.value;
        i += 1;
      } else if (token === "--repo") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        repo = res.value;
        i += 1;
      } else if (token === "--output-dir") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        outputDir = res.value;
        i += 1;
      } else if (token.startsWith("--")) {
        return { kind: "error", message: `Unknown argument for show: ${token}` };
      } else if (!findingId) {
        findingId = token;
      } else {
        return { kind: "error", message: `Unexpected positional argument for show: ${token}` };
      }
    }
    if (!findingId) {
      return {
        kind: "error",
        message: "Usage: pi-review show <findingId> [--run <runId>] [--repo <path>] [--output-dir <path>]",
      };
    }
    return { kind: "show", findingId, runId, repo, outputDir };
  }

  if (sub === "export") {
    let runId: string | undefined;
    let format: ExportFormat = "all";
    let repo: string | undefined;
    let outputDir: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token === "--run") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        runId = res.value;
        i += 1;
      } else if (token === "--format") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        if (res.value !== "md" && res.value !== "html" && res.value !== "all") {
          return {
            kind: "error",
            message: `Invalid --format "${res.value}" (expected md, html, or all).`,
          };
        }
        format = res.value;
        i += 1;
      } else if (token === "--repo") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        repo = res.value;
        i += 1;
      } else if (token === "--output-dir") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        outputDir = res.value;
        i += 1;
      } else if (token.startsWith("--")) {
        return { kind: "error", message: `Unknown argument for export: ${token}` };
      } else if (!runId) {
        runId = token;
      } else {
        return { kind: "error", message: `Unexpected positional argument for export: ${token}` };
      }
    }
    if (!runId) {
      return {
        kind: "error",
        message: "Usage: pi-review export --run <runId> [--format md|html|all] [--repo <path>] [--output-dir <path>]",
      };
    }
    return { kind: "export", runId, format, repo, outputDir };
  }

  if (sub === "resume" || sub === "verify") {
    let runId: string | undefined;
    let repo: string | undefined;
    let outputDir: string | undefined;
    let model: string | undefined;
    let provider: string | undefined;
    let maxConcurrency: number | undefined;
    let useNono = false;
    let requireSandbox = false;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token === "--use-nono") {
        useNono = true;
      } else if (token === "--require-sandbox") {
        requireSandbox = true;
      } else if (token === "--run") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        runId = res.value;
        i += 1;
      } else if (token === "--repo") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        repo = res.value;
        i += 1;
      } else if (token === "--output-dir") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        outputDir = res.value;
        i += 1;
      } else if (token === "--model") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        model = res.value;
        i += 1;
      } else if (token === "--provider") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        provider = res.value;
        i += 1;
      } else if (token === "--concurrency") {
        const res = nextFlagValue(rest, i, token);
        if (res.error) return { kind: "error", message: res.error };
        const parsedConc = parseConcurrency(res.value!);
        if (parsedConc.error) return { kind: "error", message: parsedConc.error };
        maxConcurrency = parsedConc.value;
        i += 1;
      } else if (token.startsWith("--")) {
        return { kind: "error", message: `Unknown argument for ${sub}: ${token}` };
      } else if (!runId) {
        runId = token;
      } else {
        return { kind: "error", message: `Unexpected positional argument for ${sub}: ${token}` };
      }
    }

    if (!runId) {
      return {
        kind: "error",
        message: `Usage: pi-review ${sub} <runId> [--repo <path>] [--output-dir <path>] [--model <id>] [--provider <id>]`,
      };
    }

    return {
      kind: sub,
      runId,
      repo,
      outputDir,
      model,
      provider,
      maxConcurrency,
      useNono,
      requireSandbox,
    };
  }

  if (sub === "sandbox-check") {
    let requireNono = false;
    let json = false;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "--help" || token === "-h") return { kind: "help" };
      if (token === "--require-nono") {
        requireNono = true;
      } else if (token === "--json") {
        json = true;
      } else {
        return { kind: "error", message: `Unknown argument for sandbox-check: ${token}` };
      }
    }
    return { kind: "sandbox-check", requireNono, json };
  }

  return {
    kind: "error",
    message: `Unknown subcommand "${sub}". Run "pi-review --help" for usage.`,
  };
}

export interface CliDispatchDeps {
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  createAdapter?: (params: {
    model?: string;
    provider?: string;
    useNono: boolean;
    requireSandbox: boolean;
  }) => WorkerProcessAdapter;
  sandboxChecker?: (
    options?: SandboxCheckOptions,
  ) => Promise<SandboxCompatibilityReport>;
  signal?: AbortSignal;
}

export interface CliDispatchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  data?: unknown;
}

function resolveRepoRoot(cwd: string, repo?: string): string {
  if (!repo) return cwd;
  return path.isAbsolute(repo) ? repo : path.resolve(cwd, repo);
}

function resolveOutputRoot(repoRoot: string, cwd: string, outputDir?: string): string {
  if (!outputDir) {
    return path.join(repoRoot, ".review", "runs");
  }
  return path.isAbsolute(outputDir) ? outputDir : path.resolve(cwd, outputDir);
}

export async function dispatchCliCommand(
  parsed: ParsedCliCommand,
  deps: CliDispatchDeps = {},
): Promise<CliDispatchResult> {
  const cwd = deps.cwd ?? process.cwd();
  const outChunks: string[] = [];
  const errChunks: string[] = [];

  const writeOut = (text: string) => {
    const line = text.endsWith("\n") ? text : `${text}\n`;
    outChunks.push(line);
    deps.stdout?.(line);
  };
  const writeErr = (text: string) => {
    const line = text.endsWith("\n") ? text : `${text}\n`;
    errChunks.push(line);
    deps.stderr?.(line);
  };

  const makeAdapter =
    deps.createAdapter ??
    ((params: {
      model?: string;
      provider?: string;
      useNono: boolean;
      requireSandbox: boolean;
    }) =>
      new PiWorkerAdapter({
        model: params.model,
        provider: params.provider,
        useNono: params.useNono,
        requireSandbox: params.requireSandbox,
      }));

  const makeResult = (exitCode: number, data?: unknown): CliDispatchResult => ({
    exitCode,
    stdout: outChunks.join(""),
    stderr: errChunks.join(""),
    data,
  });

  if (parsed.kind === "help") {
    writeOut(CLI_USAGE);
    return makeResult(0);
  }

  if (parsed.kind === "error") {
    writeErr(`Error: ${parsed.message}`);
    return makeResult(2);
  }

  try {
    if (parsed.kind === "sandbox-check") {
      const checker = deps.sandboxChecker ?? checkSandboxCompatibility;
      const report = await checker({ requireNono: parsed.requireNono });
      if (parsed.json) {
        writeOut(JSON.stringify(report, null, 2));
      } else {
        writeOut(formatSandboxCompatibilityReport(report));
      }
      return makeResult(report.compatible ? 0 : 1, report);
    }

    if (parsed.kind === "list") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = resolveOutputRoot(repoRoot, cwd, parsed.outputDir);
      const runs = await listSavedRuns(outputRoot);
      if (runs.length === 0) {
        writeOut(`No saved review runs found in ${outputRoot}.`);
        return makeResult(0, runs);
      }
      const lines = [
        `Saved review runs (${runs.length}) in ${outputRoot}:`,
        ...runs.map((r) => {
          const linked = r.parentRunId ? ` [reverify of ${r.parentRunId}]` : "";
          return `- ${r.runId} | status=${r.status} | findings=${r.acceptedComments} (${r.candidates} candidates) | ${r.startedAt}${linked}`;
        }),
      ];
      writeOut(lines.join("\n"));
      return makeResult(0, runs);
    }

    if (parsed.kind === "show") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = resolveOutputRoot(repoRoot, cwd, parsed.outputDir);
      let targetRunId = parsed.runId;
      let targetRunDir = targetRunId ? path.join(outputRoot, targetRunId) : undefined;

      if (!targetRunDir) {
        const runs = await listSavedRuns(outputRoot);
        if (runs.length > 0) {
          targetRunId = runs[0]!.runId;
          targetRunDir = runs[0]!.runDir;
        }
      }

      if (!targetRunDir || !targetRunId) {
        writeErr(`No saved review runs found in ${outputRoot}. Run "pi-review review" first or pass --run <runId>.`);
        return makeResult(1);
      }

      let report: ReviewReport;
      try {
        const raw = await readFile(path.join(targetRunDir, "review.json"), "utf8");
        report = ReviewReportSchema.parse(JSON.parse(raw));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        writeErr(`Could not load review.json for run ${targetRunId}: ${detail}`);
        return makeResult(1);
      }

      const rendered = renderFindingDetail({ report, findingId: parsed.findingId });
      if (!rendered) {
        const available = [
          ...report.comments.map((c) => c.id),
          ...report.preExisting.map((p) => p.id),
        ];
        writeErr(
          `Finding "${parsed.findingId}" not found in run ${report.runId}. Available IDs: ${available.length > 0 ? available.join(", ") : "(none)"}`,
        );
        return makeResult(1);
      }

      writeOut(rendered);
      return makeResult(0, { runId: report.runId, findingId: parsed.findingId });
    }

    if (parsed.kind === "export") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = resolveOutputRoot(repoRoot, cwd, parsed.outputDir);
      const runDir = path.join(outputRoot, parsed.runId);
      const exported = await exportRunArtifacts(runDir, { format: parsed.format });
      const files = [exported.markdownPath, exported.htmlPath].filter(
        (p): p is string => Boolean(p),
      );
      writeOut(
        `Exported artifacts for ${exported.runId} (0 model calls): ${files.join(", ")}`,
      );
      return makeResult(0, exported);
    }

    if (parsed.kind === "review") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = parsed.outputDir
        ? resolveOutputRoot(repoRoot, cwd, parsed.outputDir)
        : undefined;
      const effectiveProvider =
        parsed.provider ?? process.env.PI_REVIEW_PROVIDER ?? DEFAULT_PROVIDER;
      const effectiveModel = parsed.model ?? process.env.PI_REVIEW_MODEL;

      const adapter = makeAdapter({
        model: effectiveModel,
        provider: effectiveProvider,
        useNono: parsed.useNono,
        requireSandbox: parsed.requireSandbox,
      });

      const outcome = await runLocalReview({
        repoRoot,
        outputRoot,
        target: parsed.target,
        versions: {
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
        },
        maxConcurrency: parsed.maxConcurrency ?? 4,
        adapter,
        signal: deps.signal,
      });

      writeOut(
        renderTerminalSummary({
          report: outcome.report,
          coverage: outcome.coverage,
          plan: outcome.plan,
          reportPath: outcome.reportPath,
          markdownPath: outcome.markdownPath,
          htmlPath: outcome.htmlPath,
        }),
      );
      return makeResult(outcome.report.status === "failed" ? 1 : 0, outcome);
    }

    if (parsed.kind === "resume") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = resolveOutputRoot(repoRoot, cwd, parsed.outputDir);
      const runDir = path.join(outputRoot, parsed.runId);
      const effectiveProvider =
        parsed.provider ?? process.env.PI_REVIEW_PROVIDER ?? DEFAULT_PROVIDER;
      const effectiveModel = parsed.model ?? process.env.PI_REVIEW_MODEL;

      const adapter = makeAdapter({
        model: effectiveModel,
        provider: effectiveProvider,
        useNono: parsed.useNono,
        requireSandbox: parsed.requireSandbox,
      });

      const outcome = await resumeLocalReview({
        runDir,
        adapter,
        maxConcurrency: parsed.maxConcurrency,
        versions:
          parsed.model || parsed.provider
            ? {
                ...(parsed.model ? { model: parsed.model } : {}),
                ...(parsed.provider ? { provider: parsed.provider } : {}),
              }
            : undefined,
        signal: deps.signal,
      });

      writeOut(
        `${renderTerminalSummary({
          report: outcome.report,
          coverage: outcome.coverage,
          plan: outcome.plan,
          reportPath: outcome.reportPath,
          markdownPath: outcome.markdownPath,
          htmlPath: outcome.htmlPath,
        })}\nReused ${outcome.reusedTaskIds.length} accepted task(s).`,
      );
      return makeResult(outcome.report.status === "failed" ? 1 : 0, outcome);
    }

    if (parsed.kind === "verify") {
      const repoRoot = resolveRepoRoot(cwd, parsed.repo);
      const outputRoot = resolveOutputRoot(repoRoot, cwd, parsed.outputDir);
      const sourceRunDir = path.join(outputRoot, parsed.runId);
      const effectiveProvider =
        parsed.provider ?? process.env.PI_REVIEW_PROVIDER ?? DEFAULT_PROVIDER;
      const effectiveModel = parsed.model ?? process.env.PI_REVIEW_MODEL;

      const adapter = makeAdapter({
        model: effectiveModel,
        provider: effectiveProvider,
        useNono: parsed.useNono,
        requireSandbox: parsed.requireSandbox,
      });

      const outcome = await reverifyLocalReview({
        sourceRunDir,
        outputRoot,
        adapter,
        maxConcurrency: parsed.maxConcurrency,
        versions: {
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
        },
        signal: deps.signal,
      });

      writeOut(
        renderTerminalSummary({
          report: outcome.report,
          coverage: outcome.coverage,
          plan: outcome.plan,
          parentRunId: outcome.manifest.parentRunId,
          reportPath: outcome.reportPath,
          markdownPath: outcome.markdownPath,
          htmlPath: outcome.htmlPath,
        }),
      );
      return makeResult(outcome.report.status === "failed" ? 1 : 0, outcome);
    }

    return makeResult(2);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`Error: ${message}`);
    return makeResult(1);
  }
}

export async function runCli(
  argv: readonly string[],
  deps: CliDispatchDeps = {},
): Promise<CliDispatchResult> {
  const parsed = parseCliArgs(argv);
  return dispatchCliCommand(parsed, deps);
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const invokedPath = realpathSync(path.resolve(entry));
    return selfPath === invokedPath;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  const controller = new AbortController();
  const onSig = () => controller.abort();
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  runCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    signal: controller.signal,
  })
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `Fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}

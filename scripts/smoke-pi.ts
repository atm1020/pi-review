import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PiWorkerAdapter } from "../src/executors/local/pi-worker-adapter.js";
import { runLocalReview } from "../src/executors/local/runner.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function main(): Promise<void> {
  const provider = process.env.PI_REVIEW_PROVIDER ?? "openai-codex";
  const model = process.env.PI_REVIEW_MODEL ?? "gpt-5.6-luna";
  console.log(`Running live Pi smoke test with provider=${provider}, model=${model}`);

  const repoDir = await mkdtemp(path.join(os.tmpdir(), "pi-review-smoke-"));
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["config", "user.email", "smoke@example.com"]);
  await git(repoDir, ["config", "user.name", "Smoke Test"]);

  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await writeFile(
    path.join(repoDir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer {",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(repoDir, "src", "invoice.ts"),
    [
      "import { findCustomer } from './customer.js';",
      "export function buildInvoiceAddress(customerId: string): string {",
      "  const customer = findCustomer(customerId);",
      "  return customer.address.toUpperCase();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial"]);

  // Introduce a newly nullable return without updating the caller
  await writeFile(
    path.join(repoDir, "src", "customer.ts"),
    [
      "export interface Customer { id: string; address: string; }",
      "export function findCustomer(id: string): Customer | null {",
      "  if (!id) return null;",
      "  return { id, address: '123 Main St' };",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const adapter = new PiWorkerAdapter({
    model,
    provider,
  });

  const outcome = await runLocalReview({
    repoRoot: repoDir,
    adapter,
    maxConcurrency: 4,
    workerTimeoutMs: 120_000,
    onProgress: (p) => {
      console.log(
        `[${p.phase}] ${p.completedTasks}/${p.totalTasks} active=${p.activeCount} tokens=${p.usage.totalTokens}`,
      );
    },
  });

  console.log(`Run ${outcome.runId} finished: status=${outcome.report.status}`);
  console.log(`Report written to: ${outcome.reportPath}`);
  console.log(JSON.stringify(outcome.report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

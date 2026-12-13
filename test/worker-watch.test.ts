import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createReviewCoordinatorExtension } from "../src/coordinator/index.js";
import {
  formatTokenBreakdown,
  renderLiveReviewWidget,
  renderWatchTextSummary,
  ReviewWatchComponent,
} from "../src/coordinator/watch-ui.js";
import { runLocalReview } from "../src/executors/local/runner.js";
import { ScriptedWorkerAdapter } from "../src/executors/local/scripted-worker-adapter.js";
import {
  loadWatchStoreFromRunDir,
  WorkerWatchStore,
} from "../src/executors/local/worker-watch.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTED_WORKER_PATH = path.resolve(__dirname, "fixtures/scripted-worker.mjs");
const tempDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("WorkerWatchStore & ReviewWatchComponent", () => {
  it("tracks live investigator and validator events, coalesces text deltas, and filters by role", () => {
    const store = new WorkerWatchStore("rev-watch-001");
    let updates = 0;
    const unsub = store.subscribe(() => {
      updates += 1;
    });

    store.handleEvent({
      type: "worker_started",
      taskId: "inv-01-correctness",
      role: "investigator",
      pid: 1001,
      timestamp: 1000,
    });
    store.handleEvent({
      type: "pi_event",
      taskId: "inv-01-correctness",
      role: "investigator",
      event: {
        type: "tool_execution_start",
        toolName: "review_read",
        args: { revision: "target", path: "src/customer.ts", startLine: 1, endLine: 20 },
      },
    });
    store.handleEvent({
      type: "pi_event",
      taskId: "inv-01-correctness",
      role: "investigator",
      event: {
        type: "tool_execution_end",
        toolName: "review_read",
        isError: false,
        durationMs: 14,
      },
    });
    store.handleEvent({
      type: "pi_event",
      taskId: "inv-01-correctness",
      role: "investigator",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Found null " },
      },
    });
    store.handleEvent({
      type: "pi_event",
      taskId: "inv-01-correctness",
      role: "investigator",
      event: {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Found null return dereference.",
        },
      },
    });
    store.handleEvent({
      type: "worker_started",
      taskId: "val-C001-evidence",
      role: "evidence_validator",
      pid: 1002,
      timestamp: 2000,
    });

    unsub();

    expect(updates).toBeGreaterThanOrEqual(6);
    expect(store.listWorkers("all")).toHaveLength(2);
    expect(store.listWorkers("investigators").map((w) => w.taskId)).toEqual([
      "inv-01-correctness",
    ]);
    expect(store.listWorkers("validators").map((w) => w.taskId)).toEqual([
      "val-C001-evidence",
    ]);

    const inv = store.getWorker("inv-01-correctness")!;
    expect(inv.status).toBe("running");
    expect(inv.toolCalls).toHaveLength(1);
    expect(inv.toolCalls[0]).toMatchObject({
      toolName: "review_read",
      argsSummary: "target:src/customer.ts:1-20",
      status: "ok",
      durationMs: 14,
    });
    expect(store.getTotalToolCalls()).toBe(1);
    expect(inv.logs.some((l) => l.text.includes("review_read"))).toBe(true);
    expect(inv.logs.some((l) => l.text.includes("Found null return dereference."))).toBe(true);
  });

  it("supports switching workers, filtering roles, scrolling, and closing in ReviewWatchComponent", () => {
    const store = new WorkerWatchStore("rev-ui-001");
    store.handleEvent({
      type: "worker_started",
      taskId: "inv-01-correctness",
      role: "investigator",
      timestamp: 1000,
    });
    store.handleEvent({
      type: "worker_started",
      taskId: "inv-02-regression",
      role: "investigator",
      timestamp: 1100,
    });
    store.handleEvent({
      type: "worker_started",
      taskId: "val-C001-evidence",
      role: "evidence_validator",
      timestamp: 1200,
    });

    let renders = 0;
    let closed = false;
    const comp = new ReviewWatchComponent({
      store,
      tui: { requestRender: () => { renders += 1; }, terminal: { rows: 24 } },
      onClose: () => { closed = true; },
    });

    expect(comp.getSelectedWorker()?.taskId).toBe("inv-01-correctness");
    const initialRender = comp.render(120).join("\n");
    expect(initialRender).toContain("1:● inv-01-correctness");
    expect(initialRender).toContain("inv-02-regression");
    expect(initialRender).toContain("Run totals:");
    expect(initialRender).toContain("Tool Calls (0):");

    // 't' cycles view mode: split -> tools -> log -> split
    expect(comp.getViewMode()).toBe("split");
    comp.handleInput("t");
    expect(comp.getViewMode()).toBe("tools");
    comp.handleInput("t");
    expect(comp.getViewMode()).toBe("log");
    comp.handleInput("t");
    expect(comp.getViewMode()).toBe("split");

    // Live widget renders aggregate tokens and active worker tool calls
    store.handleEvent({
      type: "usage_update",
      taskId: "inv-01-correctness",
      role: "investigator",
      usage: { input: 1500, output: 300, cacheRead: 2000, cacheWrite: 0, totalTokens: 3800, costTotal: 0.0012 },
    });
    store.handleEvent({
      type: "pi_event",
      taskId: "inv-01-correctness",
      role: "investigator",
      event: {
        type: "tool_execution_start",
        toolCallId: "tc-1",
        toolName: "review_search",
        args: { query: "findCustomer", revision: "target" },
      },
    });
    const widgetLines = renderLiveReviewWidget(store, null).join("\n");
    expect(widgetLines).toContain("3.8k tok");
    expect(widgetLines).toContain("1 tool call(s)");
    expect(widgetLines).toContain('review_search(target "findCustomer")');
    expect(formatTokenBreakdown(store.getTotalUsage())).toContain("cache 2.0k");

    // Tab switches to worker #2
    comp.handleInput("\t");
    expect(comp.getSelectedWorker()?.taskId).toBe("inv-02-regression");

    // Direct jump '3' selects validator
    comp.handleInput("3");
    expect(comp.getSelectedWorker()?.taskId).toBe("val-C001-evidence");

    // 'r' cycles filter: all -> investigators -> validators
    comp.handleInput("r");
    expect(comp.getRoleFilter()).toBe("investigators");
    expect(comp.getSelectedWorker()?.taskId).toBe("inv-01-correctness");

    comp.handleInput("r");
    expect(comp.getRoleFilter()).toBe("validators");
    expect(comp.getSelectedWorker()?.taskId).toBe("val-C001-evidence");

    // 'f' toggles follow tail
    expect(comp.isFollowingTail()).toBe(true);
    comp.handleInput("f");
    expect(comp.isFollowingTail()).toBe(false);

    // 'q' closes cleanly
    comp.handleInput("q");
    expect(closed).toBe(true);
    expect(renders).toBeGreaterThan(0);
  });

  it("streams live worker events during runLocalReview and hydrates saved runs from disk", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pi-review-watch-"));
    tempDirs.push(repoDir);

    await git(repoDir, ["init", "-b", "main"]);
    await git(repoDir, ["config", "user.email", "test@example.com"]);
    await git(repoDir, ["config", "user.name", "Test User"]);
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
    await git(repoDir, ["commit", "-m", "init"]);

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

    const liveStore = new WorkerWatchStore("live-test");
    const outcome = await runLocalReview({
      repoRoot: repoDir,
      adapter: new ScriptedWorkerAdapter({ scriptPath: SCRIPTED_WORKER_PATH }),
      maxConcurrency: 4,
      onWorkerEvent: (ev) => liveStore.handleEvent(ev),
    });

    // Live store captured both investigators and both validators
    expect(liveStore.listWorkers("investigators")).toHaveLength(2);
    expect(liveStore.listWorkers("validators")).toHaveLength(2);
    expect(renderWatchTextSummary(liveStore)).toContain("inv-01-correctness");

    // Hydrate from saved runDir on disk
    const hydrated = await loadWatchStoreFromRunDir(outcome.runDir);
    expect(hydrated.runId).toBe(outcome.runId);
    expect(hydrated.listWorkers("investigators")).toHaveLength(2);
    expect(hydrated.listWorkers("validators")).toHaveLength(2);
    expect(hydrated.getWorker("inv-01-correctness")?.status).toBe("succeeded");

    // Verify /review-watch command is registered and works in non-TUI mode
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const fakePi = {
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        commands.set(name, def);
      },
      on() {},
    };
    createReviewCoordinatorExtension()(fakePi as never);
    expect(commands.has("review-watch")).toBe(true);

    const notices: string[] = [];
    await commands.get("review-watch")!.handler(`--run ${outcome.runId}`, {
      cwd: repoDir,
      mode: "print",
      ui: {
        notify(msg: string) {
          notices.push(msg);
        },
        setStatus() {},
      },
    });
    expect(notices[0]).toContain(outcome.runId);
    expect(notices[0]).toContain("inv-01-correctness");

    // Verify pre-launch plan confirmation asks before spinning up agents and respects Cancel / Change model
    let adapterCalls = 0;
    const gatedCommands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    createReviewCoordinatorExtension({
      createAdapter: () => ({
        async runTask() {
          adapterCalls += 1;
          throw new Error("should not run when canceled");
        },
      }),
    })({
      registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) {
        gatedCommands.set(name, def);
      },
      on() {},
    } as never);

    const previewNotices: string[] = [];
    const selectPrompts: string[] = [];
    await gatedCommands.get("review")!.handler("--model gpt-6.2-sol", {
      cwd: repoDir,
      hasUI: true,
      mode: "tui",
      ui: {
        notify(msg: string) {
          previewNotices.push(msg);
        },
        setStatus() {},
        setWidget() {},
        async select(title: string, opts: string[]) {
          selectPrompts.push(title);
          return opts[opts.length - 1]; // Cancel
        },
      },
    });

    expect(adapterCalls).toBe(0);
    expect(selectPrompts[0]).toContain("openai-codex/gpt-6.2-sol");
    expect(previewNotices.some((n) => n.includes("inv-01-correctness [correctness] -> openai-codex/gpt-6.2-sol"))).toBe(true);
    expect(previewNotices.some((n) => n.includes("canceled before launching"))).toBe(true);
  });
});

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function writeAtomic(targetPath, data) {
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, targetPath);
}

const taskFile = process.env.PI_REVIEW_TASK_FILE;
if (!taskFile) {
  process.stderr.write("Missing PI_REVIEW_TASK_FILE\n");
  process.exit(2);
}

const task = JSON.parse(readFileSync(taskFile, "utf8"));
const delayMs = Number(task.contextPacket?.scriptedDelayMs ?? 250);

// Verify worker runs inside its own private attempt directory
if (path.resolve(process.cwd()) !== path.resolve(task.attemptDir)) {
  process.stderr.write(`CWD isolation mismatch: ${process.cwd()} !== ${task.attemptDir}\n`);
  process.exit(3);
}

emit({
  type: "session",
  version: 3,
  id: `scripted-${task.taskId}`,
  timestamp: new Date().toISOString(),
  cwd: process.cwd(),
});
emit({ type: "agent_start" });

// Write startup tool verification check
writeAtomic(task.startupCheckPath, {
  taskId: task.taskId,
  role: task.role,
  activeTools: [...task.expectedTools].sort(),
  expectedTools: [...task.expectedTools].sort(),
  verified: true,
  unexpectedTools: [],
  missingTools: [],
  timestamp: new Date().toISOString(),
});

// Sleep so parallel workers measurably overlap in wall-clock time
await new Promise((resolve) => setTimeout(resolve, delayMs));

emit({
  type: "message_update",
  usage: {
    input: 120,
    output: 45,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 165,
    cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
  },
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Submitting..." },
});

if (task.role === "investigator") {
  const lens = task.contextPacket?.lens ?? "general";
  const anchors = Array.isArray(task.contextPacket?.anchors) ? task.contextPacket.anchors : [];
  const firstAdd = anchors.find((a) => a.kind === "add") ?? anchors[0];
  const anchorId = firstAdd?.id ?? "A0001";
  const submission = {
    schemaVersion: "1.0",
    kind: "investigation",
    taskId: task.taskId,
    reviewedScopes: task.contextPacket?.scopes ?? ["src/customer.ts"],
    status: "complete",
    findings: [
      {
        fingerprint: "invoice-null-customer",
        title: "Nullable customer dereferenced in invoice generation",
        severity: "high",
        anchorId,
        location: {
          oldPath: "src/customer.ts",
          newPath: "src/customer.ts",
          side: "RIGHT",
          startLine: 2,
          endLine: 3,
        },
        symbol: "findCustomer",
        body: "findCustomer now returns null for empty IDs, but buildInvoiceAddress dereferences customer.address without a null check.",
        suggestion: "Guard against a null customer before reading customer.address.",
        evidence: [
          {
            revision: "target",
            path: "src/customer.ts",
            line: 3,
            snippet: "if (!id) return null;",
          },
          {
            revision: "target",
            path: "src/invoice.ts",
            line: 4,
            snippet:
              lens === "regression"
                ? "return customer.address.toUpperCase();"
                : "const customer = findCustomer(customerId);",
          },
        ],
      },
    ],
  };
  writeAtomic(task.submissionPath, submission);
} else {
  const candidate = task.candidate;
  const submission = {
    schemaVersion: "1.0",
    kind: "validation",
    taskId: task.taskId,
    candidateId: candidate.id,
    role: task.role,
    status: "confirmed",
    introducedByChange: true,
    evidence: [
      {
        revision: "target",
        path: "src/customer.ts",
        line: 3,
        snippet: "if (!id) return null;",
      },
      {
        revision: "target",
        path: "src/invoice.ts",
        line: 4,
        snippet: "return customer.address.toUpperCase();",
      },
    ],
    counterevidence: [],
    rationale:
      task.role === "evidence_validator"
        ? "Traced null return from findCustomer directly to unguarded customer.address dereference."
        : "Searched src/invoice.ts and callers; no null guard or pre-existing nullable contract exists.",
  };
  writeAtomic(task.submissionPath, submission);
}

emit({ type: "agent_settled", aborted: false });

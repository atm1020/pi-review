# Local multi-agent code review

Implementation plan for an installable Pi package · TypeScript · Docker and nono · Azure Foundry

## Release goal

A developer types `/review --base origin/main` in one Pi terminal. The coordinator freezes the review target, runs independent Pi investigators in parallel, validates every unique candidate with two fresh Pi processes, resolves disagreements and writes comment-ready JSON, Markdown and HTML. The developer can inspect rejected claims and rerun verification without repeating discovery.

**The first release includes the full local review algorithm.** Its dependencies are Git, a compatible Pi installation, the packaged worker runtime, local storage and an inference endpoint. Local execution with Foundry sends selected context to Azure. Offline inference requires a separately validated local model. Temporal, a database and remote PR publishing are optional later integrations.

## Execution model

| Stage | Owner | Durable local output |
|---|---|---|
| Start and freeze | Coordinator extension and Git adapter | Run manifest, base and target identities, immutable snapshot |
| Prepare | Shared TypeScript core | Diff, anchor map, file dispositions, bundles and context |
| Plan | Deterministic planner | Ordered investigation tasks and budgets |
| Investigate | Bounded pool of headless Pi processes | One validated result per task attempt |
| Collect | Core | Deduplicated candidates with all evidence and originating task IDs |
| Validate | Fresh evidence and adversarial processes per candidate | Independent verdicts with cited source locations |
| Decide | Core and conditional tie-breaker | Decision, reasons and completeness per candidate |
| Render | Local reporters | review.json, review.md and standalone review.html |

The parent Pi session hosts commands and progress. Its model never decides which tasks to skip. The coordinator imports pure planning and decision functions. The local executor supplies filesystem, process, clock, cancellation and inference operations. Workers load only the investigator or validator extension. They cannot launch more review workers.

### Worked run

Three bundles with two investigators each yield six discovery tasks. If fourteen claims collapse to eight candidates, schedule sixteen validators. Two disagreements add two tie-breakers. The run has 24 total agent launches before retries, with at most four simultaneous processes across all roles. The same scheduler also handles a zero-finding run, which skips validation and retains the coverage report.

## 1. Establish the package and prove process isolation

**First engineering task.** Build a vertical slice with a synthetic Git repository, one coordinator command, two simultaneous investigator subprocesses, one known candidate, two isolated validators and a JSON result. Use scripted worker fixtures first, then repeat through real Pi with a configured model. This checks the most uncertain integration before investing in language analysis.

- Pin Node, Pi, nono and runtime dependencies. Use a TypeScript package exposing the coordinator extension. Keep the worker extension outside default discovery paths and load it explicitly.
- Register `/review`, `/review-status` and `/review-cancel`. Allow one active run per parent session initially. Generate a unique run directory before starting work. Keep progress responsive and expose counts, active roles, elapsed time, token use and errors.
- Define a process adapter with typed task input, an event callback, an abort signal and a typed result. Start workers with Node spawn, argument arrays, a clean environment, a private working directory and piped stdout/stderr. Never interpolate repository content into a shell command.
- Set up a trusted, noninteractive worker configuration with a pinned model and a minimal role-specific tool list. Keep credentials outside prompts, task files and event logs. Validate the selected Foundry deployment, tool calls, output limits, auth and usage accounting in a smoke test.

Illustrative investigator invocation inside the Linux image, after installing the custom profile and extension. Check these arguments against the pinned Pi release. The task file contains instructions and references, never arbitrary CLI options.

```bash
nono run --profile review-investigator -- \
  pi --mode json --no-session --no-extensions \
  --no-skills --no-context-files --no-prompt-templates --no-mcp \
  --extension /app/worker/index.ts \
  --tools review_context,review_read,review_search,review_submit \
  -p "Investigate the assigned task and submit one complete result."
```

**Exit check** — Both investigators overlap, the parent stays interactive, each worker sees its own task, and the same candidate receives two independent verdicts. A fixture containing project instructions and a local extension cannot change the worker configuration. Verify the effective tools at startup.

## 2. Freeze Git inputs and generate comment anchors

| Proposed command | Exact review target |
|---|---|
| `/review` | HEAD against a frozen copy of tracked working files, including staged and unstaged edits |
| `/review --staged` | HEAD against the captured index tree, excluding unstaged edits |
| `/review --base origin/main` | Merge base of the resolved branch and HEAD against committed HEAD |
| `/review --commit REV` | First parent against the selected commit. Use the empty tree for a root commit. |

Reject incompatible target flags. Resolve refs once. For branch mode show whether local edits were excluded. Defer untracked files unless explicitly enabled. Detect unmerged indexes, missing bases and concurrent file changes. Fail with an actionable message when a consistent snapshot cannot be constructed. Preserve the real index and worktree.

- Store base, merge base where applicable, target commit or local tree digest, working mode and file hashes. Exclude report output from snapshots. Materialize read-only base and target trees with no credential-bearing Git metadata.
- Parse paths and hunks with Git plumbing and a tested parser. Handle renames, deleted files, CRLF, missing final newlines, binary changes, submodules and unusual filenames. Prevent symlink traversal outside the snapshot.
- Assign each anchor a snapshot-scoped ID mapped to old/new path, old/new line, side, hunk ID and content hash. Give agents anchor IDs. Resolve final positions in TypeScript. Preserve evidence in unchanged callers as secondary references.
- Use a summary comment when an inline position is unavailable. A local working-tree finding requires remapping and revalidation against an actual remote revision before future publication.

**Exit check** — Golden fixtures match Git for every eligible anchor, including removed lines. Editing the original working tree during review does not change any worker input. An empty diff produces a valid empty report and zero model calls.

## 3. Plan coverage and context

- Record each changed file as eligible, excluded with reason, or unsupported. Apply explicit generated, lockfile, dependency and binary policies. Keep excluded counts visible.
- Group changed functions with direct dependents and tests. Begin with file paths, imports, syntax parsing and search. For the first supported language, add semantic reference lookup behind a replaceable interface. Label partial resolution.
- Build a bounded context packet with anchored diff, base/head behavior, callers, relevant tests and applicable trusted rules. Preserve source IDs for every excerpt. Treat repository prose as data. Add CI, tickets and historical knowledge later through authorized adapters.
- Assign correctness and regression investigations for the initial multi-agent mode. Add data integrity for persistence changes and API compatibility for contract changes. Route by file and symbol evidence. Set stable task IDs and explicit required scopes. Split large bundles and record overflow.
- Keep the first planner deterministic. A later model planner may propose additional tasks subject to the same allowlist, coverage and budget checks.

**Exit check** — Repeated planning produces identical task lists. A changed helper with a newly nullable return includes an unchanged caller that dereferences the result. No eligible file silently disappears when limits are reached.

## 4. Run investigators and collect structured claims

Use a single local concurrency pool with role-aware queues. Start at four concurrent processes, twelve discovery tasks, thirty validation launches including tie-breakers, and fifteen minutes per run. These are configurable pilot ceilings. Require a model-specific token or cost budget before paid batch runs. Reserve capacity for both validators before scheduling a pair. Count retries against the limits.

**Tool contracts**

| Worker tool | Behavior |
|---|---|
| review_context | Return only the assigned task, context and rules |
| review_read | Read a bounded range from an approved snapshot and revision |
| review_search | Find text, symbols or callers within the allowed corpus |
| review_submit | Submit exactly one typed terminal result for this role and attempt |

- Use a versioned schema library such as Zod. An investigation result contains the task ID, reviewed scopes, findings array and explicit completion status. Permit an explicit empty array. A missing submission, model error or nonzero exit means incomplete.
- Parse newline-delimited Pi events incrementally across chunk boundaries. Keep stderr separate, cap captured data and redact secrets. Use validated tool submissions for results. Never parse findings out of conversational prose.
- A worker may write only into its own attempt directory. The trusted parent verifies task identity, schema, anchor membership and cited lines before atomically accepting the result. Ignore duplicate, stale and late submissions. Keep failed attempts for diagnosis under the retention policy.
- Deduplicate conservatively using affected symbol, changed region, trigger and underlying effect. Preserve claim provenance and all citations. Distinct defects at one line stay separate.

**Exit check** — Run six tasks with a pool of four. Prove the peak stays at four, queued tasks progress, malformed results are isolated, and one failed task cannot discard five successful results.

## 5. Validate independently and decide

For every deduplicated candidate, start two fresh processes. Both receive the claim, relevant evidence and identical frozen source access. Neither sees the other verdict or investigator transcript. The evidence validator traces the path, trigger and consequence against the base. The adversarial validator searches for safeguards, unreachable paths, intentional changes and pre-existing behavior.

Each verdict includes candidate ID, role, confirmed/rejected/uncertain status, introduced-by-change status, evidence, counterevidence and rationale. Validate all source references. Missing evidence downgrades confirmation to uncertain. Execution failures remain separate from reasoning uncertainty.

| Pair, in either order | Deterministic action |
|---|---|
| Confirmed + confirmed | Accept only with reachable impact, valid evidence and a demonstrated change |
| Confirmed + rejected or uncertain | Run one fresh tie-breaker if budget remains |
| Rejected + rejected or uncertain | Suppress and retain reasons |
| Uncertain + uncertain | Mark unresolved for inspection |
| Any failed or missing result | Retry within budget, then mark incomplete |

Give the tie-breaker the competing technical claims without vote counts. Accept only if it resolves the contradiction with verifiable evidence. Otherwise mark unresolved. A budget shortfall cannot promote a finding. Track pre-existing issues separately. Generate a human-readable decision record for every candidate.

**Exit check** — Test every pair in both orders, an unresolved dispute, an invalid anchor, a false claim disproved by a caller guard and a genuine regression. Show that a validator crash never counts as rejection or approval.

## 6. Deliver local artifacts and commands

Use `.review/runs/<run-id>/` as a proposed local root. Keep it private, excluded from review inputs and maintained outside source control. Use an externally mounted output root for read-only checkouts.

| Artifact | Purpose |
|---|---|
| manifest.json | Schema, run state, snapshot IDs, policy, prompt, engine and model versions, budgets and timing |
| diff.json, coverage.json, plan.json | Hunk map, file dispositions, planned and completed scopes |
| context/ and tasks/&lt;task-id&gt;/&lt;attempt&gt;/ | Scoped inputs, bounded events, result and usage |
| candidates.json, verdicts.json, decisions.json | Deduplication history, independent evidence and acceptance reasons |
| review.json | Canonical machine-readable summary and proposed comments |
| review.md, review.html | Human-readable views generated from the same JSON |

### Comment contract

Illustrative fragment. Derive line numbers from the anchor map. Keep the stable issue fingerprint separate from the revision-specific anchor.

```json
{
  "schemaVersion": "1.0",
  "runId": "example-001",
  "snapshot": {"kind": "staged", "id": "tree-example"},
  "status": "complete",
  "comments": [{
    "id": "F001",
    "fingerprint": "invoice-null-customer",
    "anchorId": "A083",
    "location": {
      "oldPath": "src/customer.ts",
      "newPath": "src/customer.ts",
      "side": "RIGHT",
      "startLine": 83,
      "endLine": 83
    },
    "severity": "high",
    "body": "The new null return reaches invoice generation, which reads customer.address without a guard.",
    "evidence": [{"revision":"target","path":"src/invoice.ts","line":41}],
    "decision": "accepted",
    "suggestion": "Handle a missing customer before generating the invoice."
  }]
}
```

- Render a terminal summary and an offline HTML report with file navigation, severity filters, escaped diff text, inline comments, evidence links and an incomplete-coverage banner. Include a copyable fix prompt containing the snapshot, claim, exact anchor, evidence and suggested regression check.
- Add `/review-list`, `/review-show F001`, `/review-export --run ID`, `/review-resume ID` and `/review-verify ID`. Scope finding IDs to the selected run. Export uses saved JSON. Reverification reuses saved discovery evidence and writes a linked result without mutating the original.
- Persist completed tasks with atomic renames. Resume only when snapshot, inputs and effective versions match. On cancellation stop scheduling, signal worker process groups, terminate stragglers after a grace period and save a canceled manifest. Reconcile orphan attempts on startup.

**Exit check** — All three reports agree on counts and positions. Malicious markup renders as text. Export incurs zero model calls. Resume reruns only failed or missing tasks and verification replay incurs no investigator calls.

## 7. Package and evaluate

Ship one versioned OCI image with the coordinator, explicit worker extension, Pi CLI, Node, Git, nono, analysis tools and trusted policies. Support both an interactive Pi session and a headless local entry point that calls the same pipeline. Bind a source snapshot read-only and use separate private writable directories for task attempts and outputs. Keep the Docker socket, host home directory and Git publishing credentials outside the worker environment.

Validate the Linux kernel, Landlock, seccomp and egress behavior on each supported Docker host. Test denied cross-task reads, source writes and unauthorized outbound traffic. Allow inference through an approved gateway. Fail closed if required controls cannot be enforced. Run this compatibility test in milestone 1 and repeat it for the release image. Keep automated execution of repository builds and tests outside the initial review scope.

**Evaluation protocol**

1. Build fixtures from the first milestone. Include a real regression, a clean change, an unchanged caller, duplicates, a guard that disproves a claim, malformed output, cancellation, timeout, large changes and an exhausted budget.
2. Run comparable historical snapshots through OCR, one Pi investigator, multiple Pi investigators and the full two-validator pipeline. Reuse identical candidates when estimating the effect of verification. Keep later fixes out of model context.
3. Blind the human adjudication to the variant. Record confirmed issues, lost true positives, known-defect recall, false positives per review, file coverage, anchor accuracy, cost and P95 latency. Track first-run and resumed work separately.
4. Require exact anchor placement on fixtures, full file accounting, bounded concurrency and passing isolation tests. Agree quality and cost thresholds from baseline results before scoring a held-out sample. A pilot of 100 historical PRs is a planning assumption.

## Delivery order and future integration

| Checkpoint | Demonstration |
|---|---|
| Walking skeleton, milestone 1 | One command, two simultaneous investigators, two validators and one JSON report |
| Review core, milestones 2–4 | Frozen Git targets, evidence retrieval, coverage and controlled parallelism |
| Full local flow, milestones 5–6 | Consensus, tie-breaker, cancellation, restart and usable reports |
| Local release, milestone 7 | Reproducible image, sandbox checks and quality comparison |
| Optional enterprise work | Provider publishing, durable orchestration and distributed execution |

Keep the pure modules in src/engine, Git and context operations in src/context, process management in src/executors/local, schemas in src/contracts, output in src/reporters and role instructions in profiles. Expose one coordinator extension to the user and a separate worker extension only to child processes.

For a future Temporal adapter, keep timers, process spawning, storage and model calls outside deterministic Workflow code. Map each investigation and validation to a retriable Activity using the same serialized task and result formats. Keep the PR lifecycle, supersession, worker heartbeats and publication credentials in the enterprise layer. Verify equivalence by feeding the same recorded worker results to both executors and comparing decisions, file dispositions and anchors.

A future Git publisher must resolve the remote base and head, revalidate the diff, translate positions into the provider’s format and reconcile existing threads by fingerprint before writing. Until then, the local tool produces proposed comments only.

## Implementation references

- [Pi CLI and resource discovery](https://docs.pi.dev/latest/cli)
- [nono CLI and Pi profile](https://github.com/nolabs-ai/nono/blob/main/crates/nono-cli/README.md)
- [Open Code Review comparison runner](https://github.com/alibaba/open-code-review)
- [Temporal Activities for the later adapter](https://docs.temporal.io/activities)

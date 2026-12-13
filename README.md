# pi-review

> **Playground Repository** — This is an experimental playground repo for exploring local multi-agent code review workflows built on top of [Pi](https://github.com/badlogic/pi-mono). Expect rough edges, evolving prompts, and breaking changes.

## What is this?

`pi-review` is a local multi-agent code review Pi package and headless CLI that:
1. Freezes your Git diff (`working`, `--staged`, `--base`, or `--commit`) into a read-only snapshot.
2. Plans multi-lens investigator passes (`correctness`, `regression`, `data_integrity`, `api_compatibility`) across the change.
3. Runs each investigator and validator in an isolated `pi` child process with a strict 4-tool surface (`review_context`, `review_read`, `review_search`, `review_submit`).
4. Deduplicates findings, validates each candidate with two independent validators (`evidence_validator` + `adversarial_validator`) plus a conditional anonymized `tie_breaker`, and outputs `review.json`, `review.md`, and standalone offline `review.html`.

## Documentation

- [End-to-End Flow & Agent Prompt Reference](docs/FLOW_AND_PROMPTS.md) — detailed pipeline architecture, worker isolation, verbatim system prompts, built-in rules, and `REVIEW.md` steering.

## Quick Start

```bash
npm install
npm run build
pi install /path/to/pi-review
```

Inside Pi:
```text
/review
/review --provider xai --model grok-4.6
/review-watch
```

Headless CLI:
```bash
npx pi-review --base main --provider openai-codex --model gpt-5.6-luna
```

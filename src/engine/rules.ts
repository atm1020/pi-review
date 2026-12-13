import type { InvestigationLens } from "../contracts/index.js";
import type { TrustedRule } from "../context/context-builder.js";
import { detectLanguage } from "./coverage.js";

interface BuiltInRuleDef extends TrustedRule {
  languages?: readonly string[];
  lenses?: readonly InvestigationLens[];
}

const BUILT_IN_RULES: readonly BuiltInRuleDef[] = [
  {
    id: "builtin-nullability",
    title: "Null/Undefined & Optional Safety",
    content: "Verify newly nullable/optional returns, missing guards at dereference sites, and unchecked destructuring or indexing on potentially empty collections.",
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-error-handling",
    title: "Error Propagation & Resource Cleanup",
    content: "Flag swallowed exceptions, ignored error returns, missing cleanup in finally/defer blocks, and leaked timers, file descriptors, or child processes.",
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-security-injection",
    title: "Injection, XSS & Path Traversal",
    content: "Check for unsanitized shell interpolation, SQL string concatenation, unescaped HTML/script rendering, and unvalidated path joins or symlink escapes.",
    lenses: ["correctness", "api_compatibility"],
  },
  {
    id: "builtin-production-reliability",
    title: "Production Reliability & Resilience",
    content:
      "Flag production-breaking hazards: missing timeouts/cancellation propagation, deadlocks, unbounded memory/queue/goroutine growth, retry storms, crash/panic paths on malformed external input, and blocking hot paths.",
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-concurrency",
    title: "Async & Concurrency Safety",
    content: "Check for missing await, unhandled promise rejections, check-then-act races on shared state or filesystem paths, and non-reentrant state mutations.",
    lenses: ["correctness", "data_integrity"],
  },
  {
    id: "builtin-persistence",
    title: "Atomic Writes & Schema Evolution",
    content: "Verify multi-step state updates are atomic/transactional, migrations are reversible/safe for existing rows, and persisted JSON/DB schema changes preserve backwards compatibility.",
    lenses: ["data_integrity"],
  },
  {
    id: "builtin-api-contract",
    title: "Public Contract & Wire Compatibility",
    content: "Check for removed/renamed exports, tightened input validation, altered HTTP/CLI/JSON shapes, and breaking changes to versioned schemas.",
    lenses: ["api_compatibility", "regression"],
  },
  {
    id: "builtin-ts-js",
    title: "TypeScript / JavaScript Safety",
    content: "Watch for unsafe type assertions (`as any`/`as never`), strict-null bypasses (`!`), prototype pollution on dynamic object keys, and floating promises.",
    languages: ["typescript", "javascript"],
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-python",
    title: "Python Safety",
    content: "Watch for mutable default arguments, bare except clauses swallowing SystemExit/KeyboardInterrupt, late-binding closures in loops, and unclosed context managers.",
    languages: ["python"],
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-go",
    title: "Go Safety",
    content: "Watch for unchecked error returns, nil interface/pointer dereferences, goroutine leaks without context cancellation, and concurrent map read/write races.",
    languages: ["go"],
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-rust",
    title: "Rust Safety",
    content: "Watch for panicking unwrap()/expect() on untrusted input, integer overflow/underflow, lock poisoning or holding mutex guards across await points.",
    languages: ["rust"],
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-java",
    title: "Java Safety",
    content: "Watch for NullPointerException on unboxed/nullable values, unclosed streams/connections without try-with-resources, and unsynchronized shared collections.",
    languages: ["java"],
    lenses: ["correctness", "regression"],
  },
  {
    id: "builtin-sql",
    title: "SQL & Migration Safety",
    content: "Watch for missing WHERE clauses on UPDATE/DELETE, table-locking DDL without concurrent options, NOT NULL without defaults, and dropped columns still referenced by code.",
    languages: ["sql"],
    lenses: ["data_integrity", "correctness"],
  },
];

/**
 * Deterministically selects concise built-in review rules for a set of files and an optional lens.
 * Merges with any user-provided trusted rules (deduplicating by rule id).
 */
export function resolveBuiltInRules(
  filePaths: readonly string[],
  options?: {
    lens?: InvestigationLens;
    extraTrustedRules?: readonly TrustedRule[];
  },
): TrustedRule[] {
  const detectedLangs = new Set<string>();
  for (const filePath of filePaths) {
    const lang = detectLanguage(filePath);
    if (lang) detectedLangs.add(lang);
  }

  const out: TrustedRule[] = [];
  const seen = new Set<string>();

  for (const rule of BUILT_IN_RULES) {
    if (
      options?.lens &&
      rule.lenses &&
      !rule.lenses.includes(options.lens)
    ) {
      continue;
    }
    if (
      rule.languages &&
      !rule.languages.some((lang) => detectedLangs.has(lang))
    ) {
      continue;
    }
    seen.add(rule.id);
    out.push({ id: rule.id, title: rule.title, content: rule.content });
  }

  for (const extra of options?.extraTrustedRules ?? []) {
    if (!seen.has(extra.id)) {
      seen.add(extra.id);
      out.push(extra);
    }
  }

  return out;
}

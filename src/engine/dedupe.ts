import type {
  Candidate,
  ClaimProvenance,
  EvidenceRef,
  FindingClaim,
  InvestigatorSubmission,
  Severity,
} from "../contracts/index.js";

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "by",
  "from",
  "as",
  "that",
  "this",
  "it",
  "its",
  "and",
  "or",
  "but",
  "if",
  "when",
  "while",
  "where",
  "which",
  "can",
  "will",
  "may",
  "now",
  "into",
  "onto",
  "causes",
  "causing",
  "results",
  "resulting",
  "leads",
  "leading",
  "occurs",
  "occur",
  "during",
  "before",
  "after",
  "without",
]);

const SYNONYMS: Record<string, string> = {
  nullish: "null",
  nullable: "null",
  undefined: "null",
  nil: "null",
  nullptr: "null",
  dereferences: "dereference",
  dereferenced: "dereference",
  dereferencing: "dereference",
  deref: "dereference",
  typeerror: "crash",
  crashes: "crash",
  crashing: "crash",
  throws: "crash",
  thrown: "crash",
  exception: "crash",
  unguarded: "unguarded",
  unchecked: "unguarded",
  blank: "empty",
  falsy: "empty",
  ids: "id",
  neg: "negative",
  underflow: "overflow",
  sqli: "injection",
  concurrent: "race",
  concurrency: "race",
  racy: "race",
  leaks: "leak",
  leaking: "leak",
  unclosed: "leak",
  authorization: "auth",
  authentication: "auth",
  permission: "auth",
  permissions: "auth",
  privilege: "auth",
  bypasses: "bypass",
  bypassed: "bypass",
  bypassing: "bypass",
};

const EFFECT_CLASS_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "null_dereference",
    pattern:
      /\b(null|undefined|nullable|nullish)\b[^.]{0,80}\b(deref\w*|property|read|reads|access\w*|crash\w*|typeerror|check|guard|field|method|address)\b|\b(deref\w*|typeerror)\b[^.]{0,80}\b(null|undefined|nullable|nullish)\b/i,
  },
  {
    name: "sql_injection",
    pattern: /\b(sql\s*injection|sqli|inject(?:ed|ion)?\s+sql)\b/i,
  },
  {
    name: "xss",
    pattern: /\b(xss|cross[- ]site\s+script\w*|unescaped\s+html|script\s+injection)\b/i,
  },
  {
    name: "auth_bypass",
    pattern:
      /\b(auth(?:orization|entication)?|permission|access\s+control|privilege)\b[^.]{0,60}\b(bypass\w*|missing|escalat\w*|unauthenticated|unauthorized|admin)\b|\b(bypass\w*|unauthenticated|unauthorized)\b[^.]{0,60}\b(auth\w*|permission|access|admin)\b/i,
  },
  {
    name: "race_condition",
    pattern:
      /\b(race\s+condition|data\s+race|toctou|concurrent\s+(?:write|modification|access|mutation))\b/i,
  },
  {
    name: "resource_leak",
    pattern:
      /\b(resource|memory|file\s+descriptor|handle|connection|socket|timer)\s+leak|\bunclosed\s+(?:file|stream|connection|handle|socket)\b/i,
  },
  {
    name: "division_by_zero",
    pattern: /\b(divid(?:e|ing|ed)|division)\s+by\s+zero\b|\bzero\s+divisor\b/i,
  },
  {
    name: "out_of_bounds",
    pattern:
      /\b(out[- ]of[- ]bounds|index\s+out\s+of\s+range|buffer\s+overflow|off[- ]by[- ]one)\b/i,
  },
  {
    name: "integer_overflow",
    pattern:
      /\b(integer|numeric|arithmetic)\s+(?:overflow|underflow)\b|\bnegative\s+(?:price|total|balance|amount)\b/i,
  },
  {
    name: "infinite_loop",
    pattern:
      /\b(infinite\s+loop|unbounded\s+recursion|stack\s+overflow|non[- ]terminating)\b/i,
  },
  {
    name: "missing_await",
    pattern: /\b(missing\s+await|unawaited\s+promise|floating\s+promise)\b/i,
  },
  {
    name: "data_corruption",
    pattern:
      /\b(data\s+(?:loss|corruption)|corrupt(?:s|ed|ing)?\s+data|overwrite(?:s|n)?\s+(?:state|record|data))\b/i,
  },
];

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function normalizeSymbol(symbol?: string): string {
  return (symbol ?? "").trim().toLowerCase();
}

export function detectEffectClass(text: string): string | null {
  for (const entry of EFFECT_CLASS_PATTERNS) {
    if (entry.pattern.test(text)) {
      return entry.name;
    }
  }
  return null;
}

function tokenizeSemantic(text: string): Set<string> {
  const tokens = new Set<string>();
  const rawParts = text
    .toLowerCase()
    .replace(/[^a-z0-9_.]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  for (const part of rawParts) {
    // Also split dotted identifiers like customer.address into both full and parts
    const subParts = part.includes(".") ? [part, ...part.split(".")] : [part];
    for (const sub of subParts) {
      if (!sub || sub.length < 2) continue;
      const canonical = SYNONYMS[sub] ?? sub;
      if (STOPWORDS.has(canonical)) continue;
      tokens.add(canonical);
    }
  }
  return tokens;
}

function diceCoefficient(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  return (2 * intersection) / (a.size + b.size);
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
}

function normalizedExact(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function regionsMatch(a: FindingClaim, b: FindingClaim, hasSymbol: boolean): boolean {
  if (normalizePath(a.location.newPath) !== normalizePath(b.location.newPath)) {
    return false;
  }
  if (normalizePath(a.location.oldPath) !== normalizePath(b.location.oldPath)) {
    return false;
  }
  if (a.location.side !== b.location.side) {
    return false;
  }
  if (a.anchorId === b.anchorId) {
    return true;
  }
  const tolerance = hasSymbol ? 1 : 0;
  return (
    Math.max(a.location.startLine, b.location.startLine) <=
    Math.min(a.location.endLine, b.location.endLine) + tolerance
  );
}

function triggersMatch(a: FindingClaim, b: FindingClaim): boolean {
  const aTrig = a.trigger?.trim();
  const bTrig = b.trigger?.trim();

  if (aTrig && bTrig) {
    if (normalizedExact(aTrig) === normalizedExact(bTrig)) return true;
    const tokA = tokenizeSemantic(aTrig);
    const tokB = tokenizeSemantic(bTrig);
    return overlapCount(tokA, tokB) >= 1 && diceCoefficient(tokA, tokB) >= 0.5;
  }

  // One has explicit trigger, the other does not: check if the explicit trigger tokens
  // appear meaningfully in the other claim's title+body.
  const explicit = aTrig ?? bTrig;
  if (explicit) {
    const other = aTrig ? b : a;
    const tokExp = tokenizeSemantic(explicit);
    const tokOther = tokenizeSemantic(`${other.title} ${other.body}`);
    if (tokExp.size === 0) return false;
    const hits = overlapCount(tokExp, tokOther);
    return hits / tokExp.size >= 0.6;
  }

  return true;
}

function effectsMatch(a: FindingClaim, b: FindingClaim): boolean {
  const aEff = a.effect?.trim();
  const bEff = b.effect?.trim();

  const aText = aEff ?? `${a.title} ${a.body}`;
  const bText = bEff ?? `${b.title} ${b.body}`;

  const classA = detectEffectClass(aText);
  const classB = detectEffectClass(bText);

  // If both map to recognized defect classes and they differ, never collapse.
  if (classA && classB && classA !== classB) {
    return false;
  }

  if (aEff && bEff) {
    if (normalizedExact(aEff) === normalizedExact(bEff)) return true;
    const tokA = tokenizeSemantic(aEff);
    const tokB = tokenizeSemantic(bEff);
    if (classA && classB && classA === classB) {
      return overlapCount(tokA, tokB) >= 1 && diceCoefficient(tokA, tokB) >= 0.4;
    }
    return overlapCount(tokA, tokB) >= 1 && diceCoefficient(tokA, tokB) >= 0.5;
  }

  // One has explicit effect, the other does not
  if (aEff || bEff) {
    const explicit = (aEff ?? bEff)!;
    const other = aEff ? b : a;
    if (classA && classB && classA === classB) {
      const tokExp = tokenizeSemantic(explicit);
      const tokOther = tokenizeSemantic(`${other.title} ${other.body}`);
      return overlapCount(tokExp, tokOther) >= 1;
    }
    const tokExp = tokenizeSemantic(explicit);
    const tokOther = tokenizeSemantic(`${other.title} ${other.body}`);
    if (tokExp.size === 0) return false;
    return overlapCount(tokExp, tokOther) / tokExp.size >= 0.6;
  }

  // Neither has explicit effect
  if (a.fingerprint === b.fingerprint) {
    return true;
  }

  const tokA = tokenizeSemantic(`${a.title} ${a.body}`);
  const tokB = tokenizeSemantic(`${b.title} ${b.body}`);

  if (classA && classB && classA === classB) {
    return overlapCount(tokA, tokB) >= 2 && diceCoefficient(tokA, tokB) >= 0.45;
  }

  return overlapCount(tokA, tokB) >= 3 && diceCoefficient(tokA, tokB) >= 0.7;
}

/**
 * Conservative semantic equivalence check across all four Milestone 4 dimensions:
 * 1. Affected symbol
 * 2. Changed region (file, side, anchor/line overlap)
 * 3. Trigger
 * 4. Underlying effect
 */
export function areClaimsSemanticallyEquivalent(
  a: FindingClaim,
  b: FindingClaim,
): boolean {
  const symA = normalizeSymbol(a.symbol);
  const symB = normalizeSymbol(b.symbol);
  if (symA !== symB) {
    return false;
  }

  if (!regionsMatch(a, b, symA.length > 0)) {
    return false;
  }

  if (!triggersMatch(a, b)) {
    return false;
  }

  if (!effectsMatch(a, b)) {
    return false;
  }

  return true;
}

function dedupeEvidence(refs: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const out: EvidenceRef[] = [];
  for (const ref of refs) {
    const key = `${ref.revision}:${normalizePath(ref.path)}:${ref.line}:${ref.endLine ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

function toProvenance(taskId: string, finding: FindingClaim): ClaimProvenance {
  return {
    taskId,
    fingerprint: finding.fingerprint,
    title: finding.title,
    anchorId: finding.anchorId,
    severity: finding.severity,
    trigger: finding.trigger,
    effect: finding.effect,
    body: finding.body,
    evidence: dedupeEvidence(finding.evidence),
  };
}

interface CandidateBucket {
  representative: FindingClaim;
  candidate: Candidate;
}

export function deduplicateFindings(
  submissions: readonly InvestigatorSubmission[],
): Candidate[] {
  const buckets: CandidateBucket[] = [];
  let nextIndex = 1;

  const sortedSubmissions = [...submissions].sort((a, b) =>
    a.taskId.localeCompare(b.taskId),
  );

  for (const sub of sortedSubmissions) {
    for (const finding of sub.findings) {
      const provenance = toProvenance(sub.taskId, finding);

      const matchedBucket = buckets.find((bucket) =>
        areClaimsSemanticallyEquivalent(bucket.representative, finding),
      );

      if (matchedBucket) {
        const existing = matchedBucket.candidate;
        if (!existing.originatingTaskIds.includes(sub.taskId)) {
          existing.originatingTaskIds.push(sub.taskId);
          existing.originatingTaskIds.sort((a, b) => a.localeCompare(b));
        }

        const fingerprints = existing.mergedFingerprints ?? [existing.fingerprint];
        if (!fingerprints.includes(finding.fingerprint)) {
          fingerprints.push(finding.fingerprint);
        }
        existing.mergedFingerprints = fingerprints;

        const claims = existing.claims ?? [];
        claims.push(provenance);
        existing.claims = claims;

        existing.evidence = dedupeEvidence([
          ...existing.evidence,
          ...finding.evidence,
        ]);

        if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[existing.severity]) {
          existing.severity = finding.severity;
        }
        if (!existing.trigger && finding.trigger) {
          existing.trigger = finding.trigger;
        }
        if (!existing.effect && finding.effect) {
          existing.effect = finding.effect;
        }
        if (!existing.suggestion && finding.suggestion) {
          existing.suggestion = finding.suggestion;
        }
      } else {
        const id = `C${String(nextIndex++).padStart(3, "0")}`;
        const candidate: Candidate = {
          id,
          fingerprint: finding.fingerprint,
          title: finding.title,
          severity: finding.severity,
          anchorId: finding.anchorId,
          location: finding.location,
          symbol: finding.symbol,
          trigger: finding.trigger,
          effect: finding.effect,
          body: finding.body,
          suggestion: finding.suggestion,
          evidence: dedupeEvidence(finding.evidence),
          originatingTaskIds: [sub.taskId],
          mergedFingerprints: [finding.fingerprint],
          claims: [provenance],
        };
        buckets.push({
          representative: finding,
          candidate,
        });
      }
    }
  }

  return buckets.map((b) => b.candidate);
}

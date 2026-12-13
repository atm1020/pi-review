import path from "node:path";
import {
  SCHEMA_VERSION,
  type CoverageReport,
  type ExtractedSymbol,
  type InvestigationLens,
  type PlannedBundle,
  type PlannedInvestigationTask,
  type ReviewPlan,
} from "../contracts/index.js";

export interface FilePlanningEvidence {
  path: string;
  changedLines: number;
  symbols?: readonly ExtractedSymbol[];
  /** Optional diff or source text snippet used for symbol/contract evidence routing. */
  contentSample?: string;
  /** Optional direct relative imports to other files in the repository. */
  imports?: readonly string[];
}

export interface PlanningLimits {
  maxFilesPerBundle: number;
  maxChangedLinesPerBundle: number;
  maxDiscoveryTasks: number;
}

export const DEFAULT_PLANNING_LIMITS: PlanningLimits = {
  maxFilesPerBundle: 30,
  maxChangedLinesPerBundle: 2000,
  maxDiscoveryTasks: 12,
};

export interface PlanReviewOptions {
  coverage: CoverageReport;
  evidenceByFile?: ReadonlyMap<string, FilePlanningEvidence>;
  limits?: Partial<PlanningLimits>;
}

const DATA_INTEGRITY_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:migrations?|migrate|db|database|prisma|drizzle|sql|schemas?|models?|entities|repositories|persistence|storage|store)(?:\/|$)/i,
  /\.(?:sql|prisma)$/i,
];

const DATA_INTEGRITY_CONTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|COLUMN|CONSTRAINT|TRIGGER)\b/i,
  /\b(?:INSERT\s+INTO|DELETE\s+FROM|TRUNCATE\s+TABLE)\b/i,
  /\b(?:BEGIN\s+TRANSACTION|ROLLBACK|SAVEPOINT)\b/i,
  /\b(?:queryInterface|pgTable|sqliteTable|mysqlTable|createTable|addColumn|dropColumn|knex\.|prisma\.\w+\.(?:create|update|delete|upsert|\$transaction))\b/,
  /@(?:Entity|Table|Column|PrimaryGeneratedColumn)\b/,
];

const API_COMPATIBILITY_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:api|routes?|routers?|controllers?|handlers?|endpoints?|contracts?|public|sdk|openapi|swagger|graphql)(?:\/|$)/i,
  /\.(?:proto|graphql|gql)$/i,
  /(?:^|\/)(?:openapi|swagger)[^/]*\.(?:ya?ml|json)$/i,
  /^(?:src\/)?index\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i,
  /(?:^|\/)package\.json$/i,
];

const API_COMPATIBILITY_CONTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:app|router|server)\.(?:get|post|put|patch|delete|all)\s*\(/,
  /@(?:Get|Post|Put|Patch|Delete|Controller|ApiResponse)\s*\(/,
  /\bexport\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/,
  /\b(?:defineRoute|createEndpoint|registerRoute)\s*\(/,
  /^\s*(?:rpc|service|message)\s+[A-Za-z_]\w*/m,
  /^\s*type\s+(?:Query|Mutation|Subscription)\b/m,
];

const API_CONTRACT_SYMBOL_SUFFIX = /(?:Contract|Schema|Request|Response|Dto|DTO|Endpoint|Api)$/;

const LENS_PRIORITY_ORDER: readonly InvestigationLens[] = [
  "correctness",
  "regression",
  "data_integrity",
  "api_compatibility",
];

function evaluateFileLensRouting(
  filePath: string,
  evidence: FilePlanningEvidence | undefined,
): { dataIntegrity: string[]; apiCompatibility: string[] } {
  const normalized = filePath.replace(/\\/g, "/");
  const dataIntegrity: string[] = [];
  const apiCompatibility: string[] = [];

  if (DATA_INTEGRITY_PATH_PATTERNS.some((re) => re.test(normalized))) {
    dataIntegrity.push(`data_integrity: persistence/schema path "${normalized}"`);
  }

  if (API_COMPATIBILITY_PATH_PATTERNS.some((re) => re.test(normalized))) {
    apiCompatibility.push(`api_compatibility: public API/contract path "${normalized}"`);
  }

  const symbols = evidence?.symbols ?? [];
  for (const sym of symbols) {
    if (sym.kind === "sql_object") {
      dataIntegrity.push(
        `data_integrity: SQL schema symbol "${sym.name}" in "${normalized}"`,
      );
    }
    if (sym.kind === "route") {
      apiCompatibility.push(
        `api_compatibility: route symbol "${sym.name}" in "${normalized}"`,
      );
    }
    if (sym.exported && API_CONTRACT_SYMBOL_SUFFIX.test(sym.name)) {
      apiCompatibility.push(
        `api_compatibility: exported contract symbol "${sym.name}" in "${normalized}"`,
      );
    }
  }

  const sample = evidence?.contentSample ?? "";
  if (sample.length > 0) {
    if (
      dataIntegrity.length === 0 &&
      DATA_INTEGRITY_CONTENT_PATTERNS.some((re) => re.test(sample))
    ) {
      dataIntegrity.push(
        `data_integrity: persistence/migration pattern in "${normalized}"`,
      );
    }
    if (
      apiCompatibility.length === 0 &&
      API_COMPATIBILITY_CONTENT_PATTERNS.some((re) => re.test(sample))
    ) {
      apiCompatibility.push(
        `api_compatibility: route/contract pattern in "${normalized}"`,
      );
    }
  }

  return { dataIntegrity, apiCompatibility };
}

interface RawGroup {
  groupKey: string;
  files: string[];
}

/**
 * Groups eligible files deterministically by direct import relationships between
 * changed files, falling back to top-level directory grouping for unrelated files.
 */
function groupEligibleFiles(
  eligibleFiles: readonly string[],
  evidenceByFile?: ReadonlyMap<string, FilePlanningEvidence>,
): RawGroup[] {
  const sorted = [...new Set(eligibleFiles)].sort((a, b) => a.localeCompare(b));
  if (sorted.length === 0) return [];

  const eligibleSet = new Set(sorted);
  const parent = new Map<string, string>();
  for (const f of sorted) parent.set(f, f);

  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let node = x;
    while (parent.get(node) !== cur) {
      const next = parent.get(node)!;
      parent.set(node, cur);
      node = next;
    }
    return cur;
  };

  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra.localeCompare(rb) < 0) {
      parent.set(rb, ra);
    } else {
      parent.set(ra, rb);
    }
  };

  // Connect files that directly import one another
  if (evidenceByFile) {
    for (const file of sorted) {
      const ev = evidenceByFile.get(file);
      for (const imp of ev?.imports ?? []) {
        if (eligibleSet.has(imp)) {
          union(file, imp);
        }
      }
    }
  }

  // Connect co-changed sibling config/schema/i18n files sharing a stem (e.g.
  // messages_en.json + messages_zh.json, invoice.ts + invoice.schema.json).
  // Never merge unrelated source files across different directories just for sharing a basename (e.g. modA/service.ts + modB/service.ts).
  const LOCALE_SUFFIX_RE =
    /[_-](?:en|zh|fr|de|es|ja|ko|pt|ru|it|nl|pl|sv|tr|ar|hi)(?:[_-][a-z]{2})?$/;
  const COMPANION_EXT_RE =
    /\.(?:schema|config)\.[^.]+$|\.(?:json|ya?ml|toml|properties|proto|graphql|gql)$/;

  const bySiblingFamily = new Map<
    string,
    Array<{ file: string; isCompanionOrLocale: boolean }>
  >();
  for (const file of sorted) {
    const base = path.posix.basename(file).toLowerCase();
    const withoutExt = base
      .replace(/\.(?:schema|config|spec|test|d)\.[^.]+$/, "")
      .replace(/\.[^.]+$/, "");
    const hasLocale = LOCALE_SUFFIX_RE.test(withoutExt);
    const stem = withoutExt.replace(LOCALE_SUFFIX_RE, "");
    const isCompanionOrLocale = hasLocale || COMPANION_EXT_RE.test(base);
    if (stem.length >= 3 && stem !== "index" && stem !== "main" && stem !== "app") {
      const list = bySiblingFamily.get(stem) ?? [];
      list.push({ file, isCompanionOrLocale });
      bySiblingFamily.set(stem, list);
    }
  }
  for (const famFiles of bySiblingFamily.values()) {
    const hasCompanion = famFiles.some((f) => f.isCompanionOrLocale);
    if (hasCompanion && famFiles.length > 1 && famFiles.length <= 6) {
      const first = famFiles[0]!.file;
      for (let i = 1; i < famFiles.length; i += 1) {
        union(first, famFiles[i]!.file);
      }
    }
  }

  // Group files in the same directory when not already linked elsewhere
  const byDir = new Map<string, string[]>();
  for (const file of sorted) {
    const dir = path.posix.dirname(file);
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }
  for (const dirFiles of byDir.values()) {
    const first = dirFiles[0];
    if (!first) continue;
    for (let i = 1; i < dirFiles.length; i += 1) {
      union(first, dirFiles[i]!);
    }
  }

  const clusters = new Map<string, string[]>();
  for (const file of sorted) {
    const root = find(file);
    const list = clusters.get(root) ?? [];
    list.push(file);
    clusters.set(root, list);
  }

  const groups: RawGroup[] = [];
  for (const files of clusters.values()) {
    files.sort((a, b) => a.localeCompare(b));
    groups.push({
      groupKey: path.posix.dirname(files[0]!),
      files,
    });
  }

  groups.sort((a, b) => a.files[0]!.localeCompare(b.files[0]!));
  return groups;
}

/**
 * Deterministically plans multi-lens investigation tasks from coverage dispositions
 * and file/symbol evidence. Splits large bundles, assigns stable task IDs, and
 * records overflow so no eligible file silently disappears.
 */
export function planReview(options: PlanReviewOptions): ReviewPlan {
  const limits: PlanningLimits = {
    ...DEFAULT_PLANNING_LIMITS,
    ...options.limits,
  };

  const dispositionByPath = new Map(
    options.coverage.files.map((f) => [f.path, f]),
  );

  const eligibleFiles = [...new Set(options.coverage.eligibleFiles)].sort((a, b) =>
    a.localeCompare(b),
  );

  if (eligibleFiles.length === 0) {
    return {
      schemaVersion: SCHEMA_VERSION,
      snapshotId: options.coverage.snapshotId,
      plannerVersion: "deterministic-v1",
      limits,
      bundles: [],
      tasks: [],
      overflow: {
        hasOverflow: false,
        droppedTaskCount: 0,
        droppedTasks: [],
        uncoveredEligibleFiles: [],
        partiallyCoveredEligibleFiles: [],
        reasons: [],
      },
      accountedEligibleFiles: [],
    };
  }

  const getChangedLines = (filePath: string): number => {
    const ev = options.evidenceByFile?.get(filePath);
    if (ev) return ev.changedLines;
    const disp = dispositionByPath.get(filePath);
    return disp ? disp.addedLines + disp.deletedLines : 0;
  };

  const totalChangedLines = eligibleFiles.reduce(
    (sum, f) => sum + getChangedLines(f),
    0,
  );

  // Hybrid strategy: when the entire change fits within bundle limits (normal PRs),
  // keep all eligible files in one whole-change bundle so each lens reviews the full PR
  // with cross-directory visibility and zero overflow. Only split by imports/siblings/dirs
  // on large PRs that exceed the bundle thresholds.
  const fitsSingleWholeChangeBundle =
    eligibleFiles.length <= limits.maxFilesPerBundle &&
    totalChangedLines <= limits.maxChangedLinesPerBundle;

  const rawGroups: RawGroup[] = fitsSingleWholeChangeBundle
    ? [{ groupKey: ".", files: eligibleFiles }]
    : groupEligibleFiles(eligibleFiles, options.evidenceByFile);

  // Bin-pack small directory groups together so large PRs produce a few balanced bundles
  // (e.g. 2-3 bundles covering both correctness & regression) instead of 12+ tiny 1-file bundles
  // that overflow the discovery cap and starve secondary lenses.
  const groups: RawGroup[] = [];
  if (fitsSingleWholeChangeBundle || limits.maxFilesPerBundle <= 1) {
    groups.push(...rawGroups);
  } else {
    let packedFiles: string[] = [];
    let packedLines = 0;
    const flushPacked = () => {
      if (packedFiles.length === 0) return;
      packedFiles.sort((a, b) => a.localeCompare(b));
      groups.push({
        groupKey: path.posix.dirname(packedFiles[0]!),
        files: packedFiles,
      });
      packedFiles = [];
      packedLines = 0;
    };

    for (const g of rawGroups) {
      const gLines = g.files.reduce((sum, f) => sum + getChangedLines(f), 0);
      if (
        packedFiles.length > 0 &&
        (packedFiles.length + g.files.length > limits.maxFilesPerBundle ||
          packedLines + gLines > limits.maxChangedLinesPerBundle)
      ) {
        flushPacked();
      }
      if (
        g.files.length > limits.maxFilesPerBundle ||
        gLines > limits.maxChangedLinesPerBundle
      ) {
        flushPacked();
        groups.push(g);
      } else {
        packedFiles.push(...g.files);
        packedLines += gLines;
      }
    }
    flushPacked();
  }
  const bundles: PlannedBundle[] = [];
  let bundleSeq = 1;

  for (const group of groups) {
    const chunks: string[][] = [];
    let currentChunk: string[] = [];
    let currentLines = 0;

    for (const file of group.files) {
      const fileLines = getChangedLines(file);
      const exceedsFiles = currentChunk.length >= limits.maxFilesPerBundle;
      const exceedsLines =
        currentChunk.length > 0 &&
        currentLines + fileLines > limits.maxChangedLinesPerBundle;

      if (exceedsFiles || exceedsLines) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentLines = 0;
      }
      currentChunk.push(file);
      currentLines += fileLines;
    }
    if (currentChunk.length > 0) {
      chunks.push(currentChunk);
    }

    const wasSplit = chunks.length > 1;
    for (const chunk of chunks) {
      const bundleId = `bundle-${String(bundleSeq++).padStart(2, "0")}`;
      const chunkLines = chunk.reduce((sum, f) => sum + getChangedLines(f), 0);

      const dataReasons = new Set<string>();
      const apiReasons = new Set<string>();

      for (const file of chunk) {
        const routed = evaluateFileLensRouting(
          file,
          options.evidenceByFile?.get(file),
        );
        for (const r of routed.dataIntegrity) dataReasons.add(r);
        for (const r of routed.apiCompatibility) apiReasons.add(r);
      }

      const lenses: InvestigationLens[] = ["correctness", "regression"];
      if (dataReasons.size > 0) lenses.push("data_integrity");
      if (apiReasons.size > 0) lenses.push("api_compatibility");

      const routingReasons = [
        "correctness: default multi-agent lens",
        "regression: default multi-agent lens",
        ...[...dataReasons].sort((a, b) => a.localeCompare(b)),
        ...[...apiReasons].sort((a, b) => a.localeCompare(b)),
      ];

      bundles.push({
        bundleId,
        scopes: chunk,
        changedLines: chunkLines,
        lenses,
        routingReasons,
        ...(wasSplit ? { splitFromGroup: group.groupKey } : {}),
      });
    }
  }

  // Generate candidate tasks in deterministic lens-priority order so tight limits
  // maximize file coverage across bundles before assigning secondary lenses.
  const allCandidateTasks: PlannedInvestigationTask[] = [];
  let taskSeq = 1;

  for (const lens of LENS_PRIORITY_ORDER) {
    for (const bundle of bundles) {
      if (!bundle.lenses.includes(lens)) continue;
      const lensReasons = bundle.routingReasons.filter((r) =>
        r.startsWith(`${lens}:`),
      );
      allCandidateTasks.push({
        taskId: `inv-${String(taskSeq++).padStart(2, "0")}-${lens}`,
        bundleId: bundle.bundleId,
        lens,
        scopes: [...bundle.scopes],
        routingReasons: lensReasons,
      });
    }
  }

  const scheduledTasks = allCandidateTasks.slice(0, limits.maxDiscoveryTasks);
  const droppedTasks = allCandidateTasks.slice(limits.maxDiscoveryTasks);

  const scheduledFileSet = new Set<string>();
  for (const task of scheduledTasks) {
    for (const f of task.scopes) scheduledFileSet.add(f);
  }

  const droppedFileSet = new Set<string>();
  for (const task of droppedTasks) {
    for (const f of task.scopes) droppedFileSet.add(f);
  }

  const uncoveredEligibleFiles = eligibleFiles.filter(
    (f) => !scheduledFileSet.has(f),
  );
  const partiallyCoveredEligibleFiles = eligibleFiles.filter(
    (f) => scheduledFileSet.has(f) && droppedFileSet.has(f),
  );

  const overflowReasons: string[] = [];
  if (droppedTasks.length > 0) {
    overflowReasons.push(
      `Planned ${allCandidateTasks.length} discovery tasks, exceeding limit of ${limits.maxDiscoveryTasks}; ${droppedTasks.length} task(s) recorded in overflow.`,
    );
  }
  if (uncoveredEligibleFiles.length > 0) {
    overflowReasons.push(
      `${uncoveredEligibleFiles.length} eligible file(s) received zero scheduled tasks due to discovery task limit.`,
    );
  }

  const accountedSet = new Set<string>([
    ...scheduledFileSet,
    ...uncoveredEligibleFiles,
  ]);
  const accountedEligibleFiles = [...accountedSet].sort((a, b) =>
    a.localeCompare(b),
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    snapshotId: options.coverage.snapshotId,
    plannerVersion: "deterministic-v1",
    limits,
    bundles,
    tasks: scheduledTasks,
    overflow: {
      hasOverflow: droppedTasks.length > 0,
      droppedTaskCount: droppedTasks.length,
      droppedTasks,
      uncoveredEligibleFiles,
      partiallyCoveredEligibleFiles,
      reasons: overflowReasons,
    },
    accountedEligibleFiles,
  };
}

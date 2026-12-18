import type {
  Issue,
  IssueCategory,
  IssueSeverity,
  IssueSource,
  JavaScriptIssueMetadata,
  NetworkIssueMetadata,
  NetworkResourceType,
} from "../shared/types";

/**
 * Numeric priority rank derived from IssueSeverity (1 = highest priority).
 */
export type PriorityRank = 1 | 2 | 3 | 4;

/**
 * Optional caller-supplied impact signals that supplement issue metadata
 * when scoring severity and priority.
 */
export interface IssueImpactContext {
  blocksPrimaryFlow?: boolean;
  affectsCoreAsset?: boolean;
  userFacingFailure?: boolean;
}

/**
 * Explainable output produced by the deterministic severity and priority engine.
 */
export interface SeverityScoreResult {
  severity: IssueSeverity;
  priorityScore: number;
  priorityRank: PriorityRank;
  reasons: readonly string[];
}

const MAJOR_JS_ERROR_TYPES: ReadonlySet<string> = new Set([
  "TypeError",
  "ReferenceError",
]);

const BREAKING_JS_ERROR_TYPES: ReadonlySet<string> = new Set([
  "TypeError",
  "ReferenceError",
  "SyntaxError",
  "RangeError",
]);

const MINOR_ISOLATED_JS_ERROR_TYPES: ReadonlySet<string> = new Set([
  "URIError",
  "EvalError",
  "AbortError",
]);

const IMPORTANT_SERVER_STATUS_CODES: ReadonlySet<number> = new Set([
  500, 502, 503, 504,
]);

const CORE_NETWORK_RESOURCES: ReadonlySet<NetworkResourceType> = new Set([
  "document",
  "script",
  "wasm",
  "manifest",
]);

const NON_CRITICAL_NETWORK_RESOURCES: ReadonlySet<NetworkResourceType> =
  new Set([
    "image",
    "media",
    "font",
    "texttrack",
    "prefetch",
    "ping",
    "csp-violation-report",
  ]);

const BACKGROUND_NOISE_RESOURCES: ReadonlySet<NetworkResourceType> = new Set([
  "ping",
  "csp-violation-report",
  "prefetch",
]);

const MUTATING_HTTP_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const PROBE_HTTP_METHODS: ReadonlySet<string> = new Set(["HEAD", "OPTIONS"]);

const DEFAULT_UNKNOWN_SCORE = 45;
const CRITICAL_THRESHOLD = 85;
const HIGH_THRESHOLD = 60;
const MEDIUM_THRESHOLD = 35;

interface OccurrenceAssessment {
  count: number;
  reliable: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIssueSource(value: unknown): value is IssueSource {
  return value === "javascript" || value === "network";
}

function isValidIssueCategory(value: unknown): value is IssueCategory {
  return (
    value === "runtime-error" ||
    value === "unhandled-rejection" ||
    value === "client-error" ||
    value === "server-error" ||
    value === "network-failure"
  );
}

function assessOccurrenceCount(rawCount: unknown): OccurrenceAssessment {
  if (
    typeof rawCount === "number" &&
    Number.isFinite(rawCount) &&
    Number.isInteger(rawCount) &&
    rawCount >= 1
  ) {
    return { count: rawCount, reliable: true };
  }
  return { count: 1, reliable: false };
}

function clampScore(score: number): number {
  if (!Number.isFinite(score)) {
    return DEFAULT_UNKNOWN_SCORE;
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

function mapScoreToSeverity(score: number): {
  severity: IssueSeverity;
  priorityRank: PriorityRank;
} {
  if (score >= CRITICAL_THRESHOLD) {
    return { severity: "critical", priorityRank: 1 };
  }
  if (score >= HIGH_THRESHOLD) {
    return { severity: "high", priorityRank: 2 };
  }
  if (score >= MEDIUM_THRESHOLD) {
    return { severity: "medium", priorityRank: 3 };
  }
  return { severity: "low", priorityRank: 4 };
}

function applyContextAdjustments(
  score: number,
  reasons: string[],
  context?: IssueImpactContext
): number {
  if (!context) {
    return score;
  }

  let next = score;
  if (context.blocksPrimaryFlow === true) {
    next += 20;
    reasons.push("Impact context indicates primary application flow is blocked (+20).");
  }
  if (context.affectsCoreAsset === true) {
    next += 10;
    reasons.push("Impact context indicates a core asset is affected (+10).");
  } else if (context.affectsCoreAsset === false) {
    next -= 15;
    reasons.push("Impact context indicates non-core asset scope (-15).");
  }
  if (context.userFacingFailure === false) {
    next -= 15;
    reasons.push("Impact context indicates failure is not user-facing (-15).");
  }

  return next;
}

function scoreJavaScriptIssue(
  issue: Partial<Issue>,
  category: IssueCategory,
  occurrence: OccurrenceAssessment,
  context?: IssueImpactContext
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  const meta: JavaScriptIssueMetadata | undefined =
    issue.metadata?.kind === "javascript" ? issue.metadata : undefined;

  const errorSource =
    meta?.errorSource ??
    (category === "unhandled-rejection"
      ? "unhandled-rejection"
      : "uncaught-error");
  const errorType =
    typeof meta?.errorType === "string" && meta.errorType.trim()
      ? meta.errorType.trim()
      : undefined;
  const hasLocationOrStack = Boolean(
    (typeof meta?.stack === "string" && meta.stack.trim()) ||
      (typeof meta?.filename === "string" && meta.filename.trim())
  );

  let score: number;
  let isUnknownOrGeneric = false;

  if (!meta) {
    isUnknownOrGeneric = true;
    score = DEFAULT_UNKNOWN_SCORE;
    reasons.push(
      "Missing JavaScript metadata; defaulting to medium baseline until sufficient evidence is available (45)."
    );
  } else if (errorType === "SyntaxError") {
    score = 72;
    reasons.push(
      "SyntaxError prevents script parsing or execution; high baseline (72)."
    );
  } else if (errorType && MAJOR_JS_ERROR_TYPES.has(errorType)) {
    score = errorSource === "unhandled-rejection" ? 62 : 65;
    reasons.push(
      `Major ${errorType} (${errorSource}) defaults to high severity (${score}).`
    );
  } else if (errorType === "RangeError") {
    score = 58;
    reasons.push("RangeError defaults to upper-medium baseline (58).");
  } else if (errorType && MINOR_ISOLATED_JS_ERROR_TYPES.has(errorType)) {
    if (occurrence.count === 1 && context?.blocksPrimaryFlow !== true) {
      score = 30;
      reasons.push(
        `Isolated ${errorType} without primary-flow impact defaults to low severity (30).`
      );
    } else {
      score = 48;
      reasons.push(
        `Recurring or impactful ${errorType} defaults to medium baseline (48).`
      );
    }
  } else {
    isUnknownOrGeneric = true;
    score = DEFAULT_UNKNOWN_SCORE;
    reasons.push(
      errorType
        ? `Unclassified JavaScript error type (${errorType}); defaulting to medium baseline (45).`
        : "Unknown or generic JavaScript error; defaulting to medium baseline until sufficient evidence is available (45)."
    );
  }

  if (!occurrence.reliable) {
    reasons.push(
      "Occurrence count was missing or unreliable; treating as single occurrence."
    );
  } else if (occurrence.count >= 5) {
    const bonus = isUnknownOrGeneric ? 12 : 18;
    score += bonus;
    reasons.push(
      `High reliable repetition (${occurrence.count} occurrences) increases priority (+${bonus}).`
    );
  } else if (occurrence.count >= 3) {
    const bonus = isUnknownOrGeneric ? 8 : 15;
    score += bonus;
    reasons.push(
      `Repeated failure (${occurrence.count} occurrences) increases priority (+${bonus}).`
    );
  } else if (occurrence.count === 2) {
    score += 6;
    reasons.push("Recurring failure (2 occurrences) adds +6.");
  }

  if (
    errorType &&
    BREAKING_JS_ERROR_TYPES.has(errorType) &&
    errorSource === "uncaught-error" &&
    hasLocationOrStack &&
    occurrence.reliable &&
    occurrence.count >= 3
  ) {
    score += 5;
    reasons.push(
      "Repeated uncaught runtime failure is corroborated by stack/source location evidence (+5)."
    );
  } else if (
    errorType &&
    MAJOR_JS_ERROR_TYPES.has(errorType) &&
    errorSource === "unhandled-rejection" &&
    hasLocationOrStack &&
    occurrence.reliable &&
    occurrence.count >= 5
  ) {
    score += 5;
    reasons.push(
      "High-frequency unhandled rejection is corroborated by stack/source location evidence (+5)."
    );
  }

  score = applyContextAdjustments(score, reasons, context);

  // Guardrail: unknown/generic JS issues without explicit flow-blocking evidence
  // should not escalate to Critical on occurrence count alone.
  if (isUnknownOrGeneric && context?.blocksPrimaryFlow !== true) {
    const cap = hasLocationOrStack && occurrence.count >= 3 ? 75 : 59;
    if (score > cap) {
      score = cap;
      reasons.push(
        `Capped unknown/generic issue at ${cap} due to limited error-type evidence.`
      );
    }
  }

  return { score, reasons };
}

function isValidHttpStatusCode(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

function scoreNetworkIssue(
  issue: Partial<Issue>,
  category: IssueCategory,
  occurrence: OccurrenceAssessment,
  context?: IssueImpactContext
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  const meta: NetworkIssueMetadata | undefined =
    issue.metadata?.kind === "network" ? issue.metadata : undefined;

  if (!meta) {
    let score = DEFAULT_UNKNOWN_SCORE;
    reasons.push(
      "Missing network metadata; defaulting to medium baseline until sufficient evidence is available (45)."
    );
    score = applyContextAdjustments(score, reasons, context);
    return { score, reasons };
  }

  const statusCode = isValidHttpStatusCode(meta.statusCode)
    ? meta.statusCode
    : undefined;
  const resourceType = meta.resourceType ?? "unknown";
  const method = (meta.method ?? "GET").toUpperCase();
  let score: number;
  let cap: number | undefined;

  if (category === "server-error") {
    if (statusCode === undefined) {
      score = 50;
      cap = 75;
      reasons.push(
        "Server error without a valid HTTP status code defaults to medium baseline (50)."
      );
    } else {
      const isImportantStatus = IMPORTANT_SERVER_STATUS_CODES.has(statusCode);
      score = isImportantStatus ? 70 : 65;
      reasons.push(
        `HTTP ${statusCode} server error defaults to high severity (${score}).`
      );

      if (NON_CRITICAL_NETWORK_RESOURCES.has(resourceType)) {
        score -= 15;
        reasons.push(
          `Non-critical resource type (${resourceType}) reduces impact (-15).`
        );
      } else if (CORE_NETWORK_RESOURCES.has(resourceType)) {
        score += 8;
        reasons.push(
          `Core application resource (${resourceType}) increases impact (+8).`
        );
      }
    }
  } else if (category === "network-failure") {
    score = 70;
    reasons.push(
      "Confirmed transport/DNS network failure defaults to high severity (70)."
    );

    if (
      BACKGROUND_NOISE_RESOURCES.has(resourceType) &&
      occurrence.count === 1 &&
      context?.blocksPrimaryFlow !== true
    ) {
      score -= 40;
      reasons.push(
        `Isolated background resource failure (${resourceType}) reduces severity to low (-40).`
      );
    } else if (
      NON_CRITICAL_NETWORK_RESOURCES.has(resourceType) &&
      occurrence.count === 1 &&
      context?.blocksPrimaryFlow !== true
    ) {
      score -= 25;
      reasons.push(
        `Isolated non-critical resource failure (${resourceType}) reduces impact (-25).`
      );
    } else if (CORE_NETWORK_RESOURCES.has(resourceType)) {
      score += 8;
      reasons.push(
        `Core application resource (${resourceType}) increases impact (+8).`
      );
    }
  } else if (category === "client-error") {
    if (statusCode === undefined) {
      score = DEFAULT_UNKNOWN_SCORE;
      cap = 75;
      reasons.push(
        "Client error without a valid HTTP status code defaults to medium baseline (45)."
      );
    } else {
      if (statusCode === 401 || statusCode === 403) {
        score = 50;
        reasons.push(
          `HTTP ${statusCode} authorization/permission error defaults to medium severity (50).`
        );
      } else if (statusCode === 429) {
        score = 48;
        reasons.push(
          "HTTP 429 rate-limit error defaults to medium severity (48)."
        );
      } else {
        score = 45;
        reasons.push(
          `HTTP ${statusCode} client error defaults to medium severity (45).`
        );
      }

      if (
        NON_CRITICAL_NETWORK_RESOURCES.has(resourceType) &&
        occurrence.count === 1 &&
        context?.blocksPrimaryFlow !== true
      ) {
        score -= 18;
        reasons.push(
          `Isolated non-critical resource (${resourceType}) reduces severity to low (-18).`
        );
      } else if (
        PROBE_HTTP_METHODS.has(method) &&
        statusCode !== 401 &&
        statusCode !== 403 &&
        occurrence.count === 1 &&
        context?.blocksPrimaryFlow !== true
      ) {
        score -= 15;
        reasons.push(
          `Isolated ${method} probe failure reduces severity to low (-15).`
        );
      } else if (CORE_NETWORK_RESOURCES.has(resourceType)) {
        score += 18;
        reasons.push(
          `Core application resource (${resourceType}) client error increases impact (+18).`
        );
      } else if (
        MUTATING_HTTP_METHODS.has(method) &&
        (statusCode === 401 || statusCode === 403 || statusCode === 429)
      ) {
        score += 5;
        reasons.push(
          `Mutating ${method} request increases impact slightly (+5).`
        );
      }

      if (
        context?.blocksPrimaryFlow !== true &&
        !CORE_NETWORK_RESOURCES.has(resourceType)
      ) {
        cap = 80;
      }
    }
  } else {
    score = DEFAULT_UNKNOWN_SCORE;
    cap = 75;
    reasons.push(
      "Unrecognized network issue category; defaulting to medium baseline (45)."
    );
  }

  if (!occurrence.reliable) {
    reasons.push(
      "Occurrence count was missing or unreliable; treating as single occurrence."
    );
  } else if (category === "server-error" || category === "network-failure") {
    if (occurrence.count >= 5) {
      score += 15;
      reasons.push(
        `High repetition (${occurrence.count} occurrences) increases priority (+15).`
      );
    } else if (occurrence.count >= 3) {
      score += 10;
      reasons.push(
        `Repeated failure (${occurrence.count} occurrences) increases priority (+10).`
      );
    } else if (occurrence.count === 2) {
      score += 7;
      reasons.push("Recurring failure (2 occurrences) adds +7.");
    }
  } else if (category === "client-error") {
    if (occurrence.count >= 5) {
      score += 18;
      reasons.push(
        `High repetition (${occurrence.count} occurrences) increases priority (+18).`
      );
    } else if (occurrence.count >= 3) {
      score += 15;
      reasons.push(
        `Repeated failure (${occurrence.count} occurrences) increases priority (+15).`
      );
    } else if (occurrence.count === 2) {
      score += 5;
      reasons.push("Recurring failure (2 occurrences) adds +5.");
    }
  }

  score = applyContextAdjustments(score, reasons, context);

  if (cap !== undefined && score > cap) {
    score = cap;
    reasons.push(`Capped score at ${cap} based on issue category and scope.`);
  }

  return { score, reasons };
}

/**
 * Deterministically computes severity, numeric priority score (0-100),
 * priority rank (1-4), and explainable scoring reasons for a unified Issue.
 */
export function scoreIssueSeverity(
  issue: Partial<Issue>,
  context?: IssueImpactContext
): SeverityScoreResult {
  if (!isPlainObject(issue)) {
    return {
      severity: "medium",
      priorityScore: DEFAULT_UNKNOWN_SCORE,
      priorityRank: 3,
      reasons: [
        "Missing or malformed issue payload; defaulting to medium severity until sufficient evidence is available (45).",
      ],
    };
  }

  const occurrence = assessOccurrenceCount(issue.occurrenceCount);
  const source = isValidIssueSource(issue.source) ? issue.source : undefined;
  const category = isValidIssueCategory(issue.category)
    ? issue.category
    : undefined;

  let rawScore: number;
  let reasons: string[];

  if (!source || !category) {
    reasons = [
      "Missing or unrecognized issue source/category; defaulting to medium baseline until sufficient evidence is available (45).",
    ];
    rawScore = applyContextAdjustments(DEFAULT_UNKNOWN_SCORE, reasons, context);
    if (context?.blocksPrimaryFlow !== true && rawScore > 59) {
      rawScore = 59;
      reasons.push(
        "Capped unknown issue at 59 due to missing source/category evidence."
      );
    }
  } else if (source === "javascript") {
    ({ score: rawScore, reasons } = scoreJavaScriptIssue(
      issue,
      category,
      occurrence,
      context
    ));
  } else {
    ({ score: rawScore, reasons } = scoreNetworkIssue(
      issue,
      category,
      occurrence,
      context
    ));
  }

  const priorityScore = clampScore(rawScore);
  const { severity, priorityRank } = mapScoreToSeverity(priorityScore);

  return {
    severity,
    priorityScore,
    priorityRank,
    reasons,
  };
}

/**
 * Returns a new Issue copy with its severity updated by the deterministic
 * severity scoring engine without mutating the input.
 */
export function applyIssueSeverity(
  issue: Issue,
  context?: IssueImpactContext
): Issue {
  const result = scoreIssueSeverity(issue, context);
  return {
    ...issue,
    severity: result.severity,
  };
}

/**
 * Applies deterministic severity scoring to a list of unified Issue records
 * without deduplication.
 */
export function applyIssuesSeverity(
  issues: readonly Issue[],
  context?: IssueImpactContext
): Issue[] {
  if (!Array.isArray(issues)) {
    return [];
  }
  return issues.map((issue) => applyIssueSeverity(issue, context));
}

/**
 * Applies deterministic severity scoring and sorts issues by priorityScore
 * descending (breaking ties deterministically by timestamp descending, then id).
 */
export function prioritizeIssues(
  issues: readonly Issue[],
  context?: IssueImpactContext
): Issue[] {
  if (!Array.isArray(issues)) {
    return [];
  }

  return issues
    .map((issue) => {
      const scored = scoreIssueSeverity(issue, context);
      return {
        issue: {
          ...issue,
          severity: scored.severity,
        },
        priorityScore: scored.priorityScore,
      };
    })
    .sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) {
        return b.priorityScore - a.priorityScore;
      }
      if (b.issue.timestamp !== a.issue.timestamp) {
        return b.issue.timestamp - a.issue.timestamp;
      }
      return a.issue.id.localeCompare(b.issue.id);
    })
    .map((entry) => entry.issue);
}

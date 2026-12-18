import { sanitizeErrorText, sanitizeFilename } from "../shared/messaging";
import type {
  ErrorSeverity,
  ErrorStatus,
  Issue,
  IssueCategory,
  IssueSeverity,
  IssueStatus,
  JavaScriptErrorRecord,
  JavaScriptErrorSource,
  JavaScriptIssueMetadata,
} from "../shared/types";

type KnownJavaScriptErrorName =
  | "ReferenceError"
  | "TypeError"
  | "SyntaxError"
  | "RangeError"
  | "URIError"
  | "EvalError";

interface ErrorDescriptor {
  title: string;
  explanation: string;
}

const KNOWN_ERROR_DESCRIPTORS: Readonly<
  Record<KnownJavaScriptErrorName, ErrorDescriptor>
> = {
  ReferenceError: {
    title: "Reference Error",
    explanation:
      "Code attempted to access a variable or identifier that is not declared or is out of scope.",
  },
  TypeError: {
    title: "Type Error",
    explanation:
      "An operation, function call, or property access was performed on a value of an incompatible type (such as null or undefined).",
  },
  SyntaxError: {
    title: "Syntax Error",
    explanation:
      "JavaScript code could not be parsed because it violates language syntax rules.",
  },
  RangeError: {
    title: "Range Error",
    explanation:
      "A numeric argument, collection length, or recursive call depth exceeded the allowed range.",
  },
  URIError: {
    title: "URI Error",
    explanation:
      "A URI handling function (such as decodeURIComponent or encodeURI) received a malformed URI sequence.",
  },
  EvalError: {
    title: "Eval Error",
    explanation:
      "An error occurred in the global eval() execution context or usage.",
  },
};

const UNHANDLED_REJECTION_DESCRIPTOR: ErrorDescriptor = {
  title: "Unhandled Promise Rejection",
  explanation:
    "A Promise rejected without a rejection handler (.catch() or try/catch around await).",
};

const UNKNOWN_ERROR_DESCRIPTOR: ErrorDescriptor = {
  title: "Unknown JavaScript Error",
  explanation:
    "An uncaught JavaScript runtime exception occurred without a specific built-in error type.",
};

const SEVERITY_MAP: Readonly<Record<ErrorSeverity, IssueSeverity>> = {
  Critical: "critical",
  High: "high",
  Medium: "medium",
  Low: "low",
};

const STATUS_MAP: Readonly<Record<ErrorStatus, IssueStatus>> = {
  Pending: "pending",
  Resolved: "resolved",
};

const MESSAGE_PREFIX_PATTERN =
  /^(?:Uncaught\s+)?(ReferenceError|TypeError|SyntaxError|RangeError|URIError|EvalError)\b/;

function isKnownJavaScriptErrorName(
  value: string
): value is KnownJavaScriptErrorName {
  return value in KNOWN_ERROR_DESCRIPTORS;
}

function normalizeErrorSource(source: unknown): JavaScriptErrorSource {
  return source === "unhandled-rejection"
    ? "unhandled-rejection"
    : "uncaught-error";
}

function resolveErrorType(
  rawErrorType: unknown,
  message: string
): string | undefined {
  if (typeof rawErrorType === "string") {
    const trimmed = sanitizeErrorText(rawErrorType, 80);
    if (trimmed) {
      return trimmed;
    }
  }

  const prefixMatch = MESSAGE_PREFIX_PATTERN.exec(message);
  if (prefixMatch?.[1]) {
    return prefixMatch[1];
  }

  return undefined;
}

function resolveDescriptor(
  source: JavaScriptErrorSource,
  errorType?: string
): ErrorDescriptor {
  if (source === "unhandled-rejection") {
    if (errorType && isKnownJavaScriptErrorName(errorType)) {
      const known = KNOWN_ERROR_DESCRIPTORS[errorType];
      return {
        title: `Unhandled Promise Rejection (${errorType})`,
        explanation: `${UNHANDLED_REJECTION_DESCRIPTOR.explanation} Underlying ${errorType}: ${known.explanation}`,
      };
    }

    if (errorType && errorType !== "Error") {
      return {
        title: `Unhandled Promise Rejection (${errorType})`,
        explanation: UNHANDLED_REJECTION_DESCRIPTOR.explanation,
      };
    }

    return UNHANDLED_REJECTION_DESCRIPTOR;
  }

  if (errorType && isKnownJavaScriptErrorName(errorType)) {
    return KNOWN_ERROR_DESCRIPTORS[errorType];
  }

  if (errorType && errorType !== "Error") {
    return {
      title: `JavaScript Error (${errorType})`,
      explanation: UNKNOWN_ERROR_DESCRIPTOR.explanation,
    };
  }

  return UNKNOWN_ERROR_DESCRIPTOR;
}

function sanitizeMetadata(
  record: Partial<JavaScriptErrorRecord>,
  source: JavaScriptErrorSource,
  timestamp: number,
  errorType?: string
): JavaScriptIssueMetadata {
  const filename =
    typeof record.filename === "string" && record.filename.trim()
      ? sanitizeFilename(record.filename) || undefined
      : undefined;
  const stack =
    typeof record.stack === "string" && record.stack.trim()
      ? sanitizeErrorText(record.stack, 2000) || undefined
      : undefined;
  const lineNumber =
    typeof record.lineNumber === "number" &&
    Number.isFinite(record.lineNumber) &&
    record.lineNumber > 0
      ? Math.trunc(record.lineNumber)
      : undefined;
  const columnNumber =
    typeof record.columnNumber === "number" &&
    Number.isFinite(record.columnNumber) &&
    record.columnNumber > 0
      ? Math.trunc(record.columnNumber)
      : undefined;
  const lastSeenAt =
    typeof record.lastSeenAt === "number" &&
    Number.isFinite(record.lastSeenAt) &&
    record.lastSeenAt > 0
      ? record.lastSeenAt
      : timestamp;

  return {
    kind: "javascript",
    errorType,
    errorSource: source,
    filename,
    lineNumber,
    columnNumber,
    stack,
    firstSeenAt: timestamp,
    lastSeenAt,
  };
}

/**
 * Deterministically classifies a JavaScriptErrorRecord (including partial or
 * malformed inputs) into a unified Issue record.
 */
export function classifyJavaScriptError(
  record: Partial<JavaScriptErrorRecord>
): Issue {
  const source = normalizeErrorSource(record.source);
  const category: IssueCategory =
    source === "unhandled-rejection"
      ? "unhandled-rejection"
      : "runtime-error";

  const rawMessage = typeof record.message === "string" ? record.message : "";
  const message =
    sanitizeErrorText(rawMessage, 500) || "Unknown JavaScript error";
  const errorType = resolveErrorType(record.errorType, message);
  const descriptor = resolveDescriptor(source, errorType);

  const timestamp =
    typeof record.timestamp === "number" &&
    Number.isFinite(record.timestamp) &&
    record.timestamp > 0
      ? record.timestamp
      : Date.now();

  const occurrenceCount =
    typeof record.occurrenceCount === "number" &&
    Number.isFinite(record.occurrenceCount) &&
    record.occurrenceCount >= 1
      ? Math.trunc(record.occurrenceCount)
      : 1;

  const severity: IssueSeverity =
    record.severity && record.severity in SEVERITY_MAP
      ? SEVERITY_MAP[record.severity]
      : "medium";

  const status: IssueStatus =
    record.status && record.status in STATUS_MAP
      ? STATUS_MAP[record.status]
      : "pending";

  const id =
    typeof record.id === "string" && record.id.trim()
      ? record.id.trim()
      : `js-issue-${timestamp}`;

  return {
    id,
    source: "javascript",
    category,
    title: descriptor.title,
    message,
    severity,
    timestamp,
    status,
    occurrenceCount,
    recommendation: descriptor.explanation,
    metadata: sanitizeMetadata(record, source, timestamp, errorType),
  };
}

/**
 * Classifies a list of JavaScriptErrorRecord items into unified Issue records.
 */
export function classifyJavaScriptErrors(
  records: readonly Partial<JavaScriptErrorRecord>[]
): Issue[] {
  return records.map(classifyJavaScriptError);
}

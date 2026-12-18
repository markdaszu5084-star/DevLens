import type {
  ErrorCollectorSnapshot,
  ErrorSeverity,
  JavaScriptErrorRecord,
  JavaScriptErrorSource,
  NetworkCollectorSnapshot,
  NetworkRequest,
  NetworkResourceType,
  RawCapturedError,
  RawNetworkRequest,
} from "./types";

const MAX_MESSAGE_LENGTH = 500;
const MAX_STACK_LENGTH = 2000;
const MAX_FILENAME_LENGTH = 300;
const MAX_RAW_CAPTURED_ERRORS = 100;
const MAX_RAW_MESSAGE_LEN = 16_384;
const MAX_RAW_STACK_LEN = 32_768;
const MAX_RAW_FILENAME_LEN = 2048;
const MAX_RAW_ERROR_TYPE_LEN = 256;
const MAX_LINE_OR_COL = 1_000_000;

const SENSITIVE_ASSIGNMENT_PATTERN =
  /\b(password|passwd|pwd|token|access_token|refresh_token|id_token|api_key|apikey|secret|cookie|sessionid|auth)\s*([=:])\s*([^\s,;]+)/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const EMBEDDED_URL_CREDENTIALS_PATTERN =
  /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+:[^/\s@]+@/;

/**
 * Commands used to control JavaScript error collection lifecycle.
 */
export type ErrorCollectorCommand =
  | { type: "ERROR_COLLECTOR_START" }
  | { type: "ERROR_COLLECTOR_STOP" }
  | { type: "ERROR_COLLECTOR_CLEAR" }
  | { type: "ERROR_COLLECTOR_DRAIN" };

/**
 * Events emitted by the JavaScript error collector to dashboard consumers.
 */
export type ErrorCollectorEvent =
  | { type: "ERROR_COLLECTOR_SNAPSHOT"; snapshot: ErrorCollectorSnapshot }
  | { type: "ERROR_COLLECTOR_CAPTURED"; error: JavaScriptErrorRecord };

export type ErrorCollectorListener = (snapshot: ErrorCollectorSnapshot) => void;
export type ErrorCollectorEventListener = (event: ErrorCollectorEvent) => void;

/**
 * Contract that the DevTools JavaScript error collector implements.
 */
export interface ErrorCollectorInterface {
  start(): Promise<void>;
  stop(): Promise<void>;
  clear(): void;
  getSnapshot(): ErrorCollectorSnapshot;
  dispatchCommand(command: ErrorCollectorCommand): Promise<void>;
  subscribe(listener: ErrorCollectorListener): () => void;
  subscribeEvents(listener: ErrorCollectorEventListener): () => void;
}

/**
 * Commands used to control network request monitoring lifecycle.
 */
export type NetworkCollectorCommand =
  | { type: "NETWORK_COLLECTOR_START" }
  | { type: "NETWORK_COLLECTOR_STOP" }
  | { type: "NETWORK_COLLECTOR_CLEAR" };

/**
 * Events emitted by the network collector to dashboard consumers.
 */
export type NetworkCollectorEvent =
  | { type: "NETWORK_COLLECTOR_SNAPSHOT"; snapshot: NetworkCollectorSnapshot }
  | { type: "NETWORK_COLLECTOR_CAPTURED"; request: NetworkRequest };

export type NetworkCollectorListener = (
  snapshot: NetworkCollectorSnapshot
) => void;
export type NetworkCollectorEventListener = (
  event: NetworkCollectorEvent
) => void;

/**
 * Contract that the DevTools network collector implements.
 */
export interface NetworkCollectorInterface {
  start(): void;
  stop(): void;
  clear(): void;
  getSnapshot(): NetworkCollectorSnapshot;
  dispatchCommand(command: NetworkCollectorCommand): void;
  subscribe(listener: NetworkCollectorListener): () => void;
  subscribeEvents(listener: NetworkCollectorEventListener): () => void;
}

/**
 * Messages sent from the DevTools page (devtools.ts) to the DevLens panel
 * window when panel visibility changes.
 */
export type DevToolsPanelMessage = {
  type: "DEVLENS_PANEL_SHOWN";
  timestamp: number;
};

/**
 * Runtime type guard for validating DevTools panel lifecycle messages.
 */
export function isDevToolsPanelMessage(
  value: unknown
): value is DevToolsPanelMessage {
  if (!isObjectRecord(value)) {
    return false;
  }

  const keys = Object.keys(value);
  if (keys.length !== 2) {
    return false;
  }

  return (
    value.type === "DEVLENS_PANEL_SHOWN" &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    value.timestamp > 0
  );
}

/**
 * Validates that a postMessage origin belongs to DevLens's own Chrome
 * extension context (preventing inspected webpages from spoofing panel signals).
 */
export function isTrustedExtensionMessageOrigin(origin: unknown): boolean {
  if (typeof origin !== "string" || !origin.startsWith("chrome-extension://")) {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string" &&
    window.location.origin.startsWith("chrome-extension://")
  ) {
    return origin === window.location.origin;
  }
  return origin.length > "chrome-extension://".length;
}

/**
 * Notifies the DevLens panel window via same-origin postMessage that it has
 * become visible so the dashboard can refresh without reloading the page.
 * Rejects opaque or non-extension origins instead of falling back to `"*"`.
 */
export function notifyDevToolsPanelShown(panelWindow: Window): void {
  if (!panelWindow || typeof panelWindow.postMessage !== "function") {
    return;
  }

  const targetOrigin =
    typeof window !== "undefined" ? window.location?.origin : undefined;
  if (!isTrustedExtensionMessageOrigin(targetOrigin)) {
    return;
  }

  const message: DevToolsPanelMessage = {
    type: "DEVLENS_PANEL_SHOWN",
    timestamp: Date.now(),
  };

  panelWindow.postMessage(message, targetOrigin as string);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJavaScriptErrorSource(
  value: unknown
): value is JavaScriptErrorSource {
  return value === "uncaught-error" || value === "unhandled-rejection";
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Runtime type guard for validating raw error objects returned from
 * chrome.devtools.inspectedWindow.eval without using "any".
 */
export function isRawCapturedError(value: unknown): value is RawCapturedError {
  if (!isObjectRecord(value)) {
    return false;
  }

  return (
    typeof value.message === "string" &&
    value.message.length <= MAX_RAW_MESSAGE_LEN &&
    isJavaScriptErrorSource(value.source) &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    value.timestamp >= 0 &&
    isOptionalString(value.errorType) &&
    (value.errorType === undefined ||
      value.errorType.length <= MAX_RAW_ERROR_TYPE_LEN) &&
    isOptionalString(value.filename) &&
    (value.filename === undefined ||
      value.filename.length <= MAX_RAW_FILENAME_LEN) &&
    isOptionalNumber(value.lineNumber) &&
    (value.lineNumber === undefined ||
      (value.lineNumber >= 0 && value.lineNumber <= MAX_LINE_OR_COL)) &&
    isOptionalNumber(value.columnNumber) &&
    (value.columnNumber === undefined ||
      (value.columnNumber >= 0 && value.columnNumber <= MAX_LINE_OR_COL)) &&
    isOptionalString(value.stack) &&
    (value.stack === undefined || value.stack.length <= MAX_RAW_STACK_LEN)
  );
}

/**
 * Filters an unknown eval payload down to bounded, validated RawCapturedError items.
 */
export function parseCapturedErrors(payload: unknown): RawCapturedError[] {
  if (!Array.isArray(payload)) {
    return [];
  }

  return payload.slice(0, MAX_RAW_CAPTURED_ERRORS).filter(isRawCapturedError);
}

/**
 * Redacts common credential/token patterns and caps string length.
 */
export function sanitizeErrorText(
  text: string,
  maxLength = MAX_MESSAGE_LENGTH
): string {
  const redacted = text
    .replace(BEARER_TOKEN_PATTERN, "Bearer [REDACTED]")
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, "$1$2[REDACTED]")
    .trim();

  if (redacted.length <= maxLength) {
    return redacted;
  }

  return `${redacted.slice(0, maxLength - 3)}...`;
}

/**
 * Strips query strings and fragments from source filenames to avoid retaining
 * sensitive query tokens.
 */
export function sanitizeFilename(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed) {
    return "";
  }

  const withoutCredentials = trimmed.replace(
    EMBEDDED_URL_CREDENTIALS_PATTERN,
    "$1"
  );
  const withoutQueryOrHash =
    withoutCredentials.split(/[?#]/, 1)[0] ?? withoutCredentials;
  if (withoutQueryOrHash.length <= MAX_FILENAME_LENGTH) {
    return withoutQueryOrHash;
  }

  return `${withoutQueryOrHash.slice(0, MAX_FILENAME_LENGTH - 3)}...`;
}

/**
 * Checks whether an error originated from a Chrome extension context
 * (including DevLens itself) so extension frames are excluded.
 */
export function isExtensionOriginatedError(
  filename?: string,
  stack?: string,
  extensionId?: string
): boolean {
  const targets = [filename ?? "", stack ?? ""];

  return targets.some((value) => {
    if (value.includes("chrome-extension://")) {
      return true;
    }
    if (extensionId && value.includes(extensionId)) {
      return true;
    }
    return false;
  });
}

/**
 * Builds a deterministic fingerprint for deduplicating repeated errors.
 */
export function buildErrorFingerprint(raw: RawCapturedError): string {
  const cleanFilename = raw.filename ? sanitizeFilename(raw.filename) : "";
  const cleanMessage = sanitizeErrorText(raw.message);

  return [
    raw.source,
    raw.errorType ?? "",
    cleanMessage,
    cleanFilename,
    raw.lineNumber ?? "",
    raw.columnNumber ?? "",
  ].join("|");
}

function inferInitialSeverity(raw: RawCapturedError): ErrorSeverity {
  if (raw.source === "uncaught-error") {
    return "High";
  }
  return "Medium";
}

/**
 * Normalizes a validated RawCapturedError into a sanitized JavaScriptErrorRecord.
 */
export function normalizeCapturedError(
  raw: RawCapturedError,
  id: string
): JavaScriptErrorRecord {
  const sanitizedMessage =
    sanitizeErrorText(raw.message, MAX_MESSAGE_LENGTH) || "Unknown error";
  const sanitizedFilename = raw.filename
    ? sanitizeFilename(raw.filename)
    : undefined;
  const sanitizedStack = raw.stack
    ? sanitizeErrorText(raw.stack, MAX_STACK_LENGTH)
    : undefined;

  const lineNumber =
    typeof raw.lineNumber === "number" && raw.lineNumber > 0
      ? raw.lineNumber
      : undefined;
  const columnNumber =
    typeof raw.columnNumber === "number" && raw.columnNumber > 0
      ? raw.columnNumber
      : undefined;

  return {
    id,
    fingerprint: buildErrorFingerprint(raw),
    message: sanitizedMessage,
    errorType: raw.errorType ? sanitizeErrorText(raw.errorType, 80) : undefined,
    source: raw.source,
    filename: sanitizedFilename || undefined,
    lineNumber,
    columnNumber,
    stack: sanitizedStack || undefined,
    timestamp: raw.timestamp,
    lastSeenAt: raw.timestamp,
    occurrenceCount: 1,
    severity: inferInitialSeverity(raw),
    status: "Pending",
  };
}

const KNOWN_NETWORK_RESOURCE_TYPES: ReadonlySet<NetworkResourceType> = new Set([
  "document",
  "stylesheet",
  "image",
  "media",
  "font",
  "script",
  "texttrack",
  "xhr",
  "fetch",
  "prefetch",
  "eventsource",
  "websocket",
  "webtransport",
  "wasm",
  "manifest",
  "signed-exchange",
  "ping",
  "csp-violation-report",
  "preflight",
  "other",
  "unknown",
]);

/**
 * Strips query parameters, fragments, and embedded URL credentials while
 * preserving protocol, hostname, port, and path.
 */
export function sanitizeNetworkUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    return "";
  }

  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return sanitizeFilename(parsed.toString());
  } catch {
    return sanitizeFilename(trimmed);
  }
}

/**
 * Checks whether a network URL belongs to a Chrome extension context.
 */
export function isExtensionNetworkUrl(
  url: string,
  extensionId?: string
): boolean {
  return isExtensionOriginatedError(url, undefined, extensionId);
}

function isNetworkRequestSuccessful(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 400;
}

export function normalizeNetworkResourceType(
  resourceType?: string
): NetworkResourceType {
  if (!resourceType) {
    return "unknown";
  }
  const candidate = resourceType.toLowerCase() as NetworkResourceType;
  return KNOWN_NETWORK_RESOURCE_TYPES.has(candidate) ? candidate : "other";
}

const URL_IN_ERROR_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;

/**
 * Sanitizes a browser-reported network failure reason by stripping any embedded
 * URL query strings/credentials/fragments, redacting credential patterns, and
 * capping length.
 */
export function sanitizeNetworkErrorReason(reason: string): string {
  const withSanitizedUrls = reason.replace(URL_IN_ERROR_PATTERN, (match) =>
    sanitizeNetworkUrl(match)
  );
  return sanitizeErrorText(withSanitizedUrls, 120);
}

/**
 * Normalizes minimal HAR-derived metadata into a sanitized NetworkRequest.
 */
export function normalizeNetworkRequest(
  raw: RawNetworkRequest,
  id: string
): NetworkRequest {
  const sanitizedUrl = sanitizeNetworkUrl(raw.url) || "unknown";
  const method = raw.method.trim().toUpperCase() || "GET";
  const hasStatusCode =
    raw.hasStatusCode ??
    (typeof raw.statusCode === "number" &&
      Number.isFinite(raw.statusCode) &&
      raw.statusCode >= 0);
  const statusCode =
    hasStatusCode && typeof raw.statusCode === "number"
      ? Math.max(0, Math.trunc(raw.statusCode))
      : 0;
  const errorReason =
    typeof raw.errorReason === "string" && raw.errorReason.trim()
      ? sanitizeNetworkErrorReason(raw.errorReason) || undefined
      : undefined;
  const confirmedFailure = raw.confirmedFailure ?? Boolean(errorReason);
  const statusText = raw.statusText
    ? sanitizeErrorText(raw.statusText, 120)
    : confirmedFailure
      ? "Failed"
      : "";
  const duration =
    typeof raw.duration === "number" &&
    Number.isFinite(raw.duration) &&
    raw.duration >= 0
      ? Math.round(raw.duration)
      : 0;

  return {
    id,
    url: sanitizedUrl,
    method,
    statusCode,
    statusText,
    resourceType: normalizeNetworkResourceType(raw.resourceType),
    duration,
    timestamp: raw.timestamp,
    success: hasStatusCode && isNetworkRequestSuccessful(statusCode),
    hasStatusCode,
    confirmedFailure,
    ...(errorReason ? { errorReason } : {}),
  };
}

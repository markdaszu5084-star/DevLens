import { sanitizeErrorText, sanitizeFilename, sanitizeNetworkUrl } from "../shared/messaging";
import type {
  DebuggingRecommendation,
  Issue,
  IssueCategory,
  IssueSeverity,
  IssueSource,
} from "../shared/types";
import { buildIssueFingerprint } from "./issue-deduplicator";
import { classifyNetworkFailureSubtype } from "./network-classifier";

interface RecommendationTemplate {
  possibleCauses: readonly string[];
  potentialImpact: string;
  debuggingActions: readonly string[];
  verificationSteps: readonly string[];
}

const REFERENCE_ERROR_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "An identifier, variable, or function may have been referenced before declaration or outside its scope.",
    "A required script dependency or global variable may have failed to load or execute in the expected order.",
    "The identifier name may contain a typo or reference a symbol removed during refactoring.",
  ],
  potentialImpact:
    "Execution of the current script block stops immediately, which may prevent subsequent event handlers or UI updates from running.",
  debuggingActions: [
    "Inspect the referenced identifier and surrounding scope at the reported file and line number in DevTools Sources.",
    "Verify script load order, module imports, and any global dependencies expected before this code runs.",
    "Check whether conditional initialization or bundle splitting prevented the symbol from being defined.",
  ],
  verificationSteps: [
    "Reload the page or re-trigger the interaction and confirm no ReferenceError appears in Chrome Console or DevLens.",
    "Verify that the affected user flow completes without interruption.",
  ],
};

const TYPE_ERROR_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "Code may have accessed a property, called a method, or iterated on a value that evaluated to null, undefined, or an incompatible type.",
    "A DOM query (such as document.querySelector), API response, or optional prop may have returned null or an unexpected shape.",
    "A missing runtime guard or asynchronous timing gap may have allowed code to run before required data was ready.",
  ],
  potentialImpact:
    "The active execution path aborts at runtime, which can leave UI views partially rendered or user actions unresponsive.",
  debuggingActions: [
    "Inspect the stack frame at the reported location to identify which expression evaluated to null, undefined, or an unexpected type.",
    "Check preceding DOM lookups, function return values, and parsed API payloads for missing or unexpected values.",
    "Add explicit null/type guards or validate incoming data shapes before dereferencing properties.",
  ],
  verificationSteps: [
    "Re-test the failing interaction with both normal and empty/missing data and confirm no TypeError is thrown.",
    "Confirm the affected UI component renders and responds properly.",
  ],
};

const SYNTAX_ERROR_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "A JavaScript file or dynamically evaluated expression may contain invalid syntax.",
    "The server may have returned an HTML error page (such as 404 or 500) for a script URL, or JSON.parse may have received malformed text.",
    "An unsupported language feature may have been served without transpilation for the active browser version.",
  ],
  potentialImpact:
    "The affected script cannot be parsed or executed at all, which can disable all features that depend on it.",
  debuggingActions: [
    "Open the reported resource in DevTools Sources or Network Response to verify it contains valid JavaScript or JSON rather than HTML.",
    "If triggered by JSON.parse, inspect the raw response text and Content-Type header of the corresponding request.",
    "Review recent edits or build/transpilation configuration around the reported line.",
  ],
  verificationSteps: [
    "Hard-reload the page and verify the script loads and parses without SyntaxError entries in Console or DevLens.",
    "Confirm dependent page scripts initialize normally.",
  ],
};

const UNHANDLED_REJECTION_BASE_ACTIONS: readonly string[] = [
  "Locate the Promise chain or async function in the call stack and attach a .catch() handler or wrap await calls in try/catch.",
  "Inspect whether an upstream network request, JSON parse, or async callback rejected unexpectedly.",
  "Ensure rejected states cleanly reset loading indicators and surface safe user feedback.",
];

const UNHANDLED_REJECTION_VERIFICATION: readonly string[] = [
  "Trigger the async workflow—including simulated failure cases—and verify no unhandledrejection event is emitted.",
  "Confirm the UI recovers gracefully from error states without hanging.",
];

const CROSS_ORIGIN_SCRIPT_ERROR_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The browser may have masked error details because the exception originated in a cross-origin script without CORS headers.",
    "Because source filename and stack metadata were withheld, the underlying runtime exception type cannot be confirmed from this payload alone.",
  ],
  potentialImpact:
    "An uncaught script error occurred on the page, though its exact scope cannot be determined without cross-origin diagnostics.",
  debuggingActions: [
    "Inspect Chrome DevTools Console directly to view any additional error context captured by the browser.",
    "Ensure cross-origin <script> tags include crossorigin=\"anonymous\" and that the host serves Access-Control-Allow-Origin headers.",
    "Verify third-party scripts loaded properly in the DevTools Network tab.",
  ],
  verificationSteps: [
    "Reload the page after enabling CORS/crossorigin headers and confirm full stack details or zero errors appear in DevLens.",
  ],
};

const RUNTIME_FALLBACK_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "An uncaught runtime exception occurred during script execution.",
    "Without a more specific built-in error type or complete stack trace, the exact cause may involve invalid input, unexpected state, or external library behavior.",
  ],
  potentialImpact:
    "The current JavaScript execution stack terminated prematurely, which may disrupt the feature running at that moment.",
  debuggingActions: [
    "Inspect the error message, stack trace, and surrounding code at the reported location in DevTools Sources.",
    "Check recent state changes, user inputs, or network responses leading up to the exception.",
    "Add targeted error handling or input validation around the failing code path.",
  ],
  verificationSteps: [
    "Reproduce the scenario after applying a fix and confirm the runtime exception no longer appears in DevLens.",
  ],
};

const HTTP_400_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The server may have rejected the request because query parameters, headers, or the request body were malformed or failed validation.",
    "Client-side serialization or API contract expectations may not match what the backend endpoint expects.",
  ],
  potentialImpact:
    "The server refused to process the request, which may prevent form submissions, updates, or filtered queries from succeeding.",
  debuggingActions: [
    "Inspect the request payload, query parameters, and Content-Type header in DevTools Network.",
    "Check the HTTP 400 response body or server validation logs for rejected field details.",
    "Compare the outgoing request format against the backend API schema.",
  ],
  verificationSteps: [
    "Resend the request with valid parameters/payload and confirm the endpoint returns an HTTP 2xx response.",
    "Verify the UI action completes without an HTTP 400 error.",
  ],
};

const HTTP_401_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "Authentication credentials (session cookie, bearer token, or API key) may be missing, expired, or invalid.",
    "Cross-origin requests may be omitting credentials (such as fetch credentials: 'include') or failing token refresh.",
  ],
  potentialImpact:
    "Access to protected data or authenticated actions is blocked until valid credentials are provided.",
  debuggingActions: [
    "Verify in DevTools Network whether the expected Authorization header or session cookie was included on the request.",
    "Check session expiration, token refresh logic, and login state before the request fired.",
    "For cross-origin calls, verify fetch credentials mode and server Access-Control-Allow-Credentials headers.",
  ],
  verificationSteps: [
    "Authenticate or refresh credentials, repeat the request, and confirm the server returns HTTP 2xx instead of 401.",
    "Verify unauthenticated states redirect or prompt the user cleanly.",
  ],
};

const HTTP_403_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The authenticated user, role, or API token may lack permission to access the requested resource.",
    "Server-side authorization rules, CSRF token validation, or origin/WAF policies may have blocked the request.",
  ],
  potentialImpact:
    "The requested operation or resource remains inaccessible to the current user session.",
  debuggingActions: [
    "Verify the current account's roles or scopes against the endpoint's authorization policy.",
    "Check whether required CSRF headers or allowed Origin/Referer headers are present.",
    "Review backend authorization logs to see which permission check rejected the request.",
  ],
  verificationSteps: [
    "Retry with an authorized account or corrected security headers and confirm the server returns HTTP 2xx.",
    "Confirm unauthorized users receive clear UI feedback.",
  ],
};

const HTTP_404_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The requested URL path, API route, or static asset may not exist on the server.",
    "The client may be using an incorrect base URL, typo in the route path, deleted resource ID, or stale asset reference.",
  ],
  potentialImpact:
    "The missing data or resource cannot be loaded, which may break dependent UI views, scripts, or media.",
  debuggingActions: [
    "Check the exact request path and HTTP method against the server's configured routes or build output.",
    "Verify environment configuration, reverse-proxy rewrite rules, and relative path resolution.",
    "If requesting a specific entity ID, verify that the target resource exists in the backend.",
  ],
  verificationSteps: [
    "Correct the endpoint path, proxy rule, or resource reference and confirm the request returns HTTP 2xx.",
    "Verify the HTTP 404 no longer appears in DevLens.",
  ],
};

const HTTP_429_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The client may have exceeded the server's rate-limit quota by sending too many requests in a short window.",
    "A polling interval, React effect loop, or aggressive retry logic may be triggering duplicate requests.",
  ],
  potentialImpact:
    "Further requests are throttled until the rate-limit window resets, delaying or breaking data updates.",
  debuggingActions: [
    "Inspect the occurrence count and timestamps in DevLens to check for request loops or duplicate triggers.",
    "Check server Retry-After or rate-limit headers in DevTools Network.",
    "Debounce rapid user actions, deduplicate concurrent fetches, or add exponential backoff.",
  ],
  verificationSteps: [
    "Reduce request frequency, wait for the quota window to clear, and confirm normal HTTP 2xx responses resume.",
  ],
};

const HTTP_4XX_FALLBACK_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The server rejected the request due to a client-side condition (such as unsupported method, conflict, or validation failure).",
  ],
  potentialImpact:
    "The request did not succeed, preventing the associated client operation from completing.",
  debuggingActions: [
    "Inspect the HTTP status code, request method, headers, and response body in DevTools Network.",
    "Verify the request satisfies the endpoint's method, preconditions, and payload requirements.",
  ],
  verificationSteps: [
    "Adjust the request based on endpoint requirements and confirm an HTTP 2xx response is returned.",
  ],
};

const HTTP_500_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "An unhandled exception or unexpected failure may have occurred on the server while processing this request.",
    "Specific request inputs, a failing database query, or misconfigured backend environment state may have triggered the error.",
  ],
  potentialImpact:
    "The backend failed to fulfill the request, which may break dependent UI flows or leave data unavailable.",
  debuggingActions: [
    "Inspect backend server logs and exception stack traces matching this endpoint and timestamp.",
    "Review the client request method and payload in DevTools Network to see if specific inputs trigger the crash.",
    "Check backend dependencies such as database connections, environment variables, and downstream services.",
  ],
  verificationSteps: [
    "Re-trigger the request after resolving the backend error and confirm it returns HTTP 2xx.",
    "Verify the UI recovers cleanly and displays expected data.",
  ],
};

const HTTP_502_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "A reverse proxy, load balancer, or dev-server proxy may have received an invalid or prematurely closed response from an upstream server.",
    "The upstream application process may have crashed, restarted, or returned malformed HTTP output.",
  ],
  potentialImpact:
    "Traffic routed through the gateway fails until the upstream server produces valid responses.",
  debuggingActions: [
    "Inspect proxy/gateway logs and verify that the upstream server process is running and reachable.",
    "Check whether the upstream service crashed or dropped the connection while handling this endpoint.",
    "Verify proxy target host, port, and response buffer/timeout settings.",
  ],
  verificationSteps: [
    "Verify the upstream server responds directly and confirm requests through the proxy return HTTP 2xx.",
  ],
};

const HTTP_503_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The server or an upstream service may be temporarily unavailable, overloaded, or undergoing maintenance/startup.",
    "Exhausted connection pools, failing health checks, or circuit breakers may be rejecting incoming traffic.",
  ],
  potentialImpact:
    "The endpoint cannot serve requests right now, blocking dependent features until service capacity returns.",
  debuggingActions: [
    "Check service health/readiness status, server logs, and CPU/memory/connection pool saturation.",
    "Check DevTools Network for a Retry-After header or maintenance response body.",
    "Ensure client retry logic uses bounded backoff rather than hammering the unavailable service.",
  ],
  verificationSteps: [
    "Confirm the service passes health checks, re-run the request, and verify HTTP 2xx responses resume.",
  ],
};

const HTTP_5XX_FALLBACK_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The server or an intermediary gateway encountered an internal or upstream failure while handling the request.",
  ],
  potentialImpact:
    "The requested server operation failed and dependent client features may not receive data.",
  debuggingActions: [
    "Inspect server and gateway logs around the request timestamp to identify the failing component.",
    "Verify upstream service availability and timeout configuration.",
  ],
  verificationSteps: [
    "Re-test the request once server health is restored and confirm an HTTP 2xx status.",
  ],
};

const NETWORK_DNS_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The target hostname could not be resolved by DNS (it may be misspelled, non-existent, or unreachable from the current network).",
    "Local DNS configuration, VPN/proxy settings, or offline network status may be preventing name resolution.",
  ],
  potentialImpact:
    "The browser cannot connect to the host at all, causing the request and dependent features to fail completely.",
  debuggingActions: [
    "Verify the hostname spelling and environment configuration for the target URL.",
    "Test DNS resolution for the host from the local machine and check network/VPN/proxy connectivity.",
  ],
  verificationSteps: [
    "Fix the hostname or DNS connectivity, reload or re-trigger the request, and confirm an HTTP response is received.",
  ],
};

const NETWORK_TIMEOUT_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The target server or network path may be overloaded, stalled, or dropping packets before responding.",
    "A firewall, proxy, or long-running backend operation may have exceeded the connection or request timeout.",
  ],
  potentialImpact:
    "The request hung until timing out, delaying or blocking UI state updates.",
  debuggingActions: [
    "Check whether the target host is reachable and inspect backend latency for slow queries or deadlocks.",
    "Verify firewall, proxy, and client/server timeout limits.",
  ],
  verificationSteps: [
    "Re-test the endpoint and confirm it completes within expected latency with an HTTP 2xx status.",
  ],
};

const NETWORK_CONNECTION_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The target server may not be running or listening on the requested port, or the connection was actively refused or reset.",
    "A proxy/firewall rule or mid-flight server crash may have closed the TCP connection.",
  ],
  potentialImpact:
    "No HTTP response was received from the server, leaving the requested data or action unavailable.",
  debuggingActions: [
    "Verify the target backend or local dev server is running and listening on the expected host and port.",
    "Check server logs for sudden crashes, socket resets, or connection limits.",
    "Check network connectivity, proxy configuration, and firewall rules.",
  ],
  verificationSteps: [
    "Ensure the server is listening and accessible, re-trigger the request, and confirm an HTTP response is captured in DevLens.",
  ],
};

const NETWORK_OTHER_FAILURE_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "The browser terminated or failed to complete the request before receiving a full HTTP response.",
    "Without a more specific DNS, timeout, or connection-refused code, this may reflect an aborted fetch, offline network state, TLS/certificate issue, or CORS block.",
  ],
  potentialImpact:
    "The request did not produce an HTTP response, so dependent page data or actions could not complete.",
  debuggingActions: [
    "Check Chrome DevTools Console and Network tabs for CORS, TLS/certificate, or aborted-request notices matching this URL.",
    "Verify local network connectivity and confirm the request was not canceled by navigation or an AbortController.",
  ],
  verificationSteps: [
    "Re-trigger the request under normal network conditions and verify it completes with an HTTP response in DevLens.",
  ],
};

const UNKNOWN_ISSUE_TEMPLATE: RecommendationTemplate = {
  possibleCauses: [
    "Insufficient diagnostic metadata was provided to determine a more specific category.",
    "The issue may originate from an uncommon runtime condition or an incomplete event payload.",
  ],
  potentialImpact:
    "An error or failure was recorded, though its exact application impact cannot be confirmed without additional metadata.",
  debuggingActions: [
    "Inspect Chrome DevTools Console and Network panels for full contextual details around the issue timestamp.",
    "Verify whether additional error metadata or server logs are available for this event.",
  ],
  verificationSteps: [
    "Reproduce the scenario while monitoring DevTools and confirm the issue no longer recurs after remediation.",
  ],
};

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

function isValidIssueSeverity(value: unknown): value is IssueSeverity {
  return (
    value === "critical" ||
    value === "high" ||
    value === "medium" ||
    value === "low"
  );
}

function normalizeOccurrenceCount(raw: unknown): number {
  if (
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    Number.isInteger(raw) &&
    raw >= 1
  ) {
    return raw;
  }
  return 1;
}

function formatOccurrenceNote(count: number): string {
  return count > 1 ? ` (observed ${count} times)` : "";
}

function formatJavaScriptLocation(issue: Partial<Issue>): string {
  if (issue.metadata?.kind !== "javascript") {
    return "";
  }
  const filename =
    typeof issue.metadata.filename === "string" && issue.metadata.filename.trim()
      ? sanitizeFilename(issue.metadata.filename)
      : "";
  if (!filename) {
    return "";
  }

  const line =
    typeof issue.metadata.lineNumber === "number" &&
    Number.isFinite(issue.metadata.lineNumber) &&
    issue.metadata.lineNumber > 0
      ? Math.trunc(issue.metadata.lineNumber)
      : undefined;
  const col =
    typeof issue.metadata.columnNumber === "number" &&
    Number.isFinite(issue.metadata.columnNumber) &&
    issue.metadata.columnNumber > 0
      ? Math.trunc(issue.metadata.columnNumber)
      : undefined;

  if (line !== undefined && col !== undefined) {
    return ` at ${filename}:${line}:${col}`;
  }
  if (line !== undefined) {
    return ` at ${filename}:${line}`;
  }
  return ` in ${filename}`;
}

function buildJavaScriptRecommendation(
  issue: Partial<Issue>,
  occurrenceCount: number
): { problemDescription: string; template: RecommendationTemplate } {
  const meta =
    issue.metadata?.kind === "javascript" ? issue.metadata : undefined;
  const errorType =
    typeof meta?.errorType === "string" && meta.errorType.trim()
      ? sanitizeErrorText(meta.errorType, 80)
      : undefined;
  const message =
    typeof issue.message === "string" && issue.message.trim()
      ? sanitizeErrorText(issue.message, 240)
      : "No error message was provided.";
  const location = formatJavaScriptLocation(issue);
  const countNote = formatOccurrenceNote(occurrenceCount);
  const isRejection =
    issue.category === "unhandled-rejection" ||
    meta?.errorSource === "unhandled-rejection";

  if (isRejection) {
    const typeLabel = errorType ? ` (${errorType})` : "";
    const problemDescription = `Observed an unhandled Promise rejection${typeLabel}${location}${countNote}: "${message}".`;

    let extraCause: string | undefined;
    if (errorType === "TypeError") {
      extraCause = TYPE_ERROR_TEMPLATE.possibleCauses[0];
    } else if (errorType === "ReferenceError") {
      extraCause = REFERENCE_ERROR_TEMPLATE.possibleCauses[0];
    } else if (errorType === "SyntaxError") {
      extraCause = SYNTAX_ERROR_TEMPLATE.possibleCauses[0];
    }

    const possibleCauses = [
      "An asynchronous Promise rejected without an attached .catch() handler or surrounding try/catch block.",
      ...(extraCause ? [extraCause] : []),
      "May be triggered by a rejected network call, failed parsing step, or an exception inside an async callback.",
    ];

    return {
      problemDescription,
      template: {
        possibleCauses,
        potentialImpact:
          "Asynchronous operations may fail silently or leave UI loading states and workflows unresolved.",
        debuggingActions: UNHANDLED_REJECTION_BASE_ACTIONS,
        verificationSteps: UNHANDLED_REJECTION_VERIFICATION,
      },
    };
  }

  const label = errorType ?? "JavaScript runtime error";
  const locationText = location || " (source location unavailable)";
  const problemDescription = `Observed ${label}${locationText}${countNote}: "${message}".`;

  if (errorType === "ReferenceError") {
    return { problemDescription, template: REFERENCE_ERROR_TEMPLATE };
  }
  if (errorType === "TypeError") {
    return { problemDescription, template: TYPE_ERROR_TEMPLATE };
  }
  if (errorType === "SyntaxError") {
    return { problemDescription, template: SYNTAX_ERROR_TEMPLATE };
  }

  if (errorType === "RangeError") {
    return {
      problemDescription,
      template: {
        possibleCauses: [
          "A numeric argument, array length, or recursive call depth may have exceeded JavaScript runtime limits.",
          "An unbounded recursion or invalid loop termination condition may be causing stack overflow.",
        ],
        potentialImpact:
          "The affected computation or UI update aborts and may degrade responsiveness if triggered repeatedly.",
        debuggingActions: [
          "Inspect the call stack for repeating recursive frames or out-of-bounds length arguments.",
          "Validate numeric bounds and base-case exit conditions before invoking the operation.",
        ],
        verificationSteps: [
          "Exercise the function with boundary inputs and confirm no RangeError occurs.",
        ],
      },
    };
  }

  if (errorType === "URIError") {
    return {
      problemDescription,
      template: {
        possibleCauses: [
          "A URI encoding or decoding helper (such as decodeURIComponent) may have received a malformed percent-encoded string.",
        ],
        potentialImpact:
          "Route, parameter, or URL parsing for the affected value fails, though the impact is often localized.",
        debuggingActions: [
          "Inspect the raw input string passed to decodeURI/decodeURIComponent or URL parsing logic.",
          "Guard URI decoding with validation or fallback handling for malformed external input.",
        ],
        verificationSteps: [
          "Test with both valid and malformed URL strings and confirm decoding handles them without throwing.",
        ],
      },
    };
  }

  if (
    message.toLowerCase().includes("script error") &&
    !location &&
    !meta?.stack
  ) {
    return {
      problemDescription: `Observed a masked cross-origin JavaScript error${countNote}: "${message}" (filename and stack unavailable).`,
      template: CROSS_ORIGIN_SCRIPT_ERROR_TEMPLATE,
    };
  }

  return {
    problemDescription,
    template: RUNTIME_FALLBACK_TEMPLATE,
  };
}

function buildNetworkRecommendation(
  issue: Partial<Issue>,
  occurrenceCount: number
): { problemDescription: string; template: RecommendationTemplate } {
  const meta = issue.metadata?.kind === "network" ? issue.metadata : undefined;
  const method =
    typeof meta?.method === "string" && meta.method.trim()
      ? meta.method.trim().toUpperCase()
      : "HTTP";
  const url =
    typeof meta?.url === "string" && meta.url.trim()
      ? sanitizeNetworkUrl(meta.url) || "unknown URL"
      : "unknown URL";
  const statusCode =
    typeof meta?.statusCode === "number" &&
    Number.isFinite(meta.statusCode) &&
    meta.statusCode > 0
      ? Math.trunc(meta.statusCode)
      : undefined;
  const statusText =
    typeof meta?.statusText === "string" && meta.statusText.trim()
      ? sanitizeErrorText(meta.statusText, 120)
      : undefined;
  const errorReason =
    typeof meta?.errorReason === "string" && meta.errorReason.trim()
      ? sanitizeErrorText(meta.errorReason, 120)
      : undefined;
  const countNote = formatOccurrenceNote(occurrenceCount);

  if (issue.category === "network-failure" || statusCode === undefined) {
    if (issue.category === "client-error" && statusCode === undefined) {
      return {
        problemDescription: `Observed a client error on ${method} ${url}${countNote} (exact HTTP status code unavailable).`,
        template: HTTP_4XX_FALLBACK_TEMPLATE,
      };
    }

    if (issue.category === "server-error" && statusCode === undefined) {
      return {
        problemDescription: `Observed a server error on ${method} ${url}${countNote} (exact HTTP status code unavailable).`,
        template: HTTP_5XX_FALLBACK_TEMPLATE,
      };
    }

    const detailValue =
      errorReason ??
      (statusText && statusText.toLowerCase() !== "failed"
        ? statusText
        : undefined);
    const detail = detailValue ? ` (${detailValue})` : "";
    const problemDescription = `Observed a confirmed network failure for ${method} ${url}${detail}${countNote} before an HTTP response completed.`;

    const subtype =
      meta?.failureSubtype ??
      classifyNetworkFailureSubtype(errorReason, statusText);

    switch (subtype) {
      case "dns-resolution":
        return { problemDescription, template: NETWORK_DNS_TEMPLATE };
      case "connection-timeout":
        return { problemDescription, template: NETWORK_TIMEOUT_TEMPLATE };
      case "connection-refused-or-reset":
        return { problemDescription, template: NETWORK_CONNECTION_TEMPLATE };
      case "other-network-failure":
        return { problemDescription, template: NETWORK_OTHER_FAILURE_TEMPLATE };
    }
  }

  const statusLabel = statusText
    ? `HTTP ${statusCode} (${statusText})`
    : `HTTP ${statusCode}`;
  const problemDescription = `Observed ${method} ${url} returning ${statusLabel}${countNote}.`;

  switch (statusCode) {
    case 400:
      return { problemDescription, template: HTTP_400_TEMPLATE };
    case 401:
      return { problemDescription, template: HTTP_401_TEMPLATE };
    case 403:
      return { problemDescription, template: HTTP_403_TEMPLATE };
    case 404:
      return { problemDescription, template: HTTP_404_TEMPLATE };
    case 429:
      return { problemDescription, template: HTTP_429_TEMPLATE };
    case 500:
      return { problemDescription, template: HTTP_500_TEMPLATE };
    case 502:
      return { problemDescription, template: HTTP_502_TEMPLATE };
    case 503:
      return { problemDescription, template: HTTP_503_TEMPLATE };
    case 504:
      return { problemDescription, template: NETWORK_TIMEOUT_TEMPLATE };
    default:
      if (statusCode >= 400 && statusCode < 500) {
        return { problemDescription, template: HTTP_4XX_FALLBACK_TEMPLATE };
      }
      if (statusCode >= 500 && statusCode < 600) {
        return { problemDescription, template: HTTP_5XX_FALLBACK_TEMPLATE };
      }
      return { problemDescription, template: UNKNOWN_ISSUE_TEMPLATE };
  }
}

/**
 * Generates a deterministic, structured DebuggingRecommendation for a unified
 * Issue without mutating severity, priority, or collector state.
 */
export function generateIssueRecommendation(
  issue: Partial<Issue>
): DebuggingRecommendation {
  const safeIssue = isPlainObject(issue) ? (issue as Partial<Issue>) : {};
  const source: IssueSource = isValidIssueSource(safeIssue.source)
    ? safeIssue.source
    : "javascript";
  const category: IssueCategory = isValidIssueCategory(safeIssue.category)
    ? safeIssue.category
    : source === "network"
      ? "network-failure"
      : "runtime-error";
  const severity: IssueSeverity = isValidIssueSeverity(safeIssue.severity)
    ? safeIssue.severity
    : "medium";
  const issueId =
    typeof safeIssue.id === "string" && safeIssue.id.trim()
      ? safeIssue.id.trim()
      : "unknown-issue";
  const fingerprint =
    typeof safeIssue.fingerprint === "string" && safeIssue.fingerprint.trim()
      ? safeIssue.fingerprint.trim()
      : buildIssueFingerprint({ ...safeIssue, source, category });
  const occurrenceCount = normalizeOccurrenceCount(safeIssue.occurrenceCount);

  let problemDescription: string;
  let template: RecommendationTemplate;

  if (!isPlainObject(issue) || !isValidIssueSource(safeIssue.source)) {
    const rawMsg =
      typeof safeIssue.message === "string" && safeIssue.message.trim()
        ? sanitizeErrorText(safeIssue.message, 200)
        : "No issue details were provided.";
    problemDescription = `Observed an unclassified issue${formatOccurrenceNote(occurrenceCount)}: "${rawMsg}".`;
    template = UNKNOWN_ISSUE_TEMPLATE;
  } else if (source === "javascript") {
    ({ problemDescription, template } = buildJavaScriptRecommendation(
      safeIssue,
      occurrenceCount
    ));
  } else {
    ({ problemDescription, template } = buildNetworkRecommendation(
      safeIssue,
      occurrenceCount
    ));
  }

  const firstCause = template.possibleCauses[0] ?? "";
  const firstAction = template.debuggingActions[0] ?? "";
  const summary = [problemDescription, firstCause, firstAction]
    .filter(Boolean)
    .join(" ");

  return {
    fingerprint,
    issueId,
    source,
    category,
    severity,
    problemDescription,
    possibleCauses: [...template.possibleCauses],
    potentialImpact: template.potentialImpact,
    debuggingActions: [...template.debuggingActions],
    verificationSteps: [...template.verificationSteps],
    summary,
    generatedBy: "deterministic-rules",
  };
}

/**
 * Generates one recommendation per unique issue fingerprint, avoiding
 * duplicate recommendations for grouped or repeated occurrences.
 */
export function generateRecommendations(
  issues: readonly Issue[]
): ReadonlyMap<string, DebuggingRecommendation> {
  const recommendations = new Map<string, DebuggingRecommendation>();
  if (!Array.isArray(issues)) {
    return recommendations;
  }

  for (const issue of issues) {
    if (!isPlainObject(issue)) {
      continue;
    }

    const fingerprint =
      typeof issue.fingerprint === "string" && issue.fingerprint.trim()
        ? issue.fingerprint.trim()
        : buildIssueFingerprint(issue);

    if (recommendations.has(fingerprint)) {
      continue;
    }

    recommendations.set(
      fingerprint,
      generateIssueRecommendation({ ...issue, fingerprint })
    );
  }

  return recommendations;
}

/**
 * Attaches deterministic recommendations to unified Issue objects keyed by
 * fingerprint while preserving existing severity, priority, and counts.
 */
export function applyRecommendationsToIssues(
  issues: readonly Issue[]
): Issue[] {
  if (!Array.isArray(issues)) {
    return [];
  }

  const byFingerprint = generateRecommendations(issues);

  return issues.map((issue) => {
    const fingerprint =
      typeof issue.fingerprint === "string" && issue.fingerprint.trim()
        ? issue.fingerprint.trim()
        : buildIssueFingerprint(issue);
    const recommendation =
      byFingerprint.get(fingerprint) ??
      generateIssueRecommendation({ ...issue, fingerprint });

    return {
      ...issue,
      fingerprint,
      recommendation: recommendation.summary,
      debuggingRecommendation: recommendation,
    };
  });
}

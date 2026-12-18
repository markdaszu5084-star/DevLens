import { sanitizeNetworkUrl } from "../shared/messaging";
import type {
  NetworkIssue,
  NetworkIssueCategory,
  NetworkRequest,
  NetworkRequestSummary,
  NetworkStatusCategory,
} from "../shared/types";

interface StatusGuidance {
  explanation: string;
  suggestedAction: string;
}

const STATUS_GUIDANCE: Readonly<Record<number, StatusGuidance>> = {
  401: {
    explanation: "Authentication is required or invalid.",
    suggestedAction:
      "Check whether valid authentication credentials or session state are expected for this request.",
  },
  403: {
    explanation: "Access to the resource is forbidden.",
    suggestedAction:
      "Verify user permissions and server access rules for this endpoint.",
  },
  404: {
    explanation: "Requested resource was not found.",
    suggestedAction:
      "Verify the request URL path and confirm the endpoint or asset exists.",
  },
  429: {
    explanation: "Too many requests.",
    suggestedAction:
      "Check request frequency, retry timing, or rate-limiting policies for this endpoint.",
  },
  500: {
    explanation: "Internal server error.",
    suggestedAction:
      "Check server logs or backend responses for errors triggered by this request.",
  },
  502: {
    explanation: "Bad gateway.",
    suggestedAction:
      "Check upstream server or reverse-proxy availability for this endpoint.",
  },
  503: {
    explanation: "Service unavailable.",
    suggestedAction:
      "Check whether the target service is temporarily down or overloaded.",
  },
};

const NETWORK_FAILURE_GUIDANCE: StatusGuidance = {
  explanation: "Request could not complete successfully.",
  suggestedAction:
    "Check network connectivity, target host reachability, CORS rules, or whether the request was aborted.",
};

/**
 * Classifies a captured NetworkRequest using only evidence reported by Chrome.
 * Does not classify 3xx redirects as failures and does not assume failure when
 * an HTTP response is simply missing without failure evidence.
 */
export function classifyNetworkStatusCategory(
  request: NetworkRequest
): NetworkStatusCategory {
  if (request.confirmedFailure) {
    return "Network failure";
  }
  if (!request.hasStatusCode) {
    return "Unknown";
  }
  if (request.statusCode === 0) {
    return "Network failure";
  }
  if (request.statusCode >= 200 && request.statusCode < 300) {
    return "Successful";
  }
  if (request.statusCode >= 300 && request.statusCode < 400) {
    return "Redirect";
  }
  if (request.statusCode >= 400 && request.statusCode < 500) {
    return "Client error";
  }
  if (request.statusCode >= 500 && request.statusCode < 600) {
    return "Server error";
  }
  return "Unknown";
}

function getGuidanceForIssue(
  category: NetworkIssueCategory,
  statusCode?: number
): StatusGuidance {
  if (category === "Network failure") {
    return NETWORK_FAILURE_GUIDANCE;
  }

  if (statusCode !== undefined && statusCode in STATUS_GUIDANCE) {
    return STATUS_GUIDANCE[statusCode];
  }

  if (category === "Client error") {
    return {
      explanation: `Client error response (HTTP ${statusCode ?? "4xx"}).`,
      suggestedAction:
        "Review the request URL, HTTP method, and endpoint requirements.",
    };
  }

  return {
    explanation: `Server error response (HTTP ${statusCode ?? "5xx"}).`,
    suggestedAction:
      "Inspect server-side logs and confirm the backend service is healthy.",
  };
}

/**
 * Evaluates a single NetworkRequest and returns a structured NetworkIssue
 * if it represents a 4xx, 5xx, or confirmed network failure.
 */
export function detectNetworkIssue(
  request: NetworkRequest
): NetworkIssue | null {
  const category = classifyNetworkStatusCategory(request);
  if (
    category !== "Client error" &&
    category !== "Server error" &&
    category !== "Network failure"
  ) {
    return null;
  }

  const statusCode =
    request.hasStatusCode && request.statusCode > 0
      ? request.statusCode
      : undefined;
  const guidance = getGuidanceForIssue(category, statusCode);

  return {
    id: `net-issue-${request.id}`,
    requestId: request.id,
    url: sanitizeNetworkUrl(request.url) || request.url,
    method: request.method,
    statusCode,
    category,
    explanation: guidance.explanation,
    suggestedAction: guidance.suggestedAction,
    timestamp: request.timestamp,
  };
}

/**
 * Produces deduplicated NetworkIssue records across captured requests.
 */
export function detectNetworkIssues(
  requests: readonly NetworkRequest[]
): NetworkIssue[] {
  const seenRequestIds = new Set<string>();
  const issues: NetworkIssue[] = [];

  for (const request of requests) {
    if (seenRequestIds.has(request.id)) {
      continue;
    }
    seenRequestIds.add(request.id);

    const issue = detectNetworkIssue(request);
    if (issue) {
      issues.push(issue);
    }
  }

  return issues;
}

/**
 * Computes summary counts across captured network requests.
 */
export function summarizeNetworkRequests(
  requests: readonly NetworkRequest[]
): NetworkRequestSummary {
  const summary: NetworkRequestSummary = {
    total: requests.length,
    successful: 0,
    redirects: 0,
    clientErrors: 0,
    serverErrors: 0,
    networkFailures: 0,
  };

  for (const request of requests) {
    switch (classifyNetworkStatusCategory(request)) {
      case "Successful":
        summary.successful += 1;
        break;
      case "Redirect":
        summary.redirects += 1;
        break;
      case "Client error":
        summary.clientErrors += 1;
        break;
      case "Server error":
        summary.serverErrors += 1;
        break;
      case "Network failure":
        summary.networkFailures += 1;
        break;
      case "Unknown":
        break;
    }
  }

  return summary;
}

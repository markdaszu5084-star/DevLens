# DevLens Performance Monitor — Backend Integration Contract (Pre-FastAPI)

This document defines the versioned JSON contract between the **DevLens Chrome Extension** (`extension/src/shared/types.ts` and `extension/src/analysis/*`) and the upcoming **FastAPI + Pydantic + Flowise + Gemini** backend. Deterministic client-side rule analysis remains independent and continues operating even when the backend is offline or disabled.

---

## 1. Security & Privacy Boundaries

Before sending any payload to FastAPI (and onward to Flowise/Gemini):
1. **Never collect or transmit** cookies, `Authorization` headers, request/response bodies, HTML DOM snapshots, localStorage/sessionStorage contents, or API keys.
2. **All URLs (`pageUrl`, resource `url`, navigation `url`) MUST already be sanitized** (`scheme://host[:port]/path` only — no query strings, fragments, or `user:pass@`).
3. **Secrets stay server-side**: Flowise URLs and Gemini API keys must reside exclusively in backend `.env` variables, never in extension code or `dist/`.
4. **Advisory only**: Backend responses provide diagnostic insights and never auto-edit user source code or claim verified field/CrUX metrics from a single lab run.

---

## 2. Canonical Data Schemas (Aligned with TypeScript Interfaces)

### 2.1 Shared Enumerations

```ts
type PerformanceMetricRating = "good" | "needs-improvement" | "poor" | "unavailable";
type IssueSeverity = "critical" | "high" | "medium" | "low";
type PerformanceFindingConfidence = "high" | "medium" | "low";
type OverallPerformanceAssessment =
  | "healthy"
  | "needs-attention"
  | "degraded"
  | "insufficient-data";
type PerformanceFindingCategory =
  | "core-web-vitals"
  | "long-tasks"
  | "resource-timing"
  | "navigation";
type NormalizedResourceCategory =
  | "script"
  | "stylesheet"
  | "image"
  | "font"
  | "fetch-xhr"
  | "document"
  | "other";
```

### 2.2 Page Context & Timestamps

Every request payload must carry explicit session/timing metadata so FastAPI & Flowise know which observations belong to the same navigation vs. multi-navigation history and understand lab-session limits:

```json
{
  "contractVersion": "1.0.0",
  "capturedAt": 1700000010000,
  "pageContext": {
    "pageUrl": "https://app.example.com/checkout",
    "navigationId": "nav-1",
    "timeRange": "session",
    "measurementScope": "single-browser-lab-session",
    "explanationMode": "developer",
    "supportedApis": {
      "lcp": true,
      "inp": true,
      "cls": true,
      "longtask": true,
      "resource": true,
      "navigation": true,
      "paint": true
    }
  }
}
```

- `capturedAt`: Unix epoch milliseconds (`>= 0`) when the extension assembled the snapshot/analysis bundle.
- `pageContext.measurementScope`: Fixed literal `"single-browser-lab-session"` to prevent AI prompts from overclaiming field percentiles.
- `pageContext.explanationMode`: `"beginner"` | `"developer"` so Flowise/Gemini can align explanation tone without changing measurements.

### 2.3 Performance Measurement Schema (`measurements`)

Matches the sanitized fields in `PerformanceCollectorSnapshot` and `PerformanceAnalyticsReport`:

```json
{
  "measurements": {
    "overallAssessment": "degraded",
    "coreWebVitals": {
      "lcp": {
        "value": 4160,
        "rating": "poor",
        "supported": true,
        "isFinalized": true,
        "sampleCount": 2,
        "timestamp": 1700000004160
      },
      "inp": {
        "value": null,
        "rating": "unavailable",
        "supported": true,
        "isFinalized": false,
        "sampleCount": 0
      },
      "cls": {
        "value": 0.33,
        "rating": "poor",
        "supported": true,
        "isFinalized": false,
        "sampleCount": 2,
        "timestamp": 1700000000890
      }
    },
    "longTaskSummary": {
      "count": 3,
      "totalBlockingTimeMs": 239,
      "maxDurationMs": 124,
      "isRepeated": true,
      "rating": "poor"
    },
    "navigations": [
      {
        "id": "nav-1",
        "sessionId": "1700000000000-a1b2c3",
        "url": "https://app.example.com/checkout",
        "timestamp": 1700000000000,
        "ttfbMs": 120,
        "domInteractiveMs": 1520,
        "domContentLoadedMs": 1560,
        "loadEventMs": 4320,
        "fcpMs": 1410
      }
    ],
    "slowestResources": [
      {
        "id": "res-1",
        "navigationId": "nav-1",
        "url": "https://cdn.example.com/hero.svg",
        "category": "image",
        "rawInitiatorType": "img",
        "startTimeMs": 1420,
        "durationMs": 2720,
        "transferSize": 980,
        "hasDetailedTiming": true,
        "timestamp": 1700000001420
      }
    ],
    "longTasks": [
      {
        "id": "lt-1",
        "navigationId": "nav-1",
        "startTimeMs": 620,
        "durationMs": 124,
        "blockingTimeMs": 74,
        "containerType": "window",
        "timestamp": 1700000000620
      }
    ],
    "resourceSummary": {
      "totalResourcesObserved": 6,
      "avgResourceDurationMs": 412,
      "detailedTimingResourceCount": 6,
      "byCategory": [
        {
          "category": "script",
          "label": "JavaScript",
          "count": 1,
          "percentage": 17,
          "avgDurationMs": 510,
          "maxDurationMs": 510,
          "totalTransferBytes": 588082
        }
      ]
    }
  }
}
```

> **Validation rule**: Nullable values (`ttfbMs`, `lcp.value`, `inp.value`, `cls.value`, `maxDurationMs`, `avgResourceDurationMs`) indicate unavailable or unmeasured signals and MUST NOT be coerced to `0`.

### 2.4 Diagnostic Finding & Evidence Schema (`deterministicFindings`)

Matches `PerformanceFinding` in `extension/src/analysis/performance-analysis-engine.ts`:

```json
{
  "id": "cwv:lcp",
  "category": "core-web-vitals",
  "severity": "high",
  "priorityGroup": "critical-high",
  "metricOrResource": "LCP",
  "observedValue": "4.16 s",
  "title": "Largest Contentful Paint is 4.16 s (Poor)",
  "simpleExplanation": "Measured Largest Contentful Paint reached 4.16 s (4160 ms), exceeding the <= 2.50 s Good threshold.",
  "whyItMatters": "Visitors judge whether a page loads quickly by how soon the primary above-the-fold text or hero image finishes drawing.",
  "possibleCauses": [
    "Render-blocking CSS stylesheets or synchronous scripts delaying initial paint.",
    "Slow server response time (TTFB) or unprioritized hero image/font loading."
  ],
  "suggestedNextSteps": [
    "Inspect slowest above-the-fold JavaScript, CSS, and image assets in the Resource breakdown."
  ],
  "verificationSteps": [
    "Reload the page with cache disabled and confirm observed LCP drops to <= 2.50 s."
  ],
  "supportingEvidence": [
    "Observed LCP: 4.16 s (4160 ms)",
    "Good threshold: <= 2.50 s (Needs Improvement <= 4.00 s, Poor > 4.00 s)",
    "Lifecycle state: Finalized across 2 candidate(s)"
  ],
  "confidence": "high"
}
```

#### Evidence & Certainty Contract

- `severity` (`critical | high | medium | low`): Ranked severity determined by explicit thresholds (`PERFORMANCE_THRESHOLDS`).
- `confidence` (`high | medium | low`): Epistemic certainty (e.g., `high` when finalized / multi-sample / TAO-enabled; `low` for isolated brief pauses or masked cross-origin entries).
- `supportingEvidence`: Ordered list of strictly observed factual statements (numbers, lifecycle states, counts).
- `possibleCauses`: Explicitly framed hypotheses; backend LLM agents must preserve the distinction between `supportingEvidence` and `possibleCauses`.

---

## 3. Expected FastAPI REST API Contract

### `POST /api/v1/performance/analyze`

Accepts validated sanitized telemetry + deterministic local findings and returns correlated AI-assisted diagnosis from Flowise (or a graceful deterministic fallback if Flowise is unreachable).

#### Request Body (`PerformanceAnalysisRequest`)

- `contractVersion`: `"1.0.0"`
- `capturedAt`: integer epoch ms
- `pageContext`: see §2.2
- `measurements`: see §2.3 (bounded lists validated via Pydantic: e.g., `navigations <= 25`, `slowestResources <= 20`, `longTasks <= 50`)
- `deterministicFindings`: array of `PerformanceFinding` (§2.4, `<= 30`)
- `correlatedIssuesSummary` *(optional)*: anonymized counts or cross-domain hints (e.g., concurrent `http5xxCount`, `jsErrorCount` — zero raw secrets/stacks containing tokens)

#### Response Body (`PerformanceAnalysisResponse`)

```json
{
  "contractVersion": "1.0.0",
  "requestId": "req-7f3a1c2d",
  "generatedAt": 1700000012500,
  "source": "flowise-agentflow-v2",
  "overallAssessment": "degraded",
  "executiveSummary": "Main content took 4.16 s to paint, likely delayed by render-blocking CSS/JS and a 2.72 s hero image load.",
  "rootCauseHypotheses": [
    {
      "relatedFindingIds": ["cwv:lcp", "resource:slow:https://cdn.example.com/hero.svg"],
      "severity": "high",
      "confidence": "medium",
      "title": "Render-blocking startup resources paired with unprioritized hero image",
      "confirmedFacts": [
        "Observed LCP reached 4160 ms (finalized).",
        "hero.svg loaded in 2720 ms starting at 1420 ms."
      ],
      "possibleCauses": [
        "Initial stylesheets/scripts delayed image discovery until 1420 ms."
      ],
      "recommendedActions": [
        "Inline critical styles or defer non-critical JS so hero image discovery begins earlier."
      ],
      "verificationSteps": [
        "Reload with DevTools cache disabled and verify LCP drops <= 2.50 s."
      ]
    }
  ],
  "warnings": [
    "INP was not measured because no user click or key interaction occurred prior to analysis."
  ]
}
```

#### Error & Degraded-Mode Behavior

- **`422 Unprocessable Entity`**: Invalid schema, negative durations/timestamps, or oversized arrays failing Pydantic bounds.
- **`502` / `504` (Flowise/Gemini upstream timeout or failure)**: FastAPI returns a structured error envelope (`{ "detail": "...", "fallbackSupported": true }`), allowing DevLens UI to keep displaying local deterministic diagnostics (`analyzePerformanceSnapshot`) seamlessly.

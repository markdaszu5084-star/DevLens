import type {
  IssueSeverity,
  NormalizedResourceCategory,
  PerformanceLongTaskRecord,
  PerformanceMetricObservation,
  PerformanceMetricRating,
  PerformanceNavigationTimingSample,
  PerformanceResourceRecord,
} from "../shared/types";

export type PerformanceFindingCategory =
  | "core-web-vitals"
  | "long-tasks"
  | "resource-timing"
  | "navigation";

export type PerformanceFindingConfidence = "high" | "medium" | "low";

export type PerformancePriorityGroup = "critical-high" | "improvement";

export type OverallPerformanceAssessment =
  | "healthy"
  | "needs-attention"
  | "degraded"
  | "insufficient-data";

export interface PerformanceFinding {
  id: string;
  category: PerformanceFindingCategory;
  severity: IssueSeverity;
  priorityGroup: PerformancePriorityGroup;
  metricOrResource: string;
  observedValue: string;
  title: string;
  simpleExplanation: string;
  whyItMatters: string;
  possibleCauses: readonly string[];
  suggestedNextSteps: readonly string[];
  verificationSteps: readonly string[];
  supportingEvidence: readonly string[];
  confidence: PerformanceFindingConfidence;
}

export interface DuplicateResourceGroup {
  navigationId: string;
  url: string;
  category: NormalizedResourceCategory;
  count: number;
  totalDurationMs: number;
}

export interface ResourceCategoryMetric {
  category: NormalizedResourceCategory;
  label: string;
  count: number;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  totalTransferBytes: number;
}

export interface PerformanceAnalysisInput {
  lcp: PerformanceMetricObservation;
  inp: PerformanceMetricObservation;
  cls: PerformanceMetricObservation;
  navigations: readonly PerformanceNavigationTimingSample[];
  resources: readonly PerformanceResourceRecord[];
  longTasks: readonly PerformanceLongTaskRecord[];
  longTaskApiSupported: boolean;
}

export interface PerformanceAnalysisResult {
  overallAssessment: OverallPerformanceAssessment;
  findings: readonly PerformanceFinding[];
  criticalAndHighFindings: readonly PerformanceFinding[];
  improvementOpportunities: readonly PerformanceFinding[];
  duplicateResourceRequests: readonly DuplicateResourceGroup[];
  largeResources: readonly PerformanceResourceRecord[];
  slowResources: readonly PerformanceResourceRecord[];
  longTaskSummary: {
    count: number;
    totalBlockingTimeMs: number;
    maxDurationMs: number | null;
    isRepeated: boolean;
    rating: PerformanceMetricRating;
  };
}

/**
 * Explicit deterministic thresholds and heuristic constants.
 */
export const PERFORMANCE_THRESHOLDS = {
  LCP_GOOD_MS: 2500,
  LCP_POOR_MS: 4000,
  LCP_CRITICAL_MS: 6000,
  INP_GOOD_MS: 200,
  INP_POOR_MS: 500,
  INP_CRITICAL_MS: 1000,
  CLS_GOOD: 0.1,
  CLS_POOR: 0.25,
  CLS_CRITICAL: 0.5,
  LONG_TASK_MIN_MS: 50,
  LONG_TASK_REPEATED_COUNT: 3,
  LONG_TASK_HIGH_PEAK_MS: 200,
  LONG_TASK_CRITICAL_PEAK_MS: 500,
  LONG_TASK_TBT_HIGH_MS: 300,
  LONG_TASK_TBT_CRITICAL_MS: 800,
  TTFB_WARN_MS: 800,
  TTFB_HIGH_MS: 1800,
  SLOW_RESOURCE_MS: 1000,
  CRITICAL_RESOURCE_DURATION_MS: 2500,
  LARGE_CODE_ASSET_BYTES: 512_000,
  CRITICAL_CODE_ASSET_BYTES: 1_048_576,
  LARGE_MEDIA_ASSET_BYTES: 1_048_576,
  CRITICAL_MEDIA_ASSET_BYTES: 2_097_152,
  CATEGORY_HIGH_AVG_MS: 500,
  CATEGORY_CRITICAL_AVG_MS: 1200,
  CATEGORY_HIGH_TOTAL_MS: 2000,
} as const;

export const RESOURCE_CATEGORY_LABELS: Record<NormalizedResourceCategory, string> = {
  script: "JavaScript",
  stylesheet: "CSS",
  image: "Images",
  font: "Fonts",
  "fetch-xhr": "Fetch / XHR",
  document: "Document",
  other: "Other",
};

const STARTUP_CRITICAL_CATEGORIES: ReadonlySet<NormalizedResourceCategory> =
  new Set(["script", "stylesheet", "document", "font"]);

const CODE_CATEGORIES: ReadonlySet<NormalizedResourceCategory> = new Set([
  "script",
  "stylesheet",
  "font",
]);

const SEVERITY_RANK: Record<IssueSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const CONFIDENCE_RANK: Record<PerformanceFindingConfidence, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export function rateLcpMs(valueMs: number | null): PerformanceMetricRating {
  if (valueMs === null || !Number.isFinite(valueMs) || valueMs < 0) {
    return "unavailable";
  }
  if (valueMs <= PERFORMANCE_THRESHOLDS.LCP_GOOD_MS) {
    return "good";
  }
  if (valueMs <= PERFORMANCE_THRESHOLDS.LCP_POOR_MS) {
    return "needs-improvement";
  }
  return "poor";
}

export function rateInpMs(valueMs: number | null): PerformanceMetricRating {
  if (valueMs === null || !Number.isFinite(valueMs) || valueMs < 0) {
    return "unavailable";
  }
  if (valueMs <= PERFORMANCE_THRESHOLDS.INP_GOOD_MS) {
    return "good";
  }
  if (valueMs <= PERFORMANCE_THRESHOLDS.INP_POOR_MS) {
    return "needs-improvement";
  }
  return "poor";
}

export function rateClsScore(value: number | null): PerformanceMetricRating {
  if (value === null || !Number.isFinite(value) || value < 0) {
    return "unavailable";
  }
  if (value <= PERFORMANCE_THRESHOLDS.CLS_GOOD) {
    return "good";
  }
  if (value <= PERFORMANCE_THRESHOLDS.CLS_POOR) {
    return "needs-improvement";
  }
  return "poor";
}

export function rateLongTasks(
  count: number,
  totalBlockingTimeMs: number,
  maxDurationMs: number | null,
  supported: boolean
): PerformanceMetricRating {
  if (!supported && count === 0) {
    return "unavailable";
  }
  if (count === 0) {
    return "good";
  }
  if (
    count >= PERFORMANCE_THRESHOLDS.LONG_TASK_REPEATED_COUNT ||
    totalBlockingTimeMs > PERFORMANCE_THRESHOLDS.LONG_TASK_TBT_HIGH_MS ||
    (maxDurationMs !== null &&
      maxDurationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_HIGH_PEAK_MS)
  ) {
    return "poor";
  }
  return "needs-improvement";
}

export function formatBytesReadable(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes >= 1_048_576) {
    return `${(bytes / 1_048_576).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

function toPriorityGroup(severity: IssueSeverity): PerformancePriorityGroup {
  return severity === "critical" || severity === "high"
    ? "critical-high"
    : "improvement";
}

function buildCoreWebVitalsFindings(
  input: PerformanceAnalysisInput
): PerformanceFinding[] {
  const findings: PerformanceFinding[] = [];
  const lcpRating = rateLcpMs(input.lcp.value);
  const inpRating = rateInpMs(input.inp.value);
  const clsRating = rateClsScore(input.cls.value);

  if (
    input.lcp.value !== null &&
    (lcpRating === "needs-improvement" || lcpRating === "poor")
  ) {
    const valueMs = input.lcp.value;
    const seconds = (valueMs / 1000).toFixed(2);
    const severity: IssueSeverity =
      lcpRating === "poor"
        ? valueMs > PERFORMANCE_THRESHOLDS.LCP_CRITICAL_MS &&
          input.lcp.isFinalized
          ? "critical"
          : "high"
        : "medium";
    const confidence: PerformanceFindingConfidence = input.lcp.isFinalized
      ? "high"
      : "medium";

    findings.push({
      id: "cwv:lcp",
      category: "core-web-vitals",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: "LCP",
      observedValue: `${seconds} s`,
      title: `Largest Contentful Paint is ${seconds} s (${lcpRating === "poor" ? "Poor" : "Needs Improvement"})`,
      simpleExplanation: `Measured Largest Contentful Paint reached ${seconds} s (${Math.round(valueMs)} ms), exceeding the <= 2.50 s Good threshold.`,
      whyItMatters:
        "Visitors judge whether a page loads quickly by how soon the primary above-the-fold text or hero image finishes drawing.",
      possibleCauses: [
        "Render-blocking CSS stylesheets or synchronous scripts delaying initial paint.",
        "Slow server response time (TTFB) or unprioritized hero image/font loading.",
        "Main-thread JavaScript initialization work delaying visual rendering.",
      ],
      suggestedNextSteps: [
        "Inspect slowest above-the-fold JavaScript, CSS, and image assets in the Resource breakdown.",
        "Ensure the primary hero image avoids lazy-loading and considers fetchpriority='high'.",
        "Defer non-critical scripts and trim unused render-blocking styles.",
      ],
      verificationSteps: [
        "Reload the page with cache disabled and confirm observed LCP drops to <= 2.50 s.",
      ],
      supportingEvidence: [
        `Observed LCP: ${seconds} s (${Math.round(valueMs)} ms)`,
        `Good threshold: <= 2.50 s (Needs Improvement <= 4.00 s, Poor > 4.00 s)`,
        `Lifecycle state: ${input.lcp.isFinalized ? "Finalized" : "Provisional"} across ${input.lcp.sampleCount} candidate(s)`,
      ],
      confidence,
    });
  }

  if (
    input.inp.value !== null &&
    input.inp.sampleCount > 0 &&
    (inpRating === "needs-improvement" || inpRating === "poor")
  ) {
    const valueMs = input.inp.value;
    const severity: IssueSeverity =
      inpRating === "poor"
        ? valueMs > PERFORMANCE_THRESHOLDS.INP_CRITICAL_MS &&
          input.inp.sampleCount >= 2
          ? "critical"
          : "high"
        : "medium";
    const confidence: PerformanceFindingConfidence =
      input.inp.sampleCount >= 2 ? "high" : "medium";

    findings.push({
      id: "cwv:inp",
      category: "core-web-vitals",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: "INP",
      observedValue: `${Math.round(valueMs)} ms`,
      title: `Interaction to Next Paint is ${Math.round(valueMs)} ms (${inpRating === "poor" ? "Poor" : "Needs Improvement"})`,
      simpleExplanation: `Observed user interaction latency reached ${Math.round(valueMs)} ms across ${input.inp.sampleCount} measured interaction(s), exceeding the <= 200 ms Good target.`,
      whyItMatters:
        "Delays above 200 ms make clicks, taps, and typing feel sluggish or unresponsive.",
      possibleCauses: [
        "Heavy synchronous JavaScript handlers executing immediately on user click or input.",
        "Large DOM updates or forced layout recalculations before the browser can paint the next frame.",
      ],
      suggestedNextSteps: [
        "Check Long Tasks (> 50 ms) around interaction timestamps.",
        "Keep click/input handlers lightweight and defer non-visual background work until after paint.",
      ],
      verificationSteps: [
        "Repeat the same interactions and verify INP falls to <= 200 ms.",
      ],
      supportingEvidence: [
        `Observed INP: ${Math.round(valueMs)} ms across ${input.inp.sampleCount} interaction(s)`,
        `Good threshold: <= 200 ms (Needs Improvement <= 500 ms, Poor > 500 ms)`,
      ],
      confidence,
    });
  }

  if (
    input.cls.value !== null &&
    (clsRating === "needs-improvement" || clsRating === "poor")
  ) {
    const clsVal = input.cls.value;
    const severity: IssueSeverity =
      clsRating === "poor"
        ? clsVal > PERFORMANCE_THRESHOLDS.CLS_CRITICAL &&
          input.cls.sampleCount >= 2
          ? "critical"
          : "high"
        : "medium";

    findings.push({
      id: "cwv:cls",
      category: "core-web-vitals",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: "CLS",
      observedValue: clsVal.toFixed(3),
      title: `Cumulative Layout Shift is ${clsVal.toFixed(3)} (${clsRating === "poor" ? "Poor" : "Needs Improvement"})`,
      simpleExplanation: `Observed maximum unexpected layout-shift session window scored ${clsVal.toFixed(3)} across ${input.cls.sampleCount} shift(s), exceeding the <= 0.100 Good threshold.`,
      whyItMatters:
        "Unexpected page jumps interrupt reading and cause users to click the wrong button or link.",
      possibleCauses: [
        "Images, embeds, or dynamic widgets rendered without reserved width/height or aspect-ratio space.",
        "Late-loading web fonts causing text reflow or UI banners inserted above existing content.",
      ],
      suggestedNextSteps: [
        "Reserve explicit width/height or CSS aspect-ratio space on images and dynamic containers.",
        "Check the Event Timeline to correlate shift timestamps with image or font loads.",
      ],
      verificationSteps: [
        "Reload and scroll through the page while confirming CLS remains <= 0.100.",
      ],
      supportingEvidence: [
        `Observed CLS: ${clsVal.toFixed(3)} across ${input.cls.sampleCount} unexpected layout shift(s)`,
        `Good threshold: <= 0.100 (Needs Improvement <= 0.250, Poor > 0.250)`,
      ],
      confidence: input.cls.sampleCount >= 2 ? "high" : "medium",
    });
  }

  return findings;
}

function buildLongTaskFindings(
  input: PerformanceAnalysisInput
): PerformanceFinding[] {
  const tasks = input.longTasks.filter(
    (task) => task.durationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_MIN_MS
  );
  if (tasks.length === 0) {
    return [];
  }

  const totalBlockingTimeMs = tasks.reduce(
    (sum, t) => sum + t.blockingTimeMs,
    0
  );
  const maxDurationMs = tasks.reduce(
    (max, t) => (t.durationMs > max ? t.durationMs : max),
    0
  );
  const avgDurationMs = Math.round(
    tasks.reduce((sum, t) => sum + t.durationMs, 0) / tasks.length
  );
  const isRepeated =
    tasks.length >= PERFORMANCE_THRESHOLDS.LONG_TASK_REPEATED_COUNT;
  const inpPoor = rateInpMs(input.inp.value) === "poor";

  let severity: IssueSeverity;
  let confidence: PerformanceFindingConfidence;

  if (
    (isRepeated &&
      (maxDurationMs >= PERFORMANCE_THRESHOLDS.LONG_TASK_CRITICAL_PEAK_MS ||
        totalBlockingTimeMs >=
          PERFORMANCE_THRESHOLDS.LONG_TASK_TBT_CRITICAL_MS)) ||
    (maxDurationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_HIGH_PEAK_MS && inpPoor)
  ) {
    severity = "critical";
    confidence = "high";
  } else if (
    isRepeated ||
    totalBlockingTimeMs > PERFORMANCE_THRESHOLDS.LONG_TASK_TBT_HIGH_MS ||
    maxDurationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_HIGH_PEAK_MS
  ) {
    severity = "high";
    confidence = isRepeated ? "high" : "medium";
  } else {
    severity = "low";
    confidence = "low";
  }

  const title = isRepeated
    ? `Repeated main-thread Long Tasks detected (${tasks.length} tasks, peak ${maxDurationMs} ms)`
    : maxDurationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_HIGH_PEAK_MS
      ? `Long main-thread blocking task detected (${maxDurationMs} ms peak)`
      : `Isolated main-thread pause observed (${tasks.length} task${tasks.length === 1 ? "" : "s"}, ${maxDurationMs} ms max)`;

  const simpleExplanation = isRepeated
    ? `Observed ${tasks.length} main-thread tasks exceeding 50 ms (average ${avgDurationMs} ms, peak ${maxDurationMs} ms, total blocking time ${totalBlockingTimeMs} ms).`
    : `Observed ${tasks.length} main-thread task(s) above 50 ms (peak ${maxDurationMs} ms). An isolated pause may not always be noticeable to users unless it occurs right during scrolling or user input.`;

  return [
    {
      id: isRepeated ? "long-task:repeated" : "long-task:isolated",
      category: "long-tasks",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: "Long Tasks (> 50 ms)",
      observedValue: `${tasks.length} task(s) · ${totalBlockingTimeMs} ms TBT`,
      title,
      simpleExplanation,
      whyItMatters:
        "While a task runs continuously on the main thread past 50 ms, clicks, keyboard input, and animations cannot paint until it yields.",
      possibleCauses: [
        "Large JavaScript bundle parsing or synchronous module execution during load.",
        "Expensive synchronous loops, JSON parsing, or unbatched state/DOM updates.",
        "Third-party scripts running heavy initialization work.",
      ],
      suggestedNextSteps: [
        "Inspect the Long-Task Duration Chart and Timeline to see whether pauses occur during initial load or user interaction.",
        "Split large bundles or yield long synchronous loops with smaller async chunks.",
      ],
      verificationSteps: [
        "Reload and exercise interactive controls, confirming fewer tasks > 50 ms and lower blocking time.",
      ],
      supportingEvidence: [
        `Task count (> 50 ms): ${tasks.length}`,
        `Peak duration: ${maxDurationMs} ms · Average: ${avgDurationMs} ms`,
        `Cumulative blocking time (> 50 ms): ${totalBlockingTimeMs} ms`,
        `Long-task API attribution is limited to container context; exact JS function stacks require DevTools Performance profiling.`,
      ],
      confidence,
    },
  ];
}

function buildNavigationFindings(
  navigations: readonly PerformanceNavigationTimingSample[]
): PerformanceFinding[] {
  const ttfbSamples = navigations
    .map((n) => n.ttfbMs)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const latestNav = navigations[navigations.length - 1];
  if (!latestNav || latestNav.ttfbMs === null) {
    return [];
  }

  const ttfb = latestNav.ttfbMs;
  if (ttfb <= PERFORMANCE_THRESHOLDS.TTFB_WARN_MS) {
    return [];
  }

  const consistentlySlow =
    ttfbSamples.length >= 2 &&
    ttfbSamples.filter((v) => v > PERFORMANCE_THRESHOLDS.TTFB_WARN_MS).length >=
      2;
  const severity: IssueSeverity =
    ttfb > PERFORMANCE_THRESHOLDS.TTFB_HIGH_MS ? "high" : "medium";
  const confidence: PerformanceFindingConfidence = consistentlySlow
    ? "high"
    : "medium";

  return [
    {
      id: "navigation:ttfb",
      category: "navigation",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: "TTFB",
      observedValue: `${ttfb} ms`,
      title: `High Time to First Byte (${ttfb} ms)`,
      simpleExplanation: `Document navigation waited ${ttfb} ms before receiving the first response byte (warning heuristic > ${PERFORMANCE_THRESHOLDS.TTFB_WARN_MS} ms).`,
      whyItMatters:
        "Slow initial server responses delay all downstream stylesheet, script, and hero image downloads, directly impacting LCP.",
      possibleCauses: [
        "Uncached dynamic server rendering or slow upstream database/API work.",
        "HTTP redirect hops before reaching the final document URL.",
        "High network round-trip latency to the origin server.",
      ],
      suggestedNextSteps: [
        "Check Network Monitor for 3xx redirect chains or slow document responses.",
        "Review server/CDN caching headers for HTML responses.",
      ],
      verificationSteps: [
        "Reload the document and confirm TTFB stays <= 800 ms.",
      ],
      supportingEvidence: [
        `Latest TTFB: ${ttfb} ms (document ${latestNav.url})`,
        `Samples > 800 ms: ${ttfbSamples.filter((v) => v > 800).length} of ${ttfbSamples.length} navigation(s)`,
      ],
      confidence,
    },
  ];
}

function buildResourceFindings(resources: readonly PerformanceResourceRecord[]): {
  findings: PerformanceFinding[];
  duplicateGroups: DuplicateResourceGroup[];
  largeResources: PerformanceResourceRecord[];
  slowResources: PerformanceResourceRecord[];
} {
  const findings: PerformanceFinding[] = [];
  if (resources.length === 0) {
    return {
      findings,
      duplicateGroups: [],
      largeResources: [],
      slowResources: [],
    };
  }

  // 1. Slow-loading resources (deduplicated per URL, keeping peak observed timing)
  const slowByUrl = new Map<
    string,
    { peak: PerformanceResourceRecord; count: number }
  >();
  for (const res of resources) {
    if (res.durationMs < PERFORMANCE_THRESHOLDS.SLOW_RESOURCE_MS) {
      continue;
    }
    const existing = slowByUrl.get(res.url);
    if (!existing) {
      slowByUrl.set(res.url, { peak: res, count: 1 });
    } else {
      slowByUrl.set(res.url, {
        peak: res.durationMs > existing.peak.durationMs ? res : existing.peak,
        count: existing.count + 1,
      });
    }
  }

  const slowEntries = [...slowByUrl.values()]
    .sort((a, b) => b.peak.durationMs - a.peak.durationMs)
    .slice(0, 5);
  const slowResources = slowEntries.map((entry) => entry.peak);

  for (const { peak, count } of slowEntries) {
    const isStartupCritical = STARTUP_CRITICAL_CATEGORIES.has(peak.category);
    const severity: IssueSeverity =
      peak.durationMs >= PERFORMANCE_THRESHOLDS.CRITICAL_RESOURCE_DURATION_MS &&
      isStartupCritical
        ? "high"
        : peak.durationMs >= PERFORMANCE_THRESHOLDS.CRITICAL_RESOURCE_DURATION_MS ||
            isStartupCritical
          ? "medium"
          : "low";
    const confidence: PerformanceFindingConfidence = peak.hasDetailedTiming
      ? "high"
      : "medium";

    findings.push({
      id: `resource:slow:${peak.url}`,
      category: "resource-timing",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: peak.url,
      observedValue: `${peak.durationMs} ms`,
      title: `Slow-loading ${RESOURCE_CATEGORY_LABELS[peak.category]} resource (${peak.durationMs} ms)`,
      simpleExplanation: `Resource ${peak.url} took ${peak.durationMs} ms to load (slow-asset heuristic >= ${PERFORMANCE_THRESHOLDS.SLOW_RESOURCE_MS} ms).`,
      whyItMatters: isStartupCritical
        ? "Slow scripts, styles, fonts, or documents can block page rendering and delay LCP."
        : "Slow background or media files compete for network bandwidth and can delay visual completeness.",
      possibleCauses: [
        "Large payload size or unoptimized compression/formatting.",
        "Slow origin/CDN response, cold cache, or connection contention.",
        ...(peak.category === "fetch-xhr"
          ? ["Backend API processing time or upstream dependency delay."]
          : []),
      ],
      suggestedNextSteps: [
        "Verify response caching, compression (Brotli/gzip), and asset size in DevTools Network.",
        ...(isStartupCritical
          ? ["Check whether this asset can be deferred, preconnected, or trimmed."]
          : []),
      ],
      verificationSteps: [
        "Reload after optimizing or caching the asset and confirm duration drops below 1,000 ms.",
      ],
      supportingEvidence: [
        `Peak duration: ${peak.durationMs} ms (${count} slow observation(s))`,
        `Category: ${RESOURCE_CATEGORY_LABELS[peak.category]}`,
        peak.hasDetailedTiming
          ? `Reported transfer size: ${formatBytesReadable(peak.transferSize)}`
          : "Timing-Allow-Origin unavailable; detailed sub-phase/transfer bytes are masked.",
      ],
      confidence,
    });
  }

  // 2. Unusually high transfer sizes (strictly where transferSize > 0 is reported)
  const largeByUrl = new Map<string, PerformanceResourceRecord>();
  for (const res of resources) {
    if (res.transferSize <= 0) {
      continue;
    }
    const isCode = CODE_CATEGORIES.has(res.category);
    const minBytes = isCode
      ? PERFORMANCE_THRESHOLDS.LARGE_CODE_ASSET_BYTES
      : PERFORMANCE_THRESHOLDS.LARGE_MEDIA_ASSET_BYTES;
    if (res.transferSize < minBytes) {
      continue;
    }
    const existing = largeByUrl.get(res.url);
    if (!existing || res.transferSize > existing.transferSize) {
      largeByUrl.set(res.url, res);
    }
  }
  const largeResources = [...largeByUrl.values()]
    .sort((a, b) => b.transferSize - a.transferSize)
    .slice(0, 5);

  for (const res of largeResources) {
    const isCode = CODE_CATEGORIES.has(res.category);
    const highThreshold = isCode
      ? PERFORMANCE_THRESHOLDS.CRITICAL_CODE_ASSET_BYTES
      : PERFORMANCE_THRESHOLDS.CRITICAL_MEDIA_ASSET_BYTES;
    const severity: IssueSeverity =
      res.transferSize >= highThreshold ? "high" : "medium";
    const formattedSize = formatBytesReadable(res.transferSize);

    findings.push({
      id: `resource:size:${res.url}`,
      category: "resource-timing",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: res.url,
      observedValue: formattedSize,
      title: `Large ${RESOURCE_CATEGORY_LABELS[res.category]} transfer size (${formattedSize})`,
      simpleExplanation: `Observed transfer size of ${formattedSize} for ${res.url}, exceeding the ${formatBytesReadable(isCode ? PERFORMANCE_THRESHOLDS.LARGE_CODE_ASSET_BYTES : PERFORMANCE_THRESHOLDS.LARGE_MEDIA_ASSET_BYTES)} size heuristic.`,
      whyItMatters: isCode
        ? "Large JavaScript, CSS, or font transfers slow down downloads and increase main-thread parsing/execution work."
        : "Oversized media or data payloads increase bandwidth wait time, especially on slower networks.",
      possibleCauses: [
        isCode
          ? "Unminified bundles, missing tree-shaking, or missing Brotli/gzip compression."
          : "Uncompressed PNG/JPEG images or full-resolution media sent to smaller containers.",
      ],
      suggestedNextSteps: [
        isCode
          ? "Audit bundle contents, enable Brotli/gzip compression, and code-split non-startup modules."
          : "Serve modern formats (WebP/AVIF) sized to display dimensions.",
      ],
      verificationSteps: [
        "Confirm reported transferSize decreases on a fresh uncached reload.",
      ],
      supportingEvidence: [
        `Reported transferSize: ${formattedSize} (${res.transferSize.toLocaleString("en-US")} bytes)`,
        `Load duration: ${res.durationMs} ms`,
      ],
      confidence: "high",
    });
  }

  // 3. Resource categories with high aggregate loading cost
  const byCategory = new Map<
    NormalizedResourceCategory,
    PerformanceResourceRecord[]
  >();
  for (const res of resources) {
    const list = byCategory.get(res.category) ?? [];
    list.push(res);
    byCategory.set(res.category, list);
  }

  for (const [category, items] of byCategory.entries()) {
    if (items.length < 2) {
      continue;
    }
    const totalDurationMs = items.reduce((sum, r) => sum + r.durationMs, 0);
    const avgDurationMs = Math.round(totalDurationMs / items.length);
    const maxDurationMs = items.reduce(
      (max, r) => (r.durationMs > max ? r.durationMs : max),
      0
    );
    const meetsHeuristic =
      avgDurationMs >= PERFORMANCE_THRESHOLDS.CATEGORY_HIGH_AVG_MS ||
      (items.length >= 3 &&
        totalDurationMs >= PERFORMANCE_THRESHOLDS.CATEGORY_HIGH_TOTAL_MS);
    if (!meetsHeuristic) {
      continue;
    }

    const totalBytes = items.reduce((sum, r) => sum + r.transferSize, 0);
    const label = RESOURCE_CATEGORY_LABELS[category];
    const severity: IssueSeverity =
      avgDurationMs >= PERFORMANCE_THRESHOLDS.CATEGORY_CRITICAL_AVG_MS
        ? "high"
        : "medium";

    findings.push({
      id: `resource:category:${category}`,
      category: "resource-timing",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: label,
      observedValue: `${avgDurationMs} ms avg (${items.length} files)`,
      title: `High ${label} loading cost (${avgDurationMs} ms avg across ${items.length} files)`,
      simpleExplanation: `Observed ${items.length} ${label} resources averaging ${avgDurationMs} ms (cumulative ${totalDurationMs} ms, peak ${maxDurationMs} ms).`,
      whyItMatters:
        "Consistent delays across an entire asset category compound network contention and slow page readiness.",
      possibleCauses: [
        "Too many unbundled or uncached files requested simultaneously.",
        "Large assets or slow CDN/origin delivery for this asset group.",
      ],
      suggestedNextSteps: [
        "Compare asset category averages and prioritize optimizing the slowest files listed in DevLens.",
      ],
      verificationSteps: [
        `Confirm ${label} category average duration drops below 500 ms.`,
      ],
      supportingEvidence: [
        `Category: ${label} · Count: ${items.length}`,
        `Mean duration: ${avgDurationMs} ms · Peak: ${maxDurationMs} ms · Cumulative: ${totalDurationMs} ms`,
        totalBytes > 0
          ? `Reported cumulative transfer: ${formatBytesReadable(totalBytes)}`
          : "Transfer bytes unavailable (cached or TAO-restricted).",
      ],
      confidence: items.some((i) => i.hasDetailedTiming) ? "high" : "medium",
    });
  }

  // 4. Potentially duplicated resource requests within the same navigationId
  const dupBuckets = new Map<
    string,
    {
      navigationId: string;
      url: string;
      category: NormalizedResourceCategory;
      count: number;
      totalDurationMs: number;
    }
  >();
  for (const res of resources) {
    const key = `${res.navigationId}::${res.url}`;
    const current = dupBuckets.get(key);
    if (!current) {
      dupBuckets.set(key, {
        navigationId: res.navigationId,
        url: res.url,
        category: res.category,
        count: 1,
        totalDurationMs: res.durationMs,
      });
    } else {
      current.count += 1;
      current.totalDurationMs += res.durationMs;
    }
  }

  const duplicateGroups = [...dupBuckets.values()]
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  for (const dup of duplicateGroups) {
    const isApiCall = dup.category === "fetch-xhr";
    const severity: IssueSeverity = dup.count >= 3 ? "medium" : "low";
    const confidence: PerformanceFindingConfidence = isApiCall
      ? "low"
      : "medium";

    findings.push({
      id: `resource:duplicate:${dup.navigationId}:${dup.url}`,
      category: "resource-timing",
      severity,
      priorityGroup: toPriorityGroup(severity),
      metricOrResource: dup.url,
      observedValue: `${dup.count}x in one load`,
      title: `Repeated ${RESOURCE_CATEGORY_LABELS[dup.category]} request (${dup.count}x in same navigation)`,
      simpleExplanation: `Observed ${dup.count} resource entries matching sanitized URL ${dup.url} within navigation ${dup.navigationId}.`,
      whyItMatters:
        "Fetching identical scripts, stylesheets, fonts, or data endpoints repeatedly wastes bandwidth and server capacity.",
      possibleCauses: [
        "Missing HTTP cache headers or cache-busting parameters causing re-downloads.",
        "Duplicate component mounts or multiple widgets triggering identical requests.",
        "Note: Query parameters are stripped for privacy, so requests differing only by query params (e.g., pagination) can appear grouped here.",
      ],
      suggestedNextSteps: [
        "Check DevTools Network to confirm whether query strings differed or whether the same resource was requested redundantly.",
        "Deduplicate client data fetching or enable HTTP caching where appropriate.",
      ],
      verificationSteps: [
        "Reload the same route and confirm redundant requests drop to 1 where unintended.",
      ],
      supportingEvidence: [
        `Sanitized URL: ${dup.url}`,
        `Count in navigation ${dup.navigationId}: ${dup.count} (combined duration ${dup.totalDurationMs} ms)`,
        `Query parameters stripped prior to comparison.`,
      ],
      confidence,
    });
  }

  return {
    findings,
    duplicateGroups,
    largeResources,
    slowResources,
  };
}

function deduplicateAndSortFindings(
  rawFindings: readonly PerformanceFinding[]
): PerformanceFinding[] {
  const deduped = new Map<string, PerformanceFinding>();

  for (const finding of rawFindings) {
    const existing = deduped.get(finding.id);
    if (!existing) {
      deduped.set(finding.id, finding);
      continue;
    }

    const keepIncomingSeverity =
      SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.severity];
    const keepIncomingConfidence =
      CONFIDENCE_RANK[finding.confidence] < CONFIDENCE_RANK[existing.confidence];

    const mergedEvidence = Array.from(
      new Set([...existing.supportingEvidence, ...finding.supportingEvidence])
    );

    deduped.set(finding.id, {
      ...(keepIncomingSeverity ? finding : existing),
      confidence: keepIncomingConfidence
        ? finding.confidence
        : existing.confidence,
      supportingEvidence: mergedEvidence,
    });
  }

  return [...deduped.values()].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const confDiff =
      CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence];
    if (confDiff !== 0) {
      return confDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

/**
 * Pure deterministic Performance Analysis Engine.
 * Evaluates collected browser telemetry against Core Web Vitals, Long Task,
 * Navigation, and explicit Resource heuristics without AI or collector coupling.
 */
export function analyzePerformanceData(
  input: PerformanceAnalysisInput
): PerformanceAnalysisResult {
  const longTasksFiltered = input.longTasks.filter(
    (t) => t.durationMs > PERFORMANCE_THRESHOLDS.LONG_TASK_MIN_MS
  );
  const totalBlockingTimeMs = longTasksFiltered.reduce(
    (sum, t) => sum + t.blockingTimeMs,
    0
  );
  const maxDurationMs =
    longTasksFiltered.length > 0
      ? longTasksFiltered.reduce(
          (max, t) => (t.durationMs > max ? t.durationMs : max),
          0
        )
      : null;
  const longTaskRating = rateLongTasks(
    longTasksFiltered.length,
    totalBlockingTimeMs,
    maxDurationMs,
    input.longTaskApiSupported
  );

  const resourceAnalysis = buildResourceFindings(input.resources);
  const combinedFindings = deduplicateAndSortFindings([
    ...buildCoreWebVitalsFindings(input),
    ...buildLongTaskFindings(input),
    ...buildNavigationFindings(input.navigations),
    ...resourceAnalysis.findings,
  ]);

  const criticalAndHighFindings = combinedFindings.filter(
    (f) => f.priorityGroup === "critical-high"
  );
  const improvementOpportunities = combinedFindings.filter(
    (f) => f.priorityGroup === "improvement"
  );

  const hasAnyMeasurement =
    input.navigations.length > 0 ||
    input.resources.length > 0 ||
    longTasksFiltered.length > 0 ||
    input.lcp.value !== null ||
    input.inp.value !== null ||
    input.cls.sampleCount > 0;

  let overallAssessment: OverallPerformanceAssessment;
  if (!hasAnyMeasurement) {
    overallAssessment = "insufficient-data";
  } else if (criticalAndHighFindings.length > 0) {
    overallAssessment = "degraded";
  } else if (improvementOpportunities.length > 0) {
    overallAssessment = "needs-attention";
  } else if (
    input.lcp.value === null ||
    input.inp.value === null ||
    input.cls.value === null
  ) {
    overallAssessment = "insufficient-data";
  } else {
    overallAssessment = "healthy";
  }

  return {
    overallAssessment,
    findings: combinedFindings,
    criticalAndHighFindings,
    improvementOpportunities,
    duplicateResourceRequests: resourceAnalysis.duplicateGroups,
    largeResources: resourceAnalysis.largeResources,
    slowResources: resourceAnalysis.slowResources,
    longTaskSummary: {
      count: longTasksFiltered.length,
      totalBlockingTimeMs,
      maxDurationMs,
      isRepeated:
        longTasksFiltered.length >=
        PERFORMANCE_THRESHOLDS.LONG_TASK_REPEATED_COUNT,
      rating: longTaskRating,
    },
  };
}

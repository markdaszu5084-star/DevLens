import {
  RESOURCE_CATEGORY_LABELS,
  analyzePerformanceData,
  rateClsScore,
  rateInpMs,
  rateLcpMs,
  rateLongTasks,
  type DuplicateResourceGroup,
  type OverallPerformanceAssessment,
  type PerformanceFinding,
} from "./performance-analysis-engine";
import type {
  CoreWebVitalsObservationPoint,
  IssueSeverity,
  NormalizedResourceCategory,
  PerformanceCollectorSnapshot,
  PerformanceLongTaskRecord,
  PerformanceMetricObservation,
  PerformanceMetricRating,
  PerformanceNavigationTimingSample,
  PerformanceResourceRecord,
  PerformanceTimelineEvent,
} from "../shared/types";

export { rateClsScore, rateInpMs, rateLcpMs, rateLongTasks };

export type PerformanceTimeRange =
  | "session"
  | "last-1m"
  | "last-5m"
  | "latest-navigation";

export type PerformanceCategoryFilter =
  | "all"
  | "cwv"
  | "resources"
  | "runtime";

export interface ResourceCategoryStats {
  category: NormalizedResourceCategory;
  label: string;
  count: number;
  percentage: number;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  totalTransferBytes: number;
}

export interface ResourceTrendBucket {
  label: string;
  timestamp: number;
  count: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

export interface LongTaskDurationBucket {
  id: "51-100" | "101-200" | "201-500" | "gt-500";
  label: string;
  beginnerLabel: string;
  count: number;
  percentage: number;
  totalBlockingTimeMs: number;
  color: string;
}

export interface PerformanceRecommendation {
  id: string;
  title: string;
  severity: IssueSeverity;
  metric: "LCP" | "INP" | "CLS" | "Long Tasks" | "TTFB" | "Resources";
  problemDescription: string;
  possibleCauses: readonly string[];
  potentialImpact: string;
  debuggingActions: readonly string[];
  verificationSteps: readonly string[];
}

export interface PerformanceAnalyticsReport {
  hasAnyData: boolean;
  overallAssessment: OverallPerformanceAssessment;
  filteredNavigationCount: number;
  filteredResourceCount: number;
  filteredLongTaskCount: number;
  kpis: {
    lcp: PerformanceMetricObservation;
    inp: PerformanceMetricObservation;
    cls: PerformanceMetricObservation;
    longTasks: {
      count: number;
      totalBlockingTimeMs: number;
      maxDurationMs: number | null;
      supported: boolean;
      rating: PerformanceMetricRating;
    };
    avgResourceDurationMs: number | null;
    detailedTimingResourceCount: number;
    totalResourcesObserved: number;
  };
  navigationTrend: {
    available: boolean;
    points: readonly PerformanceNavigationTimingSample[];
    latest: PerformanceNavigationTimingSample | null;
  };
  cwvTrend: {
    available: boolean;
    availableByMetric: {
      lcp: boolean;
      inp: boolean;
      cls: boolean;
    };
    points: readonly CoreWebVitalsObservationPoint[];
  };
  resourceTrend: {
    available: boolean;
    buckets: readonly ResourceTrendBucket[];
  };
  resourceDistribution: readonly ResourceCategoryStats[];
  coreAssetComparison: readonly ResourceCategoryStats[];
  slowestResources: readonly PerformanceResourceRecord[];
  longTasks: readonly PerformanceLongTaskRecord[];
  longTaskDistribution: readonly LongTaskDurationBucket[];
  timelineEvents: readonly PerformanceTimelineEvent[];
  healthOverview: {
    goodCount: number;
    needsImprovementCount: number;
    poorCount: number;
    unavailableCount: number;
    warnings: readonly string[];
  };
  findings: readonly PerformanceFinding[];
  criticalAndHighFindings: readonly PerformanceFinding[];
  improvementOpportunities: readonly PerformanceFinding[];
  duplicateResourceRequests: readonly DuplicateResourceGroup[];
  recommendations: readonly PerformanceRecommendation[];
}

const CORE_ASSET_ORDER: readonly NormalizedResourceCategory[] = [
  "script",
  "stylesheet",
  "image",
  "font",
];

const ALL_CATEGORY_ORDER: readonly NormalizedResourceCategory[] = [
  "script",
  "stylesheet",
  "image",
  "font",
  "fetch-xhr",
  "document",
  "other",
];

function getTimeCutoff(
  timeRange: PerformanceTimeRange,
  nowMs: number
): number | null {
  if (timeRange === "last-1m") {
    return nowMs - 60_000;
  }
  if (timeRange === "last-5m") {
    return nowMs - 300_000;
  }
  return null;
}

function formatClockBucket(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function buildResourceTrendBuckets(
  resources: readonly PerformanceResourceRecord[]
): ResourceTrendBucket[] {
  if (resources.length === 0) {
    return [];
  }

  const bucketSizeMs = 15_000;
  const grouped = new Map<number, PerformanceResourceRecord[]>();

  for (const res of resources) {
    const bucketKey = Math.floor(res.timestamp / bucketSizeMs) * bucketSizeMs;
    const list = grouped.get(bucketKey) ?? [];
    list.push(res);
    grouped.set(bucketKey, list);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-12)
    .map(([bucketTs, entries]) => {
      const totalDuration = entries.reduce((sum, r) => sum + r.durationMs, 0);
      const maxDurationMs = entries.reduce(
        (max, r) => (r.durationMs > max ? r.durationMs : max),
        0
      );
      return {
        label: formatClockBucket(bucketTs),
        timestamp: bucketTs,
        count: entries.length,
        avgDurationMs: Math.round(totalDuration / entries.length),
        maxDurationMs,
      };
    });
}

function buildResourceDistribution(
  resources: readonly PerformanceResourceRecord[]
): ResourceCategoryStats[] {
  const total = resources.length;
  const byCategory = new Map<
    NormalizedResourceCategory,
    PerformanceResourceRecord[]
  >();

  for (const res of resources) {
    const bucket = byCategory.get(res.category) ?? [];
    bucket.push(res);
    byCategory.set(res.category, bucket);
  }

  return ALL_CATEGORY_ORDER.map((category) => {
    const items = byCategory.get(category) ?? [];
    const count = items.length;
    const percentage = total > 0 ? Math.round((count / total) * 100) : 0;
    const avgDurationMs =
      count > 0
        ? Math.round(
            items.reduce((sum, item) => sum + item.durationMs, 0) / count
          )
        : null;
    const maxDurationMs =
      count > 0
        ? items.reduce(
            (max, item) => (item.durationMs > max ? item.durationMs : max),
            0
          )
        : null;
    const totalTransferBytes = items.reduce(
      (sum, item) => sum + item.transferSize,
      0
    );

    return {
      category,
      label: RESOURCE_CATEGORY_LABELS[category],
      count,
      percentage,
      avgDurationMs,
      maxDurationMs,
      totalTransferBytes,
    };
  });
}

function buildLongTaskDistribution(
  tasks: readonly PerformanceLongTaskRecord[]
): LongTaskDurationBucket[] {
  const specs: ReadonlyArray<{
    id: LongTaskDurationBucket["id"];
    label: string;
    beginnerLabel: string;
    color: string;
    match: (durationMs: number) => boolean;
  }> = [
    {
      id: "51-100",
      label: "51–100 ms",
      beginnerLabel: "Short pause (51–100 ms)",
      color: "#60a5fa",
      match: (d) => d > 50 && d <= 100,
    },
    {
      id: "101-200",
      label: "101–200 ms",
      beginnerLabel: "Moderate pause (101–200 ms)",
      color: "#fbbf24",
      match: (d) => d > 100 && d <= 200,
    },
    {
      id: "201-500",
      label: "201–500 ms",
      beginnerLabel: "Noticeable freeze (201–500 ms)",
      color: "#f97316",
      match: (d) => d > 200 && d <= 500,
    },
    {
      id: "gt-500",
      label: "> 500 ms",
      beginnerLabel: "Severe freeze (> 500 ms)",
      color: "#ef4444",
      match: (d) => d > 500,
    },
  ];

  const total = tasks.length;
  return specs.map((spec) => {
    const matching = tasks.filter((t) => spec.match(t.durationMs));
    const count = matching.length;
    const totalBlockingTimeMs = matching.reduce(
      (sum, t) => sum + t.blockingTimeMs,
      0
    );
    return {
      id: spec.id,
      label: spec.label,
      beginnerLabel: spec.beginnerLabel,
      count,
      percentage: total > 0 ? Math.round((count / total) * 100) : 0,
      totalBlockingTimeMs,
      color: spec.color,
    };
  });
}

function mapFindingMetric(
  finding: PerformanceFinding
): PerformanceRecommendation["metric"] {
  if (finding.category === "core-web-vitals") {
    if (finding.metricOrResource === "LCP") return "LCP";
    if (finding.metricOrResource === "INP") return "INP";
    return "CLS";
  }
  if (finding.category === "long-tasks") return "Long Tasks";
  if (finding.category === "navigation") return "TTFB";
  return "Resources";
}

function mapFindingToRecommendation(
  finding: PerformanceFinding
): PerformanceRecommendation {
  return {
    id: finding.id,
    title: finding.title,
    severity: finding.severity,
    metric: mapFindingMetric(finding),
    problemDescription: finding.simpleExplanation,
    possibleCauses: finding.possibleCauses,
    potentialImpact: finding.whyItMatters,
    debuggingActions: finding.suggestedNextSteps,
    verificationSteps: finding.verificationSteps,
  };
}

/**
 * Computes deterministic Core Web Vitals ratings, trends, resource distributions,
 * long-task metrics, and structured diagnostic findings from observed collector data.
 */
export function analyzePerformanceSnapshot(
  snapshot: PerformanceCollectorSnapshot,
  timeRange: PerformanceTimeRange = "session",
  nowMs: number = Date.now()
): PerformanceAnalyticsReport {
  const latestNav =
    snapshot.navigations[snapshot.navigations.length - 1] ?? null;
  const cutoff = getTimeCutoff(timeRange, nowMs);

  const filteredNavigations = snapshot.navigations.filter((nav) => {
    if (timeRange === "latest-navigation") {
      return latestNav ? nav.id === latestNav.id : true;
    }
    return cutoff !== null ? nav.timestamp >= cutoff : true;
  });

  const filteredCwvHistory = snapshot.cwvHistory.filter((point) => {
    if (timeRange === "latest-navigation") {
      return latestNav ? point.navigationId === latestNav.id : true;
    }
    return cutoff !== null ? point.timestamp >= cutoff : true;
  });

  const filteredResources = snapshot.resources.filter((res) => {
    if (timeRange === "latest-navigation") {
      return latestNav ? res.navigationId === latestNav.id : true;
    }
    return cutoff !== null ? res.timestamp >= cutoff : true;
  });

  const filteredLongTasks = snapshot.longTasks.filter((task) => {
    if (timeRange === "latest-navigation") {
      return latestNav ? task.navigationId === latestNav.id : true;
    }
    return cutoff !== null ? task.timestamp >= cutoff : true;
  });

  const filteredTimelineEvents = snapshot.timelineEvents
    .filter((evt) => {
      if (timeRange === "latest-navigation") {
        return latestNav ? evt.navigationId === latestNav.id : true;
      }
      return cutoff !== null ? evt.timestamp >= cutoff : true;
    })
    .slice()
    .sort((a, b) => a.relativeTimeMs - b.relativeTimeMs);

  const lcp: PerformanceMetricObservation = {
    ...snapshot.lcp,
    rating: rateLcpMs(snapshot.lcp.value),
  };
  const inp: PerformanceMetricObservation = {
    ...snapshot.inp,
    rating: rateInpMs(snapshot.inp.value),
  };
  const cls: PerformanceMetricObservation = {
    ...snapshot.cls,
    rating: rateClsScore(snapshot.cls.value),
  };

  const engineResult = analyzePerformanceData({
    lcp,
    inp,
    cls,
    navigations: filteredNavigations,
    resources: filteredResources,
    longTasks: filteredLongTasks,
    longTaskApiSupported: snapshot.supported.longtask,
  });

  const avgResourceDurationMs =
    filteredResources.length > 0
      ? Math.round(
          filteredResources.reduce((sum, r) => sum + r.durationMs, 0) /
            filteredResources.length
        )
      : null;
  const detailedTimingResourceCount = filteredResources.filter(
    (r) => r.hasDetailedTiming
  ).length;

  const resourceDistribution = buildResourceDistribution(filteredResources);
  const coreAssetComparison = resourceDistribution.filter((entry) =>
    CORE_ASSET_ORDER.includes(entry.category)
  );
  const slowestResources = filteredResources
    .slice()
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 8);
  const resourceBuckets = buildResourceTrendBuckets(filteredResources);
  const longTaskDistribution = buildLongTaskDistribution(filteredLongTasks);
  const cwvTrendAvailableByMetric = {
    lcp: filteredCwvHistory.filter((pt) => pt.lcpMs !== null).length >= 2,
    inp: filteredCwvHistory.filter((pt) => pt.inpMs !== null).length >= 2,
    cls: filteredCwvHistory.filter((pt) => pt.cls !== null).length >= 2,
  };

  const ratings: PerformanceMetricRating[] = [
    lcp.rating,
    inp.rating,
    cls.rating,
    engineResult.longTaskSummary.rating,
  ];
  let goodCount = 0;
  let needsImprovementCount = 0;
  let poorCount = 0;
  let unavailableCount = 0;
  for (const r of ratings) {
    if (r === "good") goodCount += 1;
    else if (r === "needs-improvement") needsImprovementCount += 1;
    else if (r === "poor") poorCount += 1;
    else unavailableCount += 1;
  }

  const warnings: string[] = [];
  if (lcp.rating === "poor" || lcp.rating === "needs-improvement") {
    warnings.push(
      `LCP (${((lcp.value ?? 0) / 1000).toFixed(2)} s) exceeds 2.50 s Good threshold.`
    );
  }
  if (inp.rating === "poor" || inp.rating === "needs-improvement") {
    warnings.push(`INP (${inp.value} ms) exceeds 200 ms Good threshold.`);
  }
  if (cls.rating === "poor" || cls.rating === "needs-improvement") {
    warnings.push(
      `CLS (${(cls.value ?? 0).toFixed(3)}) exceeds 0.100 Good threshold.`
    );
  }
  if (
    engineResult.longTaskSummary.rating === "poor" ||
    engineResult.longTaskSummary.rating === "needs-improvement"
  ) {
    warnings.push(
      `${engineResult.longTaskSummary.count} main-thread long task(s) detected (${engineResult.longTaskSummary.totalBlockingTimeMs} ms blocking time).`
    );
  }
  if (
    filteredResources.length > 0 &&
    detailedTimingResourceCount < filteredResources.length
  ) {
    const restricted = filteredResources.length - detailedTimingResourceCount;
    warnings.push(
      `${restricted} cross-origin resource(s) lack Timing-Allow-Origin headers; transfer sizes or sub-phase timings may report 0.`
    );
  }

  const hasAnyData =
    snapshot.navigations.length > 0 ||
    snapshot.resources.length > 0 ||
    snapshot.longTasks.length > 0 ||
    snapshot.lcp.value !== null ||
    snapshot.inp.value !== null ||
    snapshot.cls.sampleCount > 0;

  return {
    hasAnyData,
    overallAssessment: engineResult.overallAssessment,
    filteredNavigationCount: filteredNavigations.length,
    filteredResourceCount: filteredResources.length,
    filteredLongTaskCount: engineResult.longTaskSummary.count,
    kpis: {
      lcp,
      inp,
      cls,
      longTasks: {
        count: engineResult.longTaskSummary.count,
        totalBlockingTimeMs: engineResult.longTaskSummary.totalBlockingTimeMs,
        maxDurationMs: engineResult.longTaskSummary.maxDurationMs,
        supported: snapshot.supported.longtask,
        rating: engineResult.longTaskSummary.rating,
      },
      avgResourceDurationMs,
      detailedTimingResourceCount,
      totalResourcesObserved: filteredResources.length,
    },
    navigationTrend: {
      available: filteredNavigations.length >= 2,
      points: filteredNavigations,
      latest: filteredNavigations[filteredNavigations.length - 1] ?? null,
    },
    cwvTrend: {
      available: filteredCwvHistory.length >= 2,
      availableByMetric: cwvTrendAvailableByMetric,
      points: filteredCwvHistory,
    },
    resourceTrend: {
      available: resourceBuckets.length >= 2,
      buckets: resourceBuckets,
    },
    resourceDistribution,
    coreAssetComparison,
    slowestResources,
    longTasks: filteredLongTasks,
    longTaskDistribution,
    timelineEvents: filteredTimelineEvents,
    healthOverview: {
      goodCount,
      needsImprovementCount,
      poorCount,
      unavailableCount,
      warnings,
    },
    findings: engineResult.findings,
    criticalAndHighFindings: engineResult.criticalAndHighFindings,
    improvementOpportunities: engineResult.improvementOpportunities,
    duplicateResourceRequests: engineResult.duplicateResourceRequests,
    recommendations: engineResult.findings.map(mapFindingToRecommendation),
  };
}

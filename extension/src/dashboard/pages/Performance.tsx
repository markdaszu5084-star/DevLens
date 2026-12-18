import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Gauge,
  Layers,
  MousePointerClick,
  RefreshCw,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { formatBytesReadable } from "../../analysis/performance-analysis-engine";
import {
  analyzePerformanceSnapshot,
  type PerformanceCategoryFilter,
  type PerformanceTimeRange,
} from "../../analysis/performance-analyzer";
import {
  buildPerformanceNarrative,
  formatTimelineEventNarrative,
  type ExplanationMode,
  type MetricCardViewModel,
} from "../../analysis/performance-narrator";
import type {
  BackendSyncStatus,
  NormalizedResourceCategory,
  PerformanceCollectorSnapshot,
} from "../../shared/types";
import { BackendSyncBadge } from "../components/BackendSyncBadge";
import {
  BarComparisonChart,
  DoughnutChart,
  LineTrendChart,
} from "../components/charts/PerformanceCharts";
import { HealthSummaryHero } from "../components/performance/HealthSummaryHero";
import { HumanDiagnosticCard } from "../components/performance/HumanDiagnosticCard";
import { MetricExplainerCard } from "../components/performance/MetricExplainerCard";

export interface PerformanceProps {
  performanceSnapshot?: PerformanceCollectorSnapshot;
  onClearPerformance?: () => void;
  onRefreshPerformance?: () => void;
  initialMode?: ExplanationMode;
  backendSyncStatus?: BackendSyncStatus;
}

const EMPTY_METRIC = {
  value: null,
  rating: "unavailable" as const,
  supported: false,
  isFinalized: false,
  sampleCount: 0,
};

const EMPTY_PERFORMANCE_SNAPSHOT: PerformanceCollectorSnapshot = {
  state: "idle",
  supported: {
    lcp: false,
    inp: false,
    cls: false,
    longtask: false,
    resource: false,
    navigation: false,
    paint: false,
  },
  lcp: { ...EMPTY_METRIC },
  inp: { ...EMPTY_METRIC },
  cls: { ...EMPTY_METRIC },
  navigations: [],
  cwvHistory: [],
  resources: [],
  longTasks: [],
  timelineEvents: [],
};

const CARD_ICONS: Record<MetricCardViewModel["id"], LucideIcon> = {
  lcp: Gauge,
  inp: MousePointerClick,
  cls: Layers,
  longtasks: Cpu,
  "avg-resource": Clock,
  "total-resources": Activity,
};

const CATEGORY_COLORS: Record<NormalizedResourceCategory, string> = {
  script: "#60a5fa",
  stylesheet: "#c084fc",
  image: "#34d399",
  font: "#fbbf24",
  "fetch-xhr": "#f97316",
  document: "#38bdf8",
  other: "#94a3b8",
};

const TIME_RANGE_OPTIONS: ReadonlyArray<{
  value: PerformanceTimeRange;
  label: string;
}> = [
  { value: "session", label: "Entire Session" },
  { value: "latest-navigation", label: "Latest Load" },
  { value: "last-5m", label: "Last 5 min" },
  { value: "last-1m", label: "Last 1 min" },
];

const CATEGORY_FILTER_OPTIONS: ReadonlyArray<{
  value: PerformanceCategoryFilter;
  beginnerLabel: string;
  developerLabel: string;
}> = [
  { value: "all", beginnerLabel: "All Insights", developerLabel: "All Metrics" },
  {
    value: "cwv",
    beginnerLabel: "Speed & Stability",
    developerLabel: "Core Web Vitals",
  },
  {
    value: "resources",
    beginnerLabel: "Page Files",
    developerLabel: "Resources",
  },
  {
    value: "runtime",
    beginnerLabel: "Responsiveness & Pauses",
    developerLabel: "Runtime & Long Tasks",
  },
];

function formatShortTime(ts: number): string {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function Performance({
  performanceSnapshot = EMPTY_PERFORMANCE_SNAPSHOT,
  onClearPerformance,
  onRefreshPerformance,
  initialMode = "beginner",
  backendSyncStatus,
}: PerformanceProps) {
  const [explanationMode, setExplanationMode] =
    useState<ExplanationMode>(initialMode);
  const [timeRange, setTimeRange] = useState<PerformanceTimeRange>("session");
  const [categoryFilter, setCategoryFilter] =
    useState<PerformanceCategoryFilter>("all");
  const [selectedCwvMetric, setSelectedCwvMetric] = useState<
    "lcp" | "inp" | "cls"
  >("lcp");
  const [longTaskChartView, setLongTaskChartView] = useState<
    "distribution" | "tasks"
  >("distribution");
  const [explainOpenIds, setExplainOpenIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [technicalOpenIds, setTechnicalOpenIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [collapsedFindingIds, setCollapsedFindingIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const report = analyzePerformanceSnapshot(performanceSnapshot, timeRange);
  const narrative = buildPerformanceNarrative(report, explanationMode);
  const isBeginner = explanationMode === "beginner";

  const showCwv = categoryFilter === "all" || categoryFilter === "cwv";
  const showResources =
    categoryFilter === "all" || categoryFilter === "resources";
  const showRuntime = categoryFilter === "all" || categoryFilter === "runtime";

  const hasEnoughSelectedCwvPoints =
    report.cwvTrend.availableByMetric[selectedCwvMetric];

  const toggleIdInSet = (
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
    id: string
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  return (
    <div className="dl-performance">
      {performanceSnapshot.state === "error" && (
        <section className="dl-error-banner" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            {performanceSnapshot.lastErrorMessage ??
              "Unable to read performance telemetry from the inspected window."}
          </span>
        </section>
      )}

      <section className="dl-perf-toolbar" aria-label="Performance controls">
        <div className="dl-perf-toolbar-controls">
          <div className="dl-perf-group-view">
            <div
              className="dl-perf-mode-toggle"
              role="group"
              aria-label="Explanation mode"
            >
              <button
                type="button"
                className={`dl-perf-mode-btn ${isBeginner ? "is-active" : ""}`}
                aria-pressed={isBeginner}
                onClick={() => setExplanationMode("beginner")}
              >
                Simple View
              </button>
              <button
                type="button"
                className={`dl-perf-mode-btn ${!isBeginner ? "is-active" : ""}`}
                aria-pressed={!isBeginner}
                onClick={() => setExplanationMode("developer")}
              >
                Developer View
              </button>
            </div>
          </div>

          <div className="dl-perf-group-filters" role="group" aria-label="Performance filters">
            <label className="dl-perf-control-group">
              <span className="dl-perf-control-label">Window</span>
              <select
                aria-label="Performance time range"
                className="dl-filter-select dl-perf-select--window"
                value={timeRange}
                onChange={(e) =>
                  setTimeRange(e.target.value as PerformanceTimeRange)
                }
              >
                {TIME_RANGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="dl-perf-control-group">
              <span className="dl-perf-control-label">Focus</span>
              <select
                aria-label="Performance metric filter"
                className="dl-filter-select dl-perf-select--focus"
                value={categoryFilter}
                onChange={(e) =>
                  setCategoryFilter(e.target.value as PerformanceCategoryFilter)
                }
              >
                {CATEGORY_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {isBeginner ? opt.beginnerLabel : opt.developerLabel}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {(onRefreshPerformance || onClearPerformance) && (
            <div className="dl-perf-group-actions" role="group" aria-label="Performance actions">
              {onRefreshPerformance && (
                <button
                  type="button"
                  className="dl-secondary-button"
                  onClick={onRefreshPerformance}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>Refresh</span>
                </button>
              )}
              {onClearPerformance && (
                <button
                  type="button"
                  className="dl-secondary-button"
                  onClick={onClearPerformance}
                  disabled={!report.hasAnyData}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div className="dl-perf-status-row" aria-label="Performance monitoring status">
          <span
            className={`dl-perf-monitor-pill dl-perf-monitor-pill--${performanceSnapshot.state}`}
          >
            {performanceSnapshot.state === "active"
              ? "Monitoring active"
              : performanceSnapshot.state === "error"
                ? "Unavailable here"
                : performanceSnapshot.state === "stopped"
                  ? "Paused"
                  : "Initializing"}
          </span>

          {backendSyncStatus && (
            <BackendSyncBadge
              status={backendSyncStatus}
              scopeLabel="performance metrics"
            />
          )}
        </div>
      </section>

      {/* Friendly Performance Overview Hero */}
      <HealthSummaryHero hero={narrative.hero} />

      {!report.hasAnyData ? (
        <section className="dl-page-placeholder" aria-live="polite">
          <div className="dl-placeholder-icon" aria-hidden="true">
            <Gauge size={22} strokeWidth={1.8} />
          </div>
          <h2 className="dl-placeholder-title">
            {performanceSnapshot.state === "idle"
              ? "Starting performance monitoring..."
              : isBeginner
                ? "No speed checkups recorded yet"
                : "Awaiting browser performance telemetry"}
          </h2>
          <p className="dl-placeholder-copy">
            {performanceSnapshot.state === "idle"
              ? "Connecting to browser performance observers in the inspected tab."
              : isBeginner
                ? "Reload the webpage you are testing or click around inside it. DevLens will measure real loading speed, page stability, and responsiveness automatically."
                : "No Navigation, Core Web Vitals, Resource, or Long Task entries recorded yet. Reload the inspected page or click Refresh."}
          </p>
        </section>
      ) : (
        <>
          {/* Human-Readable Statistics Cards with Explain + Technical Details */}
          <section
            className="dl-perf-stats-grid"
            aria-label="Performance key statistics"
          >
            {narrative.cards.map((card) => (
              <MetricExplainerCard
                key={card.id}
                card={card}
                icon={CARD_ICONS[card.id]}
                mode={explanationMode}
                isExplainOpen={explainOpenIds.has(card.id)}
                isTechnicalOpen={
                  !isBeginner
                    ? !technicalOpenIds.has(card.id)
                    : technicalOpenIds.has(card.id)
                }
                onToggleExplain={() => toggleIdInSet(setExplainOpenIds, card.id)}
                onToggleTechnical={() =>
                  toggleIdInSet(setTechnicalOpenIds, card.id)
                }
              />
            ))}
          </section>

          {/* Human-Centred Diagnostics & Warnings */}
          <section
            className="dl-panel"
            aria-label="Human-centred performance diagnostics"
          >
            <div className="dl-panel-header">
              <div>
                <h2 className="dl-panel-title">
                  {isBeginner
                    ? "What We Found & What To Do Next"
                    : "Threshold Diagnostics & Deterministic Recommendations"}
                </h2>
                <p className="dl-panel-subtitle">
                  {isBeginner
                    ? "Separates exact measurements we observed from likely reasons why they happened"
                    : "Confirmed measurements vs. possible causes derived from Core Web Vitals & resource rules"}
                </p>
              </div>
              <div className="dl-perf-rating-summary">
                <span className="dl-perf-pill dl-perf-pill--good">
                  Good: {report.healthOverview.goodCount}
                </span>
                <span className="dl-perf-pill dl-perf-pill--warn">
                  Needs Improvement: {report.healthOverview.needsImprovementCount}
                </span>
                <span className="dl-perf-pill dl-perf-pill--poor">
                  Poor: {report.healthOverview.poorCount}
                </span>
                {narrative.diagnostics.length > 0 && (
                  <button
                    type="button"
                    className="dl-perf-inline-btn"
                    onClick={() => {
                      const allCollapsed = narrative.diagnostics.every((d) =>
                        collapsedFindingIds.has(d.id)
                      );
                      setCollapsedFindingIds(
                        allCollapsed
                          ? new Set()
                          : new Set(narrative.diagnostics.map((d) => d.id))
                      );
                    }}
                  >
                    {narrative.diagnostics.every((d) =>
                      collapsedFindingIds.has(d.id)
                    )
                      ? "Expand all"
                      : "Collapse all"}
                  </button>
                )}
              </div>
            </div>
            <div className="dl-panel-body dl-perf-health-body">
              {report.healthOverview.warnings.length > 0 && (
                <div className="dl-perf-warnings">
                  <h3 className="dl-perf-subheading">
                    {isBeginner ? "Measurement Notes" : "Threshold Warnings"}
                  </h3>
                  <ul>
                    {report.healthOverview.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              )}

              {narrative.diagnostics.length === 0 ? (
                <div className="dl-perf-clean-state">
                  <CheckCircle2 size={18} aria-hidden="true" />
                  <span>
                    {isBeginner
                      ? "No slowdowns or layout jumps crossed warning limits in what we measured so far."
                      : "No performance threshold violations detected in the current observation window."}
                  </span>
                </div>
              ) : (
                <div className="dl-perf-priority-groups">
                  {narrative.criticalAndHighDiagnostics.length > 0 && (
                    <div className="dl-perf-priority-section">
                      <h3 className="dl-perf-priority-heading dl-perf-priority-heading--high">
                        {isBeginner
                          ? `Priority Slowdowns (${narrative.criticalAndHighDiagnostics.length})`
                          : `Critical & High-Priority Findings (${narrative.criticalAndHighDiagnostics.length})`}
                      </h3>
                      <div className="dl-perf-diag-list">
                        {narrative.criticalAndHighDiagnostics.map((diag) => (
                          <HumanDiagnosticCard
                            key={diag.id}
                            diagnostic={diag}
                            isExpanded={!collapsedFindingIds.has(diag.id)}
                            onToggleExpanded={() =>
                              toggleIdInSet(setCollapsedFindingIds, diag.id)
                            }
                            defaultEvidenceExpanded={!isBeginner}
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  {narrative.improvementDiagnostics.length > 0 && (
                    <div className="dl-perf-priority-section">
                      <h3 className="dl-perf-priority-heading dl-perf-priority-heading--improve">
                        {isBeginner
                          ? `Room for Improvement (${narrative.improvementDiagnostics.length})`
                          : `Improvement Opportunities (${narrative.improvementDiagnostics.length})`}
                      </h3>
                      <div className="dl-perf-diag-list">
                        {narrative.improvementDiagnostics.map((diag) => (
                          <HumanDiagnosticCard
                            key={diag.id}
                            diagnostic={diag}
                            isExpanded={!collapsedFindingIds.has(diag.id)}
                            onToggleExpanded={() =>
                              toggleIdInSet(setCollapsedFindingIds, diag.id)
                            }
                            defaultEvidenceExpanded={!isBeginner}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Performance Trend Graphs */}
          {showCwv && (
            <section
              className="dl-overview-split"
              aria-label="Performance trends"
            >
              <article className="dl-panel">
                <div className="dl-panel-header">
                  <div>
                    <h2 className="dl-panel-title">
                      {isBeginner
                        ? "How Page Loading Speed Changed"
                        : "Page Loading Performance Over Time"}
                    </h2>
                    <p className="dl-panel-subtitle">
                      {isBeginner
                        ? "Server start time, ready structure, and full load across page reloads"
                        : "TTFB, DOMContentLoaded, and Load Event timing per navigation"}
                    </p>
                  </div>
                </div>
                <div className="dl-panel-body">
                  {report.navigationTrend.available ? (
                    <LineTrendChart
                      ariaLabel="Page loading performance trend over navigations"
                      unit="ms"
                      series={[
                        {
                          id: "ttfb",
                          label: isBeginner ? "Server Response" : "TTFB",
                          color: "#38bdf8",
                          points: report.navigationTrend.points.map((n, idx) => ({
                            label: `Load ${idx + 1}`,
                            value: n.ttfbMs,
                          })),
                        },
                        {
                          id: "dcl",
                          label: isBeginner ? "Page Structure" : "DOMContentLoaded",
                          color: "#60a5fa",
                          points: report.navigationTrend.points.map((n, idx) => ({
                            label: `Load ${idx + 1}`,
                            value: n.domContentLoadedMs,
                          })),
                        },
                        {
                          id: "load",
                          label: isBeginner ? "Full Load" : "Load Event",
                          color: "#a855f7",
                          points: report.navigationTrend.points.map((n, idx) => ({
                            label: `Load ${idx + 1}`,
                            value: n.loadEventMs,
                          })),
                        },
                      ]}
                    />
                  ) : report.navigationTrend.latest ? (
                    <div className="dl-perf-single-nav">
                      <BarComparisonChart
                        ariaLabel="Single navigation milestone breakdown"
                        unit="ms"
                        items={[
                          {
                            id: "ttfb",
                            label: isBeginner ? "Server First Byte" : "TTFB",
                            value: report.navigationTrend.latest.ttfbMs,
                            color: "#38bdf8",
                            detail:
                              report.navigationTrend.latest.ttfbMs === null
                                ? "Unavailable"
                                : undefined,
                          },
                          {
                            id: "fcp",
                            label: isBeginner
                              ? "First Text or Visuals"
                              : "First Contentful Paint",
                            value: report.navigationTrend.latest.fcpMs,
                            color: "#34d399",
                            detail:
                              report.navigationTrend.latest.fcpMs === null
                                ? "Unavailable"
                                : undefined,
                          },
                          {
                            id: "dcl",
                            label: isBeginner
                              ? "Page Structure Ready"
                              : "DOMContentLoaded",
                            value:
                              report.navigationTrend.latest.domContentLoadedMs,
                            color: "#60a5fa",
                            detail:
                              report.navigationTrend.latest
                                .domContentLoadedMs === null
                                ? "Pending"
                                : undefined,
                          },
                          {
                            id: "load",
                            label: isBeginner ? "Full Page Load" : "Load Event",
                            value: report.navigationTrend.latest.loadEventMs,
                            color: "#a855f7",
                            detail:
                              report.navigationTrend.latest.loadEventMs === null
                                ? "Pending"
                                : undefined,
                          },
                        ]}
                      />
                      <p className="dl-perf-hint">
                        Single navigation recorded — reload or visit another page
                        to compare a real multi-load trend line.
                      </p>
                    </div>
                  ) : (
                    <p className="dl-perf-hint">
                      No navigation timing entries recorded in this window.
                    </p>
                  )}
                </div>
              </article>

              <article className="dl-panel">
                <div className="dl-panel-header">
                  <div>
                    <h2 className="dl-panel-title">
                      {isBeginner
                        ? "Core Experience Scores Over Time"
                        : "Core Web Vitals Observations Over Time"}
                    </h2>
                    <p className="dl-panel-subtitle">
                      {isBeginner
                        ? "Tracks how main speed, click responsiveness, and stability changed during your session"
                        : "Real session checkpoints plotted without interpolating missing observations"}
                    </p>
                  </div>
                  <div
                    className="dl-perf-tab-pills"
                    role="group"
                    aria-label="Select CWV trend metric"
                  >
                    {(["lcp", "inp", "cls"] as const).map((metric) => (
                      <button
                        key={metric}
                        type="button"
                        className={`dl-perf-tab-pill ${
                          selectedCwvMetric === metric ? "is-active" : ""
                        }`}
                        onClick={() => setSelectedCwvMetric(metric)}
                      >
                        {metric.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="dl-panel-body">
                  {hasEnoughSelectedCwvPoints ? (
                    <LineTrendChart
                      ariaLabel={`${selectedCwvMetric.toUpperCase()} observations over time`}
                      unit={selectedCwvMetric === "cls" ? "" : "ms"}
                      threshold={
                        selectedCwvMetric === "lcp"
                          ? {
                              label: "Good <= 2500 ms",
                              value: 2500,
                              color: "#34d399",
                            }
                          : selectedCwvMetric === "inp"
                            ? {
                                label: "Good <= 200 ms",
                                value: 200,
                                color: "#34d399",
                              }
                            : {
                                label: "Good <= 0.1",
                                value: 0.1,
                                color: "#34d399",
                              }
                      }
                      series={[
                        {
                          id: selectedCwvMetric,
                          label: selectedCwvMetric.toUpperCase(),
                          color: "#60a5fa",
                          points: report.cwvTrend.points.map((pt) => ({
                            label: formatShortTime(pt.timestamp),
                            value:
                              selectedCwvMetric === "lcp"
                                ? pt.lcpMs
                                : selectedCwvMetric === "inp"
                                  ? pt.inpMs
                                  : pt.cls,
                          })),
                        },
                      ]}
                    />
                  ) : (
                    <p className="dl-perf-hint">
                      Needs at least 2 observed{" "}
                      {selectedCwvMetric.toUpperCase()} measurements across page
                      loads to plot a real trend line.
                    </p>
                  )}
                </div>
              </article>
            </section>
          )}

          {/* Resource Analysis Visualizations */}
          {showResources && (
            <>
              <section
                className="dl-overview-split"
                aria-label="Resource analysis"
              >
                <article className="dl-panel">
                  <div className="dl-panel-header">
                    <div>
                      <h2 className="dl-panel-title">
                        {isBeginner
                          ? "What Types of Files Loaded"
                          : "Resource Type Distribution"}
                      </h2>
                      <p className="dl-panel-subtitle">
                        {isBeginner
                          ? "Share of scripts, styles, images, fonts, and data calls loaded by this page"
                          : "Observed browser resources grouped by asset type"}
                      </p>
                    </div>
                  </div>
                  <div className="dl-panel-body">
                    {report.kpis.totalResourcesObserved === 0 ? (
                      <p className="dl-perf-hint">
                        No resource timing entries recorded in the current window.
                      </p>
                    ) : (
                      <DoughnutChart
                        ariaLabel="Resource type distribution doughnut chart"
                        total={report.kpis.totalResourcesObserved}
                        centerLabel={isBeginner ? "Files" : "Resources"}
                        slices={report.resourceDistribution.map((entry) => ({
                          id: entry.category,
                          label: entry.label,
                          count: entry.count,
                          percentage: entry.percentage,
                          color: CATEGORY_COLORS[entry.category],
                          detail:
                            entry.avgDurationMs !== null
                              ? `${entry.avgDurationMs} ms avg`
                              : undefined,
                        }))}
                      />
                    )}
                  </div>
                </article>

                <article className="dl-panel">
                  <div className="dl-panel-header">
                    <div>
                      <h2 className="dl-panel-title">
                        {isBeginner
                          ? "Which File Types Took Longest"
                          : "JS, CSS, Images & Font Duration Comparison"}
                      </h2>
                      <p className="dl-panel-subtitle">
                        {isBeginner
                          ? "Average time taken to load code, styling, pictures, and fonts"
                          : "Mean load duration per core asset group"}
                      </p>
                    </div>
                  </div>
                  <div className="dl-panel-body">
                    <BarComparisonChart
                      ariaLabel="Core asset loading duration comparison"
                      unit="ms avg"
                      thresholdValue={500}
                      thresholdLabel="500 ms review threshold"
                      items={report.coreAssetComparison.map((asset) => ({
                        id: asset.category,
                        label: `${asset.label} (${asset.count})`,
                        value: asset.avgDurationMs,
                        color: CATEGORY_COLORS[asset.category],
                        detail:
                          asset.count === 0
                            ? "No samples"
                            : `max ${asset.maxDurationMs ?? 0} ms · ${formatBytesReadable(asset.totalTransferBytes)}`,
                      }))}
                    />
                  </div>
                </article>
              </section>

              <section
                className="dl-overview-split"
                aria-label="Resource trends and slowest assets"
              >
                <article className="dl-panel">
                  <div className="dl-panel-header">
                    <div>
                      <h2 className="dl-panel-title">
                        {isBeginner
                          ? "File Loading Speed Over Time"
                          : "Resource Loading Trends"}
                      </h2>
                      <p className="dl-panel-subtitle">
                        Average resource duration across 15 s observation windows
                      </p>
                    </div>
                  </div>
                  <div className="dl-panel-body">
                    {report.resourceTrend.available ? (
                      <BarComparisonChart
                        ariaLabel="Resource loading duration trend over time"
                        unit="ms avg"
                        items={report.resourceTrend.buckets.map((bucket) => ({
                          id: String(bucket.timestamp),
                          label: bucket.label,
                          value: bucket.avgDurationMs,
                          color: "#38bdf8",
                          detail: `${bucket.count} req(s) · max ${bucket.maxDurationMs} ms`,
                        }))}
                      />
                    ) : (
                      <p className="dl-perf-hint">
                        Needs 2+ time windows with resource activity to render a
                        loading trend.
                      </p>
                    )}
                  </div>
                </article>

                <article className="dl-panel">
                  <div className="dl-panel-header">
                    <div>
                      <h2 className="dl-panel-title">
                        {isBeginner ? "Slowest Files Loaded" : "Slowest Resources"}
                      </h2>
                      <p className="dl-panel-subtitle">
                        {isBeginner
                          ? "Top files that took longest to finish downloading"
                          : "Top sanitized resource URLs by observed duration"}
                      </p>
                    </div>
                  </div>
                  <div className="dl-panel-body">
                    {report.slowestResources.length === 0 ? (
                      <p className="dl-perf-hint">
                        No slow resources observed yet.
                      </p>
                    ) : (
                      <BarComparisonChart
                        ariaLabel="Slowest observed resources bar chart"
                        unit="ms"
                        items={report.slowestResources.map((res) => ({
                          id: res.id,
                          label: res.url,
                          value: res.durationMs,
                          color:
                            res.durationMs > 1000
                              ? "#ef4444"
                              : res.durationMs > 500
                                ? "#f59e0b"
                                : CATEGORY_COLORS[res.category],
                          detail: `${res.category}${
                            res.hasDetailedTiming ? "" : " · limited timing info"
                          }`,
                        }))}
                      />
                    )}
                  </div>
                </article>
              </section>
            </>
          )}

          {/* Runtime Performance Visualizations */}
          {showRuntime && (
            <section
              className="dl-overview-split"
              aria-label="Runtime performance"
            >
              <article className="dl-panel">
                <div className="dl-panel-header">
                  <div>
                    <h2 className="dl-panel-title">
                      {isBeginner
                        ? "Moments the Browser Paused (Long Tasks)"
                        : "Long-Task Duration Distribution"}
                    </h2>
                    <p className="dl-panel-subtitle">
                      {isBeginner
                        ? "Heavy work lasting over 50 ms that can briefly delay clicks or scrolling"
                        : "Main-thread tasks > 50 ms grouped by duration band or individual task"}
                    </p>
                  </div>
                  <div
                    className="dl-perf-tab-pills"
                    role="group"
                    aria-label="Long-task chart mode"
                  >
                    <button
                      type="button"
                      className={`dl-perf-tab-pill ${
                        longTaskChartView === "distribution" ? "is-active" : ""
                      }`}
                      onClick={() => setLongTaskChartView("distribution")}
                    >
                      Distribution
                    </button>
                    <button
                      type="button"
                      className={`dl-perf-tab-pill ${
                        longTaskChartView === "tasks" ? "is-active" : ""
                      }`}
                      onClick={() => setLongTaskChartView("tasks")}
                    >
                      Recent Tasks
                    </button>
                  </div>
                </div>
                <div className="dl-panel-body">
                  {report.longTasks.length === 0 ? (
                    <p className="dl-perf-hint">
                      {isBeginner
                        ? "Great news: no heavy browser pauses (> 50 ms) occurred in this window."
                        : "No main-thread tasks above 50 ms recorded in this window."}
                    </p>
                  ) : longTaskChartView === "distribution" ? (
                    <BarComparisonChart
                      ariaLabel="Long-task duration distribution"
                      unit="task(s)"
                      items={report.longTaskDistribution.map((bucket) => ({
                        id: bucket.id,
                        label: isBeginner ? bucket.beginnerLabel : bucket.label,
                        value: bucket.count,
                        color: bucket.color,
                        detail: `${bucket.percentage}% · ${bucket.totalBlockingTimeMs} ms blocking`,
                      }))}
                    />
                  ) : (
                    <BarComparisonChart
                      ariaLabel="Recent long-task durations"
                      unit="ms"
                      thresholdValue={200}
                      thresholdLabel="50 ms pause floor / 200 ms noticeable delay"
                      items={report.longTasks.slice(-10).map((task, idx) => ({
                        id: task.id,
                        label: isBeginner
                          ? `Pause #${idx + 1} (${(task.startTimeMs / 1000).toFixed(2)}s in)`
                          : `Task #${idx + 1} @ ${task.startTimeMs} ms${
                              task.containerType ? ` (${task.containerType})` : ""
                            }`,
                        value: task.durationMs,
                        color: task.durationMs > 200 ? "#ef4444" : "#f59e0b",
                        detail: `${task.blockingTimeMs} ms blocking`,
                      }))}
                    />
                  )}
                </div>
              </article>

              <article className="dl-panel">
                <div className="dl-panel-header">
                  <div>
                    <h2 className="dl-panel-title">
                      {isBeginner
                        ? "Step-by-Step Load Timeline"
                        : "Performance Event Timeline"}
                    </h2>
                    <p className="dl-panel-subtitle">
                      {isBeginner
                        ? "Key moments as the page appeared, responded, and ran work"
                        : "Chronological browser milestones, interactions, shifts & long tasks"}
                    </p>
                  </div>
                </div>
                <div className="dl-panel-body">
                  {report.timelineEvents.length === 0 ? (
                    <p className="dl-perf-hint">
                      No timeline events recorded in the current window.
                    </p>
                  ) : (
                    <ul className="dl-perf-timeline">
                      {report.timelineEvents.slice(-14).map((evt) => {
                        const formatted = formatTimelineEventNarrative(
                          evt,
                          explanationMode
                        );
                        return (
                          <li key={evt.id} className="dl-perf-timeline-item">
                            <span className="dl-perf-timeline-offset">
                              +{evt.relativeTimeMs} ms
                            </span>
                            <span
                              className={`dl-perf-timeline-badge dl-perf-timeline-badge--${evt.kind}`}
                            >
                              {formatted.badge}
                            </span>
                            <span className="dl-perf-timeline-label">
                              {formatted.label}
                            </span>
                            {evt.durationMs !== undefined && (
                              <span className="dl-perf-timeline-meta">
                                {evt.durationMs} ms
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </article>
            </section>
          )}
        </>
      )}
    </div>
  );
}

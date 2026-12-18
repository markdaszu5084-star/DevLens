import type {
  PerformanceAnalyticsReport,
} from "./performance-analyzer";
import type {
  PerformanceFinding,
  PerformanceFindingCategory,
  PerformanceFindingConfidence,
  PerformancePriorityGroup,
} from "./performance-analysis-engine";
import type {
  IssueSeverity,
  PerformanceMetricRating,
  PerformanceTimelineEvent,
} from "../shared/types";

export type ExplanationMode = "beginner" | "developer";

export type HealthHeroTone = "neutral" | "good" | "warn" | "poor";

export interface HealthHeroViewModel {
  headline: string;
  summary: string;
  tone: HealthHeroTone;
  completenessLabel: string;
  labScopeNote: string;
}

export interface MetricExplainerDetails {
  whatIsIt: string;
  whyItMatters: string;
  goodTarget: string;
  analogy?: string;
}

export interface MetricCardViewModel {
  id:
  | "lcp"
  | "inp"
  | "cls"
  | "longtasks"
  | "avg-resource"
  | "total-resources";
  title: string;
  shortSubtitle: string;
  displayValue: string;
  rating: PerformanceMetricRating | "informational";
  statusLabel: string;
  tooltipText: string;
  explanation: MetricExplainerDetails;
  technicalDetails: ReadonlyArray<{ label: string; value: string }>;
}

export interface HumanDiagnosticViewModel {
  id: string;
  category: PerformanceFindingCategory;
  priorityGroup: PerformancePriorityGroup;
  metricOrResource: string;
  observedValue: string;
  title: string;
  severity: IssueSeverity;
  metric: "LCP" | "INP" | "CLS" | "Long Tasks" | "TTFB" | "Resources";
  confidence: PerformanceFindingConfidence;
  whatHappened: string;
  whatItMeans: string;
  whyItMatters: string;
  possibleCauses: readonly string[];
  nextSteps: readonly string[];
  verificationStep: string;
  supportingEvidence: readonly string[];
}

export interface PerformanceNarrativeViewModel {
  mode: ExplanationMode;
  hero: HealthHeroViewModel;
  cards: readonly MetricCardViewModel[];
  diagnostics: readonly HumanDiagnosticViewModel[];
  criticalAndHighDiagnostics: readonly HumanDiagnosticViewModel[];
  improvementDiagnostics: readonly HumanDiagnosticViewModel[];
}

function formatMsBeginner(ms: number): string {
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} seconds`;
  }
  return `${Math.round(ms)} ms`;
}

function formatMsDeveloper(ms: number): string {
  return `${Math.round(ms).toLocaleString("en-US")} ms`;
}

function getMetricStatusLabel(
  rating: PerformanceMetricRating,
  hasWaitingReason: boolean,
  mode: ExplanationMode
): string {
  switch (rating) {
    case "good":
      return "Good";
    case "needs-improvement":
      return "Needs Improvement";
    case "poor":
      return "Poor";
    case "unavailable":
      if (hasWaitingReason) {
        return mode === "beginner" ? "Waiting for interaction" : "Awaiting input";
      }
      return "Unavailable";
  }
}

function buildHealthHero(
  report: PerformanceAnalyticsReport,
  mode: ExplanationMode
): HealthHeroViewModel {
  const labScopeNote =
    mode === "beginner"
      ? "Measured live in your browser session right now — this shows how the page feels on your device, not global visitor averages."
      : "Session Lab Telemetry: Derived directly from PerformanceObserver & Navigation/Resource Timing in this DevTools session (not field CrUX p75 data).";

  if (!report.hasAnyData) {
    return {
      headline:
        mode === "beginner"
          ? "Ready to check how your website feels."
          : "Awaiting browser performance telemetry.",
      summary:
        mode === "beginner"
          ? "Reload or browse the open page to measure loading speed, visual stability, and responsiveness."
          : "No Navigation, Core Web Vitals, Resource, or Long Task entries recorded yet. Reload the inspected target or trigger an interaction.",
      tone: "neutral",
      completenessLabel: "No observations yet",
      labScopeNote,
    };
  }

  const { lcp, inp, cls, longTasks } = report.kpis;
  const measuredRatings = [lcp.rating, inp.rating, cls.rating, longTasks.rating];
  const hasPoor =
    measuredRatings.includes("poor") ||
    report.criticalAndHighFindings.length > 0;
  const hasNeedsImprovement =
    measuredRatings.includes("needs-improvement") ||
    report.improvementOpportunities.length > 0;
  const coreCwvUnavailableCount = [lcp.value, inp.value, cls.value].filter(
    (v) => v === null
  ).length;

  if (hasPoor) {
    return {
      headline:
        mode === "beginner"
          ? "Let's investigate what is slowing things down."
          : "Performance bottlenecks detected above priority thresholds.",
      summary:
        mode === "beginner"
          ? `We spotted ${report.criticalAndHighFindings.length || report.healthOverview.poorCount} high-priority slowdown(s) that can make the page feel sluggish or jumpy for visitors.`
          : `${report.criticalAndHighFindings.length} critical/high and ${report.improvementOpportunities.length} improvement finding(s) detected in the current window.`,
      tone: "poor",
      completenessLabel:
        coreCwvUnavailableCount > 0
          ? "Partial session data (issues found)"
          : "Core signals observed",
      labScopeNote,
    };
  }

  if (hasNeedsImprovement) {
    return {
      headline:
        mode === "beginner"
          ? "Your page is taking a little longer to load."
          : "Moderate latency or optimization opportunities observed.",
      summary:
        mode === "beginner"
          ? `Nothing is severely broken, though ${report.improvementOpportunities.length || report.healthOverview.needsImprovementCount} area(s) have room to feel noticeably snappier.`
          : `${report.improvementOpportunities.length} improvement finding(s) detected; review deterministic recommendations below.`,
      tone: "warn",
      completenessLabel:
        coreCwvUnavailableCount > 0
          ? "Partial session data"
          : "Core signals observed",
      labScopeNote,
    };
  }

  if (coreCwvUnavailableCount > 0) {
    const waitingForClickOnly =
      lcp.value !== null && cls.value !== null && inp.value === null;
    return {
      headline: waitingForClickOnly
        ? mode === "beginner"
          ? "Your page loaded well so far — click or type to finish checking responsiveness."
          : "Initial load looks healthy; awaiting user input to measure INP."
        : mode === "beginner"
          ? "Still gathering enough measurements for a full health picture."
          : "Partial telemetry collected; some Core Web Vitals signals are unavailable.",
      summary:
        mode === "beginner"
          ? "Everything measured so far looks healthy, though some checks need a real click, key press, or full load before they can be scored."
          : "Observed metrics meet Good thresholds, but unavailable Core Web Vitals signals prevent issuing an overall passing verdict.",
      tone: "neutral",
      completenessLabel: "Partial session data",
      labScopeNote,
    };
  }

  return {
    headline:
      mode === "beginner"
        ? "Your website is responding well."
        : "All observed Core Web Vitals and runtime checks meet Good thresholds.",
    summary:
      mode === "beginner"
        ? "Main content appeared promptly, buttons respond quickly, and the layout stayed steady during this session."
        : "LCP <= 2.5 s, INP <= 200 ms, CLS <= 0.1, and zero Long Tasks (> 50 ms) observed.",
    tone: "good",
    completenessLabel: "Core signals observed",
    labScopeNote,
  };
}

function buildMetricCards(
  report: PerformanceAnalyticsReport,
  mode: ExplanationMode
): MetricCardViewModel[] {
  const {
    lcp,
    inp,
    cls,
    longTasks,
    avgResourceDurationMs,
    detailedTimingResourceCount,
    totalResourcesObserved,
  } = report.kpis;
  const isBeginner = mode === "beginner";

  const lcpDisplay =
    lcp.value === null
      ? isBeginner
        ? lcp.supported
          ? "Waiting for content"
          : "Not supported"
        : "Unavailable"
      : isBeginner
        ? formatMsBeginner(lcp.value)
        : formatMsDeveloper(lcp.value);

  const inpDisplay =
    inp.value === null
      ? isBeginner
        ? "Waiting for click or key press"
        : "Awaiting input"
      : isBeginner
        ? formatMsBeginner(inp.value)
        : formatMsDeveloper(inp.value);

  const clsDisplay =
    cls.value === null ? "Unavailable" : cls.value.toFixed(3);

  const avgResDisplay =
    avgResourceDurationMs === null
      ? "Unavailable"
      : isBeginner
        ? formatMsBeginner(avgResourceDurationMs)
        : formatMsDeveloper(avgResourceDurationMs);

  return [
    {
      id: "lcp",
      title: isBeginner
        ? "Main Content Load Speed"
        : "LCP (Largest Contentful Paint)",
      shortSubtitle:
        lcp.value === null
          ? isBeginner
            ? "How fast the main headline or hero image appears"
            : "Largest Contentful Paint candidate not observed yet"
          : isBeginner
            ? `Target: 2.50 seconds or faster · ${lcp.isFinalized ? "Final reading" : "Still loading"}`
            : `${lcp.isFinalized ? "Finalized" : "Provisional"} · ${lcp.sampleCount} candidate(s) · Good <= 2,500 ms`,
      displayValue: lcpDisplay,
      rating: lcp.rating,
      statusLabel: getMetricStatusLabel(lcp.rating, lcp.supported, mode),
      tooltipText: isBeginner
        ? "Measures how long it takes for the biggest visible image or text block on screen to finish drawing."
        : "Time from navigationStart until the largest image or text block in the viewport renders (Good <= 2.5 s, Poor > 4.0 s).",
      explanation: {
        whatIsIt:
          "Largest Contentful Paint (LCP) measures when the most prominent content visible on screen finishes rendering.",
        whyItMatters:
          "Visitors judge whether a site feels fast or slow primarily by how soon the main content appears.",
        goodTarget: "Good: <= 2.5 seconds · Needs Improvement: <= 4.0 s · Poor: > 4.0 s",
        analogy:
          "Like opening a book and timing how long it takes before the main page is readable.",
      },
      technicalDetails: [
        { label: "Browser API", value: "PerformanceObserver (largest-contentful-paint)" },
        { label: "Lifecycle State", value: lcp.isFinalized ? "Finalized (input/visibility)" : "Provisional" },
        { label: "Candidates Seen", value: String(lcp.sampleCount) },
        { label: "Observer Supported", value: lcp.supported ? "Yes" : "No" },
      ],
    },
    {
      id: "inp",
      title: isBeginner
        ? "Click & Typing Responsiveness"
        : "INP (Interaction to Next Paint)",
      shortSubtitle:
        inp.value === null
          ? isBeginner
            ? "Click a button or type on the page to measure this"
            : "Needs real click/key interactionId > 0 (never defaults to 0 ms)"
          : isBeginner
            ? `Measured from ${inp.sampleCount} click/key action(s) · Target <= 200 ms`
            : `${inp.sampleCount} interaction(s) · Good <= 200 ms`,
      displayValue: inpDisplay,
      rating: inp.rating,
      statusLabel: getMetricStatusLabel(inp.rating, true, mode),
      tooltipText: isBeginner
        ? "Measures how quickly the page reacts visually after you click a button, tap, or press a key."
        : "Event Timing high-percentile interaction latency grouped by interactionId (Good <= 200 ms, Poor > 500 ms).",
      explanation: {
        whatIsIt:
          "Interaction to Next Paint (INP) checks the delay between a user click, tap, or keypress and the next visual screen update.",
        whyItMatters:
          "If interactions take longer than 200 ms, menus, forms, and buttons feel sticky or unresponsive.",
        goodTarget: "Good: <= 200 ms · Needs Improvement: <= 500 ms · Poor: > 500 ms",
        analogy:
          "Like pressing a light switch and noticing how immediately the room brightens.",
      },
      technicalDetails: [
        { label: "Browser API", value: "PerformanceObserver (event, durationThreshold: 16)" },
        { label: "Observed Interactions", value: String(inp.sampleCount) },
        { label: "Zero-Fallback Policy", value: "Returns null before interaction (never 0 ms)" },
        { label: "Observer Supported", value: inp.supported ? "Yes" : "No" },
      ],
    },
    {
      id: "cls",
      title: isBeginner
        ? "Visual Layout Stability"
        : "CLS (Cumulative Layout Shift)",
      shortSubtitle:
        cls.value === null
          ? "Layout Shift API is unavailable in this environment"
          : isBeginner
            ? `${cls.sampleCount} unexpected jump(s) noticed · Target <= 0.100`
            : `Max 1s/5s session window · ${cls.sampleCount} shift(s) · Good <= 0.1`,
      displayValue: clsDisplay,
      rating: cls.rating,
      statusLabel: getMetricStatusLabel(cls.rating, false, mode),
      tooltipText: isBeginner
        ? "Measures how much page elements unexpectedly jump around while loading."
        : "Max session window layout shift score excluding recent-input shifts (Good <= 0.1, Poor > 0.25).",
      explanation: {
        whatIsIt:
          "Cumulative Layout Shift (CLS) tracks unexpected movement of visible text, images, or buttons after they appear.",
        whyItMatters:
          "Unexpected jumps frustrate readers and cause accidental clicks on the wrong buttons.",
        goodTarget: "Good: <= 0.1 · Needs Improvement: <= 0.25 · Poor: > 0.25",
        analogy:
          "Like trying to read a newspaper while someone keeps nudging the page sideways.",
      },
      technicalDetails: [
        { label: "Browser API", value: "PerformanceObserver (layout-shift, !hadRecentInput)" },
        { label: "Unexpected Shifts", value: String(cls.sampleCount) },
        { label: "Zero Distinction", value: "0.000 means verified zero unexpected top-frame shifts" },
        { label: "Observer Supported", value: cls.supported ? "Yes" : "No" },
      ],
    },
    {
      id: "longtasks",
      title: isBeginner ? "Browser Freeze Pauses" : "Total Long Tasks (> 50 ms)",
      shortSubtitle:
        longTasks.count === 0
          ? isBeginner
            ? "No noticeable browser pauses detected"
            : "0 tasks > 50 ms on the main thread"
          : isBeginner
            ? `${longTasks.totalBlockingTimeMs} ms total pause time above smooth threshold`
            : `${longTasks.totalBlockingTimeMs} ms TBT · peak ${longTasks.maxDurationMs ?? 0} ms`,
      displayValue: isBeginner
        ? `${longTasks.count} ${longTasks.count === 1 ? "pause" : "pauses"}`
        : String(longTasks.count),
      rating: longTasks.rating,
      statusLabel: getMetricStatusLabel(longTasks.rating, false, mode),
      tooltipText: isBeginner
        ? "Counts moments where heavy code kept the browser too busy (> 50 ms) to respond immediately."
        : "Long Task API entries exceeding 50 ms; blocking time sums (duration - 50 ms).",
      explanation: {
        whatIsIt:
          "Long Tasks are uninterrupted JavaScript or rendering work blocks lasting more than 50 milliseconds on the main thread.",
        whyItMatters:
          "While a long task runs, clicks, scrolling, and animations have to wait in line.",
        goodTarget: "Good: 0 long tasks · Watch when > 3 tasks or > 200 ms peak",
        analogy:
          "Like a single slow checkout lane holding up everyone behind it.",
      },
      technicalDetails: [
        { label: "Browser API", value: "PerformanceObserver (longtask)" },
        { label: "Total Blocking Time", value: `${longTasks.totalBlockingTimeMs} ms` },
        { label: "Peak Task Duration", value: longTasks.maxDurationMs !== null ? `${longTasks.maxDurationMs} ms` : "None" },
        { label: "Observer Supported", value: longTasks.supported ? "Yes" : "No" },
      ],
    },
    {
      id: "avg-resource",
      title: isBeginner
        ? "Average File Load Time"
        : "Avg Resource Duration",
      shortSubtitle:
        avgResourceDurationMs === null
          ? isBeginner
            ? "No file timing measurements recorded in this view"
            : "No timed resource entries in selected window"
          : isBeginner
            ? `Across ${totalResourcesObserved} file(s) loaded on the page`
            : `${totalResourcesObserved} resource(s) (${detailedTimingResourceCount} with TAO details)`,
      displayValue: avgResDisplay,
      rating: "informational",
      statusLabel: avgResourceDurationMs === null ? "Unavailable" : "Measured",
      tooltipText: isBeginner
        ? "The average time it took for scripts, styles, images, fonts, and data calls to download."
        : "Mean PerformanceResourceTiming duration across observed entries in the current window.",
      explanation: {
        whatIsIt:
          "Shows the mean download and response duration for files fetched by the page.",
        whyItMatters:
          "Slow scripts, styles, images, or fonts delay how soon the page finishes rendering and becomes interactive.",
        goodTarget: "Informational: Investigate averages > 500 ms or outliers > 1,000 ms",
      },
      technicalDetails: [
        { label: "Browser API", value: "PerformanceObserver (resource)" },
        { label: "Total Timed Resources", value: String(totalResourcesObserved) },
        { label: "Detailed TAO Entries", value: `${detailedTimingResourceCount} of ${totalResourcesObserved}` },
      ],
    },
    {
      id: "total-resources",
      title: isBeginner ? "Files Loaded" : "Total Resources Observed",
      shortSubtitle: `${report.filteredNavigationCount} page load(s) included in this window`,
      displayValue: isBeginner
        ? `${totalResourcesObserved} ${totalResourcesObserved === 1 ? "file" : "files"}`
        : String(totalResourcesObserved),
      rating: "informational",
      statusLabel: "Observed",
      tooltipText: isBeginner
        ? "Total scripts, stylesheets, images, fonts, and network requests observed during this window."
        : "Count of sanitized PerformanceResourceTiming entries stored for the selected window.",
      explanation: {
        whatIsIt:
          "Counts every page resource captured by the browser's Resource Timing timeline.",
        whyItMatters:
          "Loading dozens of unnecessary scripts, large images, or fonts adds network wait time and CPU work.",
        goodTarget: "Informational: Keep critical startup assets lean",
      },
      technicalDetails: [
        { label: "Navigations in Filter", value: String(report.filteredNavigationCount) },
        { label: "Data Sanitization", value: "Query strings, hashes & credentials stripped" },
      ],
    },
  ];
}

function mapFindingMetric(
  finding: PerformanceFinding
): HumanDiagnosticViewModel["metric"] {
  if (finding.category === "core-web-vitals") {
    if (finding.metricOrResource === "LCP") return "LCP";
    if (finding.metricOrResource === "INP") return "INP";
    return "CLS";
  }
  if (finding.category === "long-tasks") return "Long Tasks";
  if (finding.category === "navigation") return "TTFB";
  return "Resources";
}

function buildHumanDiagnostic(
  finding: PerformanceFinding,
  mode: ExplanationMode
): HumanDiagnosticViewModel {
  const metric = mapFindingMetric(finding);

  if (mode === "developer") {
    return {
      id: finding.id,
      category: finding.category,
      priorityGroup: finding.priorityGroup,
      metricOrResource: finding.metricOrResource,
      observedValue: finding.observedValue,
      title: finding.title,
      severity: finding.severity,
      metric,
      confidence: finding.confidence,
      whatHappened: finding.simpleExplanation,
      whatItMeans: `Observed ${finding.metricOrResource} (${finding.observedValue}) exceeded deterministic ${finding.category} heuristics.`,
      whyItMatters: finding.whyItMatters,
      possibleCauses: finding.possibleCauses,
      nextSteps: finding.suggestedNextSteps,
      verificationStep:
        finding.verificationSteps[0] ??
        "Re-measure after applying targeted changes.",
      supportingEvidence: finding.supportingEvidence,
    };
  }

  switch (metric) {
    case "LCP":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title: "Main content took longer than ideal to appear",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans:
          "Visitors had to wait longer than the 2.5-second comfort goal before seeing the main part of the page.",
        whyItMatters:
          "Slow initial visual loading often makes users feel the site is sluggish before they even interact.",
        possibleCauses: [
          "Large hero images or fonts waiting behind other files in line.",
          "Stylesheets or JavaScript code delaying the browser from painting the screen.",
          "Slow initial response from the website's server.",
        ],
        nextSteps: [
          "Check the 'Slowest Files' chart below to see which image, style, or script took longest.",
          "Compress oversized hero images and avoid hiding main above-the-fold images behind lazy-loading.",
          "Load non-essential scripts later so visual content draws first.",
        ],
        verificationStep:
          "Reload the page and confirm Main Content Load Speed drops to 2.50 seconds or less.",
        supportingEvidence: finding.supportingEvidence,
      };
    case "INP":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title: "Clicks or typing felt slightly delayed",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans:
          "After a user clicked or pressed a key, the browser took longer than 200 ms to visibly update the page.",
        whyItMatters:
          "Delays past 200 ms can make buttons look broken or cause users to click twice.",
        possibleCauses: [
          "Heavy JavaScript code running on the main thread right when a button is clicked.",
          "Complex screen re-renders happening all at once after an interaction.",
        ],
        nextSteps: [
          "Check 'Browser Freeze Pauses' to see if long tasks line up with clicks.",
          "Ask your developer to split heavy click handlers into smaller async steps so the screen updates first.",
        ],
        verificationStep:
          "Click the same controls again and confirm responsiveness stays at 200 ms or under.",
        supportingEvidence: finding.supportingEvidence,
      };
    case "CLS":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title: "Page elements shifted unexpectedly on screen",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans:
          "Visible content moved after first appearing instead of staying anchored in place.",
        whyItMatters:
          "Sudden shifts interrupt reading and can make visitors tap the wrong link or button.",
        possibleCauses: [
          "Images, ads, or embeds loading without reserved width and height space.",
          "New banners appearing above existing text after the page already painted.",
        ],
        nextSteps: [
          "Add explicit width and height attributes (or CSS aspect ratios) to images and media boxes.",
          "Reserve space ahead of time for late-loading banners or fonts.",
        ],
        verificationStep:
          "Reload and scroll the page to verify Visual Layout Stability stays at 0.100 or below.",
        supportingEvidence: finding.supportingEvidence,
      };
    case "Long Tasks":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title:
          finding.severity === "low"
            ? "Brief background pause noticed on the page"
            : "Browser briefly paused while running heavy work",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans:
          finding.severity === "low"
            ? "A brief pause occurred while running scripts. Isolated pauses are often invisible unless they happen right during a click."
            : "Repeated bursts of JavaScript or rendering work kept the browser busy for over 50 ms at a time.",
        whyItMatters:
          "While the browser is stuck finishing heavy work, scrolling and button clicks have to wait.",
        possibleCauses: finding.possibleCauses,
        nextSteps: finding.suggestedNextSteps,
        verificationStep:
          finding.verificationSteps[0] ??
          "Re-test the same flow and confirm pause counts and blocking durations decrease.",
        supportingEvidence: finding.supportingEvidence,
      };
    case "TTFB":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title: "The server took a while to send the first response",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans:
          "Before the browser could draw anything, it spent over 800 ms waiting for the server to start replying.",
        whyItMatters:
          "Slow server startup delays every file and visual step that comes after it.",
        possibleCauses: finding.possibleCauses,
        nextSteps: finding.suggestedNextSteps,
        verificationStep:
          "Reload the page and check that initial server response time drops under 800 ms.",
        supportingEvidence: finding.supportingEvidence,
      };
    case "Resources":
      return {
        id: finding.id,
        category: finding.category,
        priorityGroup: finding.priorityGroup,
        metricOrResource: finding.metricOrResource,
        observedValue: finding.observedValue,
        title: finding.id.startsWith("resource:duplicate:")
          ? "The same file address appeared multiple times on one load"
          : finding.id.startsWith("resource:size:")
            ? "A large file may be slowing downloads down"
            : "Some page files took longer than expected to load",
        severity: finding.severity,
        metric,
        confidence: finding.confidence,
        whatHappened: finding.simpleExplanation,
        whatItMeans: finding.id.startsWith("resource:duplicate:")
          ? "Multiple requests matched the same file path in one page load, which can mean duplicated downloads or repeated API calls."
          : "Heavy or slow files use up download time and can delay visuals, fonts, or interactive features.",
        whyItMatters: finding.whyItMatters,
        possibleCauses: finding.possibleCauses,
        nextSteps: finding.suggestedNextSteps,
        verificationStep:
          finding.verificationSteps[0] ??
          "Reload after optimizing the file and confirm load time decreases.",
        supportingEvidence: finding.supportingEvidence,
      };
  }
}

export function formatTimelineEventNarrative(
  event: PerformanceTimelineEvent,
  mode: ExplanationMode
): { badge: string; label: string } {
  if (mode === "developer") {
    return {
      badge: event.kind.toUpperCase(),
      label: event.label,
    };
  }

  switch (event.kind) {
    case "navigation":
      if (event.label === "DOMContentLoaded") {
        return { badge: "STRUCTURE", label: "Page HTML structure finished loading" };
      }
      if (event.label === "Load Event") {
        return { badge: "LOADED", label: "Initial page load finished" };
      }
      return { badge: "PAGE", label: event.label };
    case "fcp":
      return { badge: "FIRST PAINT", label: "First text or visuals appeared" };
    case "lcp":
      return { badge: "MAIN CONTENT", label: "Main visible content updated" };
    case "cls":
      return { badge: "LAYOUT SHIFT", label: "Page elements shifted slightly" };
    case "inp":
      return { badge: "INPUT", label: "User click or key interaction handled" };
    case "longtask":
      return {
        badge: "PAUSE",
        label:
          event.durationMs !== undefined
            ? `Browser paused for ${event.durationMs} ms`
            : "Browser paused briefly",
      };
  }
}

/**
 * Translates an observed PerformanceAnalyticsReport into Beginner-friendly or
 * Developer-focused UI models while keeping underlying measurements identical.
 */
export function buildPerformanceNarrative(
  report: PerformanceAnalyticsReport,
  mode: ExplanationMode
): PerformanceNarrativeViewModel {
  const diagnostics = report.findings.map((finding) =>
    buildHumanDiagnostic(finding, mode)
  );
  return {
    mode,
    hero: buildHealthHero(report, mode),
    cards: buildMetricCards(report, mode),
    diagnostics,
    criticalAndHighDiagnostics: diagnostics.filter(
      (d) => d.priorityGroup === "critical-high"
    ),
    improvementDiagnostics: diagnostics.filter(
      (d) => d.priorityGroup === "improvement"
    ),
  };
}

# DevLens Performance Monitor — Architecture, Collection, Analysis & Testing Guide

## 1. Architecture Overview

The DevLens Performance Monitor follows a strict layered architecture inside a Chrome Manifest V3 extension so telemetry capture, deterministic rule evaluation, human-centred narration, and React visualization remain cleanly separated and ready for optional backend/AI enrichment.

```
[Inspected Page MAIN World — On-Demand via DevTools]
  src/collectors/performance-collector.ts -> createInstallPerformanceListenerScript()
  -> src/shared/page-performance-hook.ts (buffered PerformanceObserver + Navigation/Paint/Resource fallback)
        | (chrome.devtools.inspectedWindow.eval drain, JSON-safe sanitized payload)
        v
[DevTools Extension Collector Layer]
  src/collectors/performance-collector.ts
  -> src/shared/messaging.ts (sanitizeNetworkUrl, isExtensionNetworkUrl)
        | (normalized PerformanceCollectorSnapshot)
        v
[Dashboard State & Lifecycle Hook]
  src/dashboard/hooks/usePerformanceCollector.ts
  src/devtools/devtools.ts (onShown -> DEVLENS_PANEL_SHOWN refresh)
        |
        v
[Deterministic Analysis & Narration Layers]
  src/analysis/performance-analysis-engine.ts (CWV, Long Task, Navigation, Resource rules)
  src/analysis/performance-analyzer.ts      (Time-window filtering, aggregations, trend buckets)
  src/analysis/performance-narrator.ts      (Beginner vs. Developer copy & metric explainers)
        |
        v
[React Visualization Layer]
  src/dashboard/pages/Performance.tsx
  src/dashboard/components/performance/{HealthSummaryHero,MetricExplainerCard,HumanDiagnosticCard}.tsx
  src/dashboard/components/charts/PerformanceCharts.tsx (SVG Line, Bar, Doughnut charts)
```

### Layer Responsibilities & Boundaries

| Layer | Files | Responsibility | Must NOT Contain |
| --- | --- | --- | --- |
| **In-Page Hook** | `src/shared/page-performance-hook.ts` | Self-contained, frozen `MAIN`-world `PerformanceObserver` (`buffered: true`) registration, LCP finalization listeners, bounded event queuing, and immediate URL query/hash/userinfo stripping (injected on-demand via `inspectedWindow.eval`). | Extension APIs, React UI, rule severity scoring. |
| **Collector** | `src/collectors/performance-collector.ts` | Evaluates drain/install/teardown scripts via `chrome.devtools.inspectedWindow.eval`, validates payloads, normalizes resource categories, maintains bounded session history, handles `onNavigated`. | UI state, React imports, AI/network calls. |
| **Shared Models** | `src/shared/types.ts`, `src/shared/messaging.ts` | Canonical TypeScript interfaces (`RawPagePerformancePayload`, `PerformanceCollectorSnapshot`, etc.), URL sanitization, DevTools panel visibility message guards. | Stateful side effects. |
| **Analysis Engine** | `src/analysis/performance-analysis-engine.ts`, `src/analysis/performance-analyzer.ts` | Pure deterministic rules (`analyzePerformanceData`), CWV ratings (`rateLcpMs`, `rateInpMs`, `rateClsScore`, `rateLongTasks`), resource/duplicate/long-task findings, time-window slices & chart datasets. | `chrome.*` APIs, React hooks, AI calls. |
| **Narrative Layer** | `src/analysis/performance-narrator.ts` | Transforms `PerformanceAnalyticsReport` into Beginner (`Simple View`) or `Developer View` hero copy, metric cards, and plain-English diagnostics while separating confirmed facts from possible causes. | Mutating measurements or inventing passing scores for missing metrics. |
| **Dashboard UI** | `src/dashboard/pages/Performance.tsx`, `src/dashboard/components/performance/*`, `src/dashboard/components/charts/PerformanceCharts.tsx` | Pure rendering of collector snapshots via analysis & narrator outputs; expandable technical evidence, metric explainers, interactive chart selection. | Direct collector instantiation or rule computation. |

---

## 2. Data Collection Design

### Manifest V3 & Permissions (`extension/public/manifest.json`)

DevLens registers:
- `devtools_page`: `devtools.html` (registers the `"DevLens"` DevTools panel once and posts `DEVLENS_PANEL_SHOWN` strictly to same-origin `chrome-extension://` windows via `notifyDevToolsPanelShown` on `panel.onShown`)
- `content_scripts`: `error-listener.js` at `"run_at": "document_start"` in `"world": "MAIN"` on `["http://*/*", "https://*/*"]` (Performance monitoring installs on-demand via `inspectedWindow.eval` using `buffered: true` observers)
- `content_security_policy`: `extension_pages: "script-src 'self'; object-src 'none';"`
- `background`: `service_worker` (`background.js`)

No `cookies`, `webRequest`, `debugger`, `host_permissions`, or `storage` permissions are required for Performance Monitor telemetry.

### Observed Browser APIs (`src/shared/page-performance-hook.ts`)

1. **Largest Contentful Paint (`largest-contentful-paint`)**:
   - Observed via `PerformanceObserver({ type: "largest-contentful-paint", buffered: true })`.
   - Finalized on `pointerdown`, `keydown`, `pagehide`, or `document.visibilityState === "hidden"` (following Core Web Vitals rules).
   - Tracks candidate count and element `tagName` only (no DOM tree or text contents).
2. **Interaction to Next Paint (`event`)**:
   - Observed via `PerformanceObserver({ type: "event", buffered: true, durationThreshold: 16 })`.
   - Aggregates worst duration per non-zero `interactionId` across up to 200 distinct interactions and picks the high-percentile interaction duration.
   - Remains `null` (`rating: "unavailable"`) until a genuine user click, tap, or key interaction occurs—never defaults to `0 ms`.
3. **Cumulative Layout Shift (`layout-shift`)**:
   - Observed via `PerformanceObserver({ type: "layout-shift", buffered: true })`.
   - Excludes user-initiated shifts (`hadRecentInput === true`) and computes the maximum 1s-gap / 5s-cap session window score.
4. **Long Tasks (`longtask`)**:
   - Observed via `PerformanceObserver({ type: "longtask", buffered: true })`.
   - Keeps uninterrupted tasks strictly `> 50 ms`; records `startTimeMs`, `durationMs`, and `attribution[0].containerType`.
5. **Resource Timing (`resource`)**:
   - Observed via `PerformanceObserver({ type: "resource", buffered: true })` (with deduplicated `performance.getEntriesByType("resource")` cursor fallback if `resource` observer type is unsupported).
   - Determines `hasDetailedTiming` (`transferSize > 0` or `responseStart > 0`), strips query strings, fragments, and URL credentials, and excludes `chrome-extension://` / DevLens extension URLs.
6. **Navigation & Paint (`navigation`, `paint`)**:
   - Extracts `ttfbMs` (`responseStart - requestStart`), `domInteractiveMs`, `domContentLoadedMs`, `loadEventMs`, and `first-contentful-paint` (`fcpMs`).

### Lifecycle, Bounded Memory & Security Controls

- **Idempotent Hook Installation**: `installPagePerformanceHook` attaches `window.__devlensPerformanceCollector` (version `1`). Re-running on reopen returns `alreadyInstalled: true` without duplicating observers; stale versions are torn down cleanly before replacement.
- **Observer Cleanup**: `teardown()` disconnects every `PerformanceObserver`, removes `pointerdown`, `keydown`, `pagehide`, and `visibilitychange` listeners, clears pending buffers, and deletes the window property.
- **Polling & Concurrency**: `PerformanceCollector` polls every `1000 ms` while mounted (serialized via `lifecycleQueue` + `isDraining` re-entrancy lock) and halts automatically on `stop()` or restricted-page `eval` error (e.g., `chrome://` URLs).
- **Bounded Ring Buffers**:
  - In-page (`page-performance-hook.ts`): `resources <= 300`, `longTasks <= 150`, `timelineEvents <= 200`, tracked `interactionIds <= 200`.
  - In-collector (`performance-collector.ts`): `navigations <= 25`, `cwvHistory <= 40`, `resources <= 400`, `longTasks <= 200`, `timelineEvents <= 250`.
- **Privacy Guarantee**: Query parameters, hashes, URL basic-auth credentials, cookies, request/response bodies, Authorization headers, and DOM content are never collected.

---

## 3. Analysis Engine (`performance-analysis-engine.ts` & `performance-analyzer.ts`)

### Deterministic Thresholds (`PERFORMANCE_THRESHOLDS`)

- **LCP**: Good `<= 2500 ms` · Needs Improvement `<= 4000 ms` · Poor `> 4000 ms` (Critical heuristic `> 6000 ms` finalized)
- **INP**: Good `<= 200 ms` · Needs Improvement `<= 500 ms` · Poor `> 500 ms` (Critical heuristic `> 1000 ms` with `>= 2` interactions)
- **CLS**: Good `<= 0.1` · Needs Improvement `<= 0.25` · Poor `> 0.25` (Critical heuristic `> 0.5` with `>= 2` shifts)
- **Long Tasks (`> 50 ms`)**: Repeated `>= 3` tasks, `totalBlockingTimeMs > 300 ms` (or `>= 800 ms` critical), peak `> 200 ms` (or `>= 500 ms` critical); isolated short tasks receive `low` severity and `low` confidence.
- **Navigation TTFB**: Warning `> 800 ms`, High `> 1800 ms`.
- **Resources**:
  - Slow resource: `>= 1000 ms` (`>= 2500 ms` startup-critical -> `high` severity)
  - Large code asset (`script`/`stylesheet`/`font`): `>= 512,000 B` (`>= 1,048,576 B` -> `high`)
  - Large media/other asset: `>= 1,048,576 B` (`>= 2,097,152 B` -> `high`)
  - Category aggregate cost: `>= 2` files averaging `>= 500 ms` (or `>= 3` totaling `>= 2000 ms`)
  - Intra-navigation duplicates: `>= 2` requests sharing sanitized URL within the same `navigationId`

### Epistemic & Assessment Rules

- Unavailable or unsupported metrics remain `"unavailable"` (`null`) and are never reported as `0` or `"Good"`.
- Overall assessment (`OverallPerformanceAssessment`) returns `"healthy"` **only** when all 3 Core Web Vitals are measured (`!== null`) and zero findings exist; otherwise `"insufficient-data"`, `"needs-attention"`, or `"degraded"`.
- Every `PerformanceFinding` separates measured evidence (`observedValue`, `supportingEvidence`, `confidence`) from explanatory hypotheses (`possibleCauses`).

---

## 4. Testing Instructions

### Automated Verification (Unit + DOM Integration + Regression)

Run inside `extension/`:

```powershell
Set-Location c:\Users\Lenovo\OneDrive\Desktop\DevLens\extension
npm run lint
npm test
npm run build
```

Vitest executes two configured projects (`extension/vitest.config.ts`):
- **`unit` (`node`)**: `performance-collector.test.ts`, `performance-analysis-engine.test.ts`, `performance-analyzer.test.ts`, `performance-narrator.test.ts`, plus JS/Network/Deduplicator/Severity/Recommendation/Panel-refresh suites.
- **`ui` (`jsdom` + `@testing-library/react`)**: `performance-dashboard.test.ts`, `performance-regression.test.ts`, `dashboard-integration.test.ts`.

### Manual Chrome DevTools Verification (`DevLens-Testing`)

1. Start the controlled local test server:
   ```powershell
   node c:\Users\Lenovo\OneDrive\Desktop\DevLens\DevLens-Testing\network-test-server.mjs
   ```
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `c:\Users\Lenovo\OneDrive\Desktop\DevLens\extension\dist`.
3. Open Chrome DevTools -> **DevLens** panel -> **Performance** tab, and load each scenario page under `http://127.0.0.1:4179`:
   - `/perf-baseline.html` (baseline speed + click button to populate INP)
   - `/perf-slow-loading.html` (delayed CSS/JS/hero SVG)
   - `/perf-long-task.html` (isolated vs. repeated main-thread pauses and slow click INP)
   - `/perf-cls.html` (post-load unexpected layout shifts)
   - `/perf-resources.html` (heavy JS bundle, multiple CSS/images, duplicate SVG requests)
   - `/error-test.html` & `/network-test.html` (verify Overview/Errors/Network regression parity)
4. Verify **Simple View** / **Developer View** switching, expandable **Technical details** and diagnostic evidence lists, panel resize responsiveness, and navigation/reopen auto-refresh.

---

## 5. Known Limitations

1. **Cross-origin resource masking (`Timing-Allow-Origin`)**: Cross-origin subresources without `Timing-Allow-Origin` report `transferSize = 0` and masked sub-phase timings (`hasDetailedTiming = false`); size heuristics skip unverified `0 B` entries rather than guessing.
2. **Long Task attribution granularity**: Browser Long Tasks API provides only container context (`window`, `iframe`), not JavaScript function call stacks.
3. **Interaction dependency for INP**: Until a real click, tap, or keypress completes, INP correctly stays `"unavailable"` (`null`).
4. **URL query stripping for duplicates**: Because query strings are stripped for privacy before grouping, requests to the same path with different query params (e.g., paginated fetches `?page=1` and `?page=2`) within one navigation appear as grouped sanitized URLs (noted in `possibleCauses`).
5. **Single-session lab context**: All measurements come from the local inspected Chromium session and do not represent real-user CrUX field distributions.
6. **Restricted Chrome pages**: `chrome://`, Chrome Web Store, and privileged internal pages reject `inspectedWindow.eval`, transitioning the collector to `"error"` with a visible alert banner.

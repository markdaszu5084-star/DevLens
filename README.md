# DevLens

**DevLens** is an intelligent, privacy-first debugging companion for **Chrome DevTools** combining a **Manifest V3 Chrome extension** with a **local-first FastAPI backend** and an optional **LangGraph + Google Gemini** multi-agent diagnostic pipeline.

---

## Table of Contents

- [Features](#features)
  - [Chrome Extension & DevTools Dashboard](#chrome-extension--devtools-dashboard)
  - [Backend API & Multi-Agent AI Pipeline](#backend-api--multi-agent-ai-pipeline)
  - [Privacy & Security Controls](#privacy--security-controls)
- [Tools & Tech Stack](#tools--tech-stack)
- [Project Structure](#project-structure)
- [Configuration & Development](#configuration--development)
  - [Backend (`backend/`)](#backend-backend)
  - [Chrome Extension (`extension/`)](#chrome-extension-extension)
- [Architecture & Contract Documentation](#architecture--contract-documentation)
- [Licenses](#licenses)
  - [Project License](#project-license)
  - [Backend Python Dependencies](#backend-python-dependencies)
  - [Extension JavaScript/TypeScript Dependencies](#extension-javascripttypescript-dependencies)

---

## Features

### Chrome Extension & DevTools Dashboard

Built as a Chrome Manifest V3 extension (`extension/public/manifest.json`) registering a custom **DevLens** panel inside Chrome DevTools (`devtools.html`) with five dedicated views:

1. **Overview (`Overview.tsx`)**
   - Unified diagnostic summary across JavaScript errors, failed network requests, and Core Web Vitals / performance health.
   - Collector health indicators, unified issue filtering/sorting (`severity`, `source`, search), issue detail inspection, and a **Backend Unified Analysis** status and sync control with an explicit AI opt-in toggle (`includeAi`).
2. **JavaScript Errors (`Errors.tsx`)**
   - Captures uncaught runtime exceptions, unhandled Promise rejections, and console errors via a `MAIN`-world `document_start` script (`error-listener.ts`, `page-error-hook.ts`, `console-collector.ts`).
   - Classifies errors (`error-classifier.ts`), deduplicates repeated issue fingerprints (`issue-deduplicator.ts`), scores severity (`severity-scorer.ts`), and provides deterministic rule-based debugging recommendations (`recommendation-engine.ts`).
3. **Network Monitor (`Network.tsx`)**
   - Tracks HTTP request metadata (`network-collector.ts`), classifies `4xx`/`5xx` responses and transport failure subtypes (`network-classifier.ts`, `issue-detector.ts`), and supports filtering by HTTP method, status category, and search query.
4. **Performance (`Performance.tsx`)**
   - Installs on-demand buffered `PerformanceObserver` instrumentation (`page-performance-hook.ts`, `performance-collector.ts`) to measure:
     - **Core Web Vitals**: Largest Contentful Paint (**LCP**), Interaction to Next Paint (**INP**), and Cumulative Layout Shift (**CLS**).
     - **Long Tasks** (`> 50 ms`) and total blocking time.
     - **Resource Timing** and **Navigation / Paint Timing** (`TTFB`, `FCP`, `DOMContentLoaded`, `load`).
   - Runs deterministic performance rules (`performance-analysis-engine.ts`), time-window aggregation and trends (`performance-analyzer.ts`), **Simple View** vs. **Developer View** explanations (`performance-narrator.ts`), and interactive SVG charts (`PerformanceCharts.tsx`).
   - Keeps unmeasured metrics (such as INP prior to user interaction) explicitly as `"unavailable"` (`null`) rather than fabricating `0` or passing scores.
5. **AI Assistant (`Assistant.tsx`)**
   - Displays unified backend analysis and optional multi-agent AI diagnosis (`HypothesisEvidenceSection`, `RecommendationVerificationSection`).
   - Explicitly separates confirmed deterministic evidence from AI root-cause hypotheses and remains usable offline when the backend or AI provider is unavailable.

### Backend API & Multi-Agent AI Pipeline

Built with **FastAPI** and **Pydantic v2** (`backend/app/`):

- **Health & Telemetry Endpoints**:
  - `GET /health` — Operational readiness, application name, and API version without leaking secrets.
  - `POST /api/v1/events/javascript` — Validates and summarizes sanitized JavaScript error batches.
  - `POST /api/v1/events/network` — Validates and summarizes sanitized network request metadata batches.
  - `POST /api/v1/events/performance` — Validates Stage 6.7 Performance Monitor payloads and deterministic findings.
  - `POST /api/v1/analyze` — Coordinates unified JS, Network, and Performance telemetry in `local-first-validation` mode, preserving deterministic issues and measurements verbatim.
- **LangGraph + Google Gemini Enrichment (`backend/app/ai/`)**:
  - Runs strictly behind FastAPI and only on explicit opt-in (`includeAi=true` and `GEMINI_ENABLED=true`).
  - Orchestrates a typed `StateGraph` (`DevLensAnalysisState` in `workflow.py`) with domain specialists:
    - **JavaScript Error Analyst** (`javascript_analyst.py`)
    - **Network Diagnosis Analyst** (`network_analyst.py`)
    - **Performance Analysis Analyst** (`performance_analyst.py`)
    - **Supervisor Agent** (`supervisor.py`) synthesizing cross-domain root causes and prioritized next steps.
  - Uses the **Google Gen AI SDK** (`google-genai`, defaulting to `gemini-4-hydrogen` in `app/core/config.py`) with structured JSON output contracts, evidence-ID anti-hallucination validation (`contracts.py`), configurable timeouts/retries, and graceful fallback to deterministic results on provider errors.

### Privacy & Security Controls

- **Zero Sensitive Capture**: Never collects or transmits cookies, `Authorization` headers, request/response bodies, HTML DOM snapshots, `localStorage`/`sessionStorage`, or query/fragment parameters.
- **Sanitization & Redaction**: Strips URL query strings, hashes, and `user:pass@` credentials on the client (`messaging.ts`) and enforces redaction of sensitive text/tokens/JWTs and bounded context sizes on the backend (`services/sanitization.py`, `ai/privacy.py`).
- **Strict Validation & Boundaries**: Pydantic schemas enforce `extra="forbid"`; CORS restricts access to 32-character `chrome-extension://<id>` and `localhost`/`127.0.0.1` origins (rejecting wildcards); API keys are held server-side only via Pydantic `SecretStr` and never exposed in extension bundles (`VITE_*` variables contain no secrets).
- **Content Security Policy**: Extension pages enforce `script-src 'self'; object-src 'none';` with no `cookies`, `webRequest`, `debugger`, or `storage` permissions required.

---

## Tools & Tech Stack

| Area | Tools & Technologies | Purpose |
| --- | --- | --- |
| **Extension UI** | React 19, TypeScript 6, Lucide React | Component-based DevTools dashboard UI and iconography |
| **Extension Platform** | Chrome Extensions Manifest V3, Chrome DevTools APIs, PerformanceObserver API | DevTools panel registration, `MAIN`-world error capture, and Web Vitals / timing collection |
| **Build & Bundling** | Vite 8, `@vitejs/plugin-react`, TypeScript Compiler (`tsc`) | Multi-entry bundling (`dashboard`, `devtools`, `background`, and IIFE `error-listener.js`) |
| **Extension Testing & Linting** | Vitest 5, jsdom, `@testing-library/react`, `@testing-library/dom`, ESLint 10, `typescript-eslint` | Split `unit` (Node) and `ui` (jsdom) test suites and static code analysis |
| **Backend Web & Validation** | FastAPI, Uvicorn, Pydantic v2, `python-dotenv` | Asynchronous REST API, strict schema validation, ASGI serving, and `.env` loading |
| **AI Orchestration & LLM** | LangGraph, Google Gen AI SDK (`google-genai`), Gemini (`gemini-4-hydrogen`) | Stateful multi-agent diagnostic workflow and structured Gemini inference |
| **Backend Testing & Security** | Pytest, `httpx2`, `pip-audit` | Automated unit/integration/e2e API tests, HTTP test client, and dependency vulnerability auditing |

---

## Project Structure

```text
DevLens/
├── .gitignore
├── README.md
├── backend/
│   ├── .env.example              # Backend environment template (host, port, CORS, Gemini config)
│   ├── requirements.txt          # Pinned Python dependencies
│   ├── app/
│   │   ├── main.py               # FastAPI application factory & CORS/exception middleware
│   │   ├── ai/                   # LangGraph state, privacy scrubbing, Gemini provider, analysts & supervisor
│   │   ├── api/                  # Route handlers (/health, /api/v1/events/*, /api/v1/analyze)
│   │   ├── core/                 # Settings & Gemini configuration loader
│   │   ├── schemas/              # Pydantic v2 CamelCaseModel request/response contracts
│   │   └── services/             # Event ingestion, unified analysis coordination, sanitization
│   └── tests/                    # Pytest suites (API, schemas, privacy, LangGraph, Gemini resilience, E2E)
├── docs/
│   ├── ai-architecture.md
│   ├── backend-integration-contract.md
│   └── performance-monitor-architecture.md
└── extension/
    ├── .env.example              # Public extension build config (VITE_DEVLENS_API_BASE_URL)
    ├── devtools.html             # DevTools page entry
    ├── index.html                # Dashboard HTML entry
    ├── package.json              # Extension scripts & npm dependencies
    ├── vite.config.ts            # Vite + IIFE content script build configuration
    ├── vitest.config.ts          # Vitest multi-project config (unit + ui)
    ├── public/manifest.json      # Chrome Manifest V3 manifest
    ├── src/
    │   ├── analysis/             # Deterministic JS, Network, Performance analyzers & narrators
    │   ├── background/           # Manifest V3 service worker
    │   ├── collectors/           # Console, Network, and Performance collectors
    │   ├── content/              # Document-start MAIN-world error listener
    │   ├── dashboard/            # React pages, components, hooks, charts, and presentation utils
    │   ├── devtools/             # DevTools panel registration & visibility notifications
    │   ├── services/             # Typed FastAPI client & domain sync helpers
    │   └── shared/               # Canonical TypeScript types, messaging guards, and in-page hooks
    └── tests/                    # Vitest unit, integration, regression, and E2E tests
```

---

## Configuration & Development

### Backend (`backend/`)

1. **Configure environment variables**:
   Copy `backend/.env.example` to `backend/.env` and configure values as needed (leave `GEMINI_ENABLED=false` to run purely in local-first validation mode, or set `GEMINI_ENABLED=true` and provide `GEMINI_API_KEY` server-side to enable AI enrichment).

2. **Install dependencies and run the API server**:
   ```powershell
   cd backend
   python -m venv venv
   .\venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
   ```

3. **Run backend tests**:
   ```powershell
   cd backend
   pytest
   ```

### Chrome Extension (`extension/`)

1. **Configure build environment**:
   Copy `extension/.env.example` to `extension/.env` if overriding `VITE_DEVLENS_API_BASE_URL` (defaults to `http://127.0.0.1:8000`). Never put API keys or secrets in extension `.env` files.

2. **Install dependencies, lint, test, and build**:
   ```powershell
   cd extension
   npm install
   npm run lint
   npm test
   npm run build
   ```

3. **Load in Chrome**:
   - Open `chrome://extensions` and enable **Developer mode**.
   - Click **Load unpacked** and select `extension/dist`.
   - Open Chrome DevTools on any `http://` or `https://` page and select the **DevLens** panel.

---

## Architecture & Contract Documentation

- [AI & Multi-Agent Architecture Specification (Stage 8.1 Blueprint)](docs/ai-architecture.md) — Early planning blueprint covering agent boundaries and JSON contracts (the implemented backend in `backend/app/ai/` uses **LangGraph + Google Gemini** directly behind FastAPI).
- [Backend Integration Contract](docs/backend-integration-contract.md) — Versioned JSON schemas, privacy boundaries, and performance measurement contract between the extension and backend.
- [Performance Monitor Architecture Guide](docs/performance-monitor-architecture.md) — Layered collection, `PerformanceObserver` design, deterministic thresholds, testing guide, and known browser limitations.

---

## Licenses

### Project License

No repository-level `LICENSE` file is currently present in this project. Unless a license file is added by the project maintainers, all rights to the DevLens source code remain reserved by the authors.

### Backend Python Dependencies

Declared in `backend/requirements.txt` (licenses verified from installed package metadata):

| Package | Version | License | Role |
| --- | --- | --- | --- |
| `fastapi` | `0.168.1` | MIT | Backend web framework |
| `pydantic` | `2.14.4` | MIT | Schema validation & secret handling (`SecretStr`) |
| `uvicorn` | `0.57.0` | BSD-3-Clause | ASGI server |
| `python-dotenv` | `1.2.4` | BSD-3-Clause | `.env` configuration loader |
| `langgraph` | `1.3.4` | MIT | Multi-agent `StateGraph` orchestration |
| `google-genai` | `3.11.1` | Apache-2.0 | Official Google Gen AI Python SDK |
| `httpx2` | `2.18.1` | BSD-3-Clause | HTTP client used in tests / transport |
| `pytest` | `9.2.0` | MIT | Python testing framework |
| `pip-audit` (`pip_audit`) | `2.10.1` | Apache-2.0 | Python dependency vulnerability auditing |

### Extension JavaScript/TypeScript Dependencies

Declared in `extension/package.json` (licenses verified from installed `node_modules` metadata):

#### Runtime Dependencies

| Package | Version Spec (`Installed`) | License | Role |
| --- | --- | --- | --- |
| `react` | `^19.3.1` (`19.3.1`) | MIT | UI component library |
| `react-dom` | `^19.3.1` (`19.3.1`) | MIT | React DOM renderer |
| `lucide-react` | `^1.88.0` (`1.88.0`) | ISC | SVG icon library |

#### Development Dependencies

| Package | Version Spec (`Installed`) | License | Role |
| --- | --- | --- | --- |
| `typescript` | `~6.0.3` (`6.0.3`) | Apache-2.0 | Static type checking & compilation |
| `vite` | `^8.4.0` (`8.4.1`) | MIT | Frontend & extension bundler |
| `@vitejs/plugin-react` | `^6.3.0` (`6.3.1`) | MIT | Vite React integration |
| `vitest` | `^5.1.2` (`5.1.2`) | MIT | Unit & UI test runner |
| `jsdom` | `^31.3.0` (`31.3.0`) | MIT | DOM environment for UI tests |
| `@testing-library/react` | `^16.3.3` (`16.3.3`) | MIT | React component testing utilities |
| `@testing-library/dom` | `^10.4.2` (`10.4.2`) | MIT | DOM query & event testing utilities |
| `eslint` | `^10.15.0` (`10.16.0`) | MIT | JavaScript/TypeScript linter |
| `@eslint/js` | `^10.0.1` (`10.0.1`) | MIT | ESLint core JS rules |
| `typescript-eslint` | `^8.73.0` (`8.74.0`) | MIT | TypeScript ESLint parser & rules |
| `eslint-plugin-react-hooks` | `^7.1.1` (`7.1.1`) | MIT | React Hooks lint rules |
| `eslint-plugin-react-refresh` | `^0.5.8` (`0.5.8`) | MIT | React Fast Refresh lint rules |
| `globals` | `^17.14.0` (`17.15.0`) | MIT | Global identifier definitions for ESLint |
| `@types/chrome` | `^0.3.10` (`0.3.10`) | MIT | TypeScript types for Chrome Extension APIs |
| `@types/node` | `^26.6.6` (`26.6.11`) | MIT | TypeScript types for Node.js |
| `@types/react` | `^19.3.0` (`19.3.3`) | MIT | TypeScript types for React |
| `@types/react-dom` | `^19.3.0` (`19.3.0`) | MIT | TypeScript types for React DOM |

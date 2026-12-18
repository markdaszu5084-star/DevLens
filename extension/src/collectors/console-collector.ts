import {
  buildErrorFingerprint,
  isExtensionOriginatedError,
  normalizeCapturedError,
  parseCapturedErrors,
  type ErrorCollectorCommand,
  type ErrorCollectorEvent,
  type ErrorCollectorEventListener,
  type ErrorCollectorInterface,
  type ErrorCollectorListener,
} from "../shared/messaging";
import {
  createDrainBufferScript,
  createInstallListenerScript,
  createTeardownListenerScript,
} from "../shared/page-error-hook";
import type {
  CollectorState,
  ErrorCollectorSnapshot,
  JavaScriptErrorRecord,
  RawCapturedError,
} from "../shared/types";

const DEFAULT_POLL_INTERVAL_MS = 750;
const MAX_STORED_ERRORS = 200;

interface EvalResult<T> {
  ok: boolean;
  value?: T;
  errorMessage?: string;
}

function evaluateInInspectedWindow<T>(script: string): Promise<EvalResult<T>> {
  return new Promise((resolve) => {
    if (
      typeof chrome === "undefined" ||
      !chrome.devtools?.inspectedWindow?.eval
    ) {
      resolve({
        ok: false,
        errorMessage: "chrome.devtools.inspectedWindow.eval is unavailable.",
      });
      return;
    }

    try {
      chrome.devtools.inspectedWindow.eval(script, (result, exceptionInfo) => {
        if (exceptionInfo && (exceptionInfo.isError || exceptionInfo.isException)) {
          const detail =
            exceptionInfo.description ||
            exceptionInfo.value ||
            exceptionInfo.code ||
            "Inspected window evaluation failed.";
          resolve({ ok: false, errorMessage: detail });
          return;
        }

        resolve({ ok: true, value: result as T });
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to invoke inspectedWindow.eval.";
      resolve({ ok: false, errorMessage: message });
    }
  });
}

function createUniqueErrorId(sequence: number): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `err-${crypto.randomUUID()}`;
  }
  return `err-${Date.now()}-${sequence}`;
}

function getExtensionId(): string | undefined {
  if (typeof chrome !== "undefined" && chrome.runtime?.id) {
    return chrome.runtime.id;
  }
  return undefined;
}

export interface JavaScriptErrorCollectorOptions {
  pollIntervalMs?: number;
  maxStoredErrors?: number;
}

/**
 * Collects uncaught JavaScript errors and unhandled Promise rejections from the
 * inspected page via chrome.devtools.inspectedWindow.eval.
 */
export class JavaScriptErrorCollector implements ErrorCollectorInterface {
  private readonly pollIntervalMs: number;
  private readonly maxStoredErrors: number;
  private readonly snapshotListeners = new Set<ErrorCollectorListener>();
  private readonly eventListeners = new Set<ErrorCollectorEventListener>();
  private readonly errorIndexByFingerprint = new Map<string, number>();

  private state: CollectorState = "idle";
  private errors: JavaScriptErrorRecord[] = [];
  private lastErrorMessage: string | undefined;
  private lastUpdatedAt: number | undefined;
  private pollTimerId: number | null = null;
  private isDraining = false;
  private shouldMonitor = false;
  private isNavigationListenerRegistered = false;
  private idSequence = 0;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(options: JavaScriptErrorCollectorOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxStoredErrors = options.maxStoredErrors ?? MAX_STORED_ERRORS;
  }

  private readonly handleNavigated = (): void => {
    if (!this.shouldMonitor) {
      return;
    }
    void this.runSerialized(async () => {
      if (!this.shouldMonitor) {
        return;
      }
      await this.activateMonitoring();
    });
  };

  private runSerialized(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private async activateMonitoring(): Promise<void> {
    this.lastErrorMessage = undefined;
    const installed = await this.installOnInspectedWindow();
    if (!installed || !this.shouldMonitor) {
      return;
    }

    this.state = "active";
    this.lastUpdatedAt = Date.now();
    this.startPolling();
    this.emitSnapshot();
  }

  start(): Promise<void> {
    return this.runSerialized(async () => {
      this.shouldMonitor = true;
      this.registerNavigationListener();

      if (this.state === "active") {
        return;
      }

      await this.activateMonitoring();
    });
  }

  stop(): Promise<void> {
    return this.runSerialized(async () => {
      this.shouldMonitor = false;
      this.stopPolling();
      this.unregisterNavigationListener();

      if (this.state === "active") {
        await this.drain();
      }

      await evaluateInInspectedWindow<boolean>(createTeardownListenerScript());
      this.state = "stopped";
      this.lastUpdatedAt = Date.now();
      this.emitSnapshot();
    });
  }

  clear(): void {
    this.errors = [];
    this.errorIndexByFingerprint.clear();
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  getSnapshot(): ErrorCollectorSnapshot {
    return {
      state: this.state,
      errors: [...this.errors],
      lastErrorMessage: this.lastErrorMessage,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  async dispatchCommand(command: ErrorCollectorCommand): Promise<void> {
    switch (command.type) {
      case "ERROR_COLLECTOR_START":
        await this.start();
        break;
      case "ERROR_COLLECTOR_STOP":
        await this.stop();
        break;
      case "ERROR_COLLECTOR_CLEAR":
        this.clear();
        break;
      case "ERROR_COLLECTOR_DRAIN":
        await this.drain();
        break;
    }
  }

  subscribe(listener: ErrorCollectorListener): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  subscribeEvents(listener: ErrorCollectorEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async drain(): Promise<void> {
    if (this.isDraining) {
      return;
    }

    this.isDraining = true;
    try {
      const result = await evaluateInInspectedWindow<unknown>(
        createDrainBufferScript()
      );
      if (!result.ok) {
        this.handleEvalFailure(result.errorMessage);
        return;
      }

      // If the page navigated or cleared globals, re-install listeners silently.
      if (result.value === null && this.state === "active") {
        await this.installOnInspectedWindow();
        return;
      }

      const rawErrors = parseCapturedErrors(result.value);
      if (rawErrors.length > 0) {
        this.ingestRawErrors(rawErrors);
      }
    } finally {
      this.isDraining = false;
    }
  }

  private async installOnInspectedWindow(): Promise<boolean> {
    const result = await evaluateInInspectedWindow<{ installed?: boolean }>(
      createInstallListenerScript()
    );
    if (!result.ok) {
      this.handleEvalFailure(result.errorMessage);
      return false;
    }
    return true;
  }

  private ingestRawErrors(rawErrors: readonly RawCapturedError[]): void {
    const extensionId = getExtensionId();
    const newlyCaptured: JavaScriptErrorRecord[] = [];
    let hasChanges = false;

    for (const raw of rawErrors) {
      if (isExtensionOriginatedError(raw.filename, raw.stack, extensionId)) {
        continue;
      }

      const fingerprint = buildErrorFingerprint(raw);
      const existingIndex = this.errorIndexByFingerprint.get(fingerprint);

      if (existingIndex !== undefined) {
        const existing = this.errors[existingIndex];
        if (existing) {
          this.errors[existingIndex] = {
            ...existing,
            occurrenceCount: existing.occurrenceCount + 1,
            lastSeenAt: Math.max(existing.lastSeenAt, raw.timestamp),
          };
          hasChanges = true;
          continue;
        }
      }

      this.idSequence += 1;
      const record = normalizeCapturedError(
        raw,
        createUniqueErrorId(this.idSequence)
      );
      this.errors.push(record);
      this.errorIndexByFingerprint.set(fingerprint, this.errors.length - 1);
      newlyCaptured.push(record);
      hasChanges = true;
    }

    if (this.errors.length > this.maxStoredErrors) {
      this.errors = this.errors.slice(this.errors.length - this.maxStoredErrors);
      this.rebuildFingerprintIndex();
    }

    if (hasChanges) {
      this.lastUpdatedAt = Date.now();
      for (const captured of newlyCaptured) {
        this.emitEvent({ type: "ERROR_COLLECTOR_CAPTURED", error: captured });
      }
      this.emitSnapshot();
    }
  }

  private rebuildFingerprintIndex(): void {
    this.errorIndexByFingerprint.clear();
    this.errors.forEach((record, index) => {
      this.errorIndexByFingerprint.set(record.fingerprint, index);
    });
  }

  private handleEvalFailure(errorMessage?: string): void {
    this.stopPolling();
    this.state = "error";
    this.lastErrorMessage =
      errorMessage ?? "Unable to access inspected page window.";
    this.lastUpdatedAt = Date.now();
    this.emitSnapshot();
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimerId = window.setInterval(() => {
      void this.drain();
    }, this.pollIntervalMs);
  }

  private stopPolling(): void {
    if (this.pollTimerId !== null) {
      window.clearInterval(this.pollTimerId);
      this.pollTimerId = null;
    }
  }

  private registerNavigationListener(): void {
    if (
      this.isNavigationListenerRegistered ||
      typeof chrome === "undefined" ||
      !chrome.devtools?.network?.onNavigated
    ) {
      return;
    }
    chrome.devtools.network.onNavigated.addListener(this.handleNavigated);
    this.isNavigationListenerRegistered = true;
  }

  private unregisterNavigationListener(): void {
    if (
      !this.isNavigationListenerRegistered ||
      typeof chrome === "undefined" ||
      !chrome.devtools?.network?.onNavigated
    ) {
      return;
    }
    chrome.devtools.network.onNavigated.removeListener(this.handleNavigated);
    this.isNavigationListenerRegistered = false;
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      listener(snapshot);
    }
    this.emitEvent({ type: "ERROR_COLLECTOR_SNAPSHOT", snapshot });
  }

  private emitEvent(event: ErrorCollectorEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }
}

export function createJavaScriptErrorCollector(
  options?: JavaScriptErrorCollectorOptions
): JavaScriptErrorCollector {
  return new JavaScriptErrorCollector(options);
}

export const jsErrorCollector = new JavaScriptErrorCollector();

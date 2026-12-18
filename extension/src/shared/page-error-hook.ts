import type { JavaScriptErrorSource, RawCapturedError } from "./types";

export const PAGE_HOOK_KEY = "__devlensJsErrorCollector";
export const PAGE_HOOK_VERSION = 1;
export const MAX_PAGE_ERROR_BUFFER = 100;

export interface PageErrorHookInstallResult {
  installed: boolean;
  alreadyInstalled: boolean;
  replacedStaleHook: boolean;
  version: number;
}

export interface PageCollectorApi {
  installed: boolean;
  version: number;
  drain: () => RawCapturedError[];
  teardown: () => boolean;
}

interface HookErrorEntryBase {
  message: string;
  source: JavaScriptErrorSource;
  errorType?: string;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
}

/**
 * Installs the MAIN-world page error collector hook on `targetWindow`.
 * Must remain completely self-contained (referencing only parameters and
 * standard globals) so `createInstallListenerScript()` can serialize it safely
 * for `chrome.devtools.inspectedWindow.eval`.
 */
export function installPageErrorHook(
  targetWindow: Window & Record<string, unknown>,
  hookKey: string,
  hookVersion: number,
  maxBuffer: number
): PageErrorHookInstallResult {
  const existingRaw = targetWindow[hookKey];
  const existing =
    existingRaw !== null && typeof existingRaw === "object"
      ? (existingRaw as Partial<PageCollectorApi>)
      : undefined;

  if (
    existing &&
    existing.installed === true &&
    existing.version === hookVersion &&
    typeof existing.drain === "function" &&
    typeof existing.teardown === "function"
  ) {
    return {
      installed: true,
      alreadyInstalled: true,
      replacedStaleHook: false,
      version: hookVersion,
    };
  }

  const buffer: RawCapturedError[] = [];
  let isTornDown = false;

  function pushEntry(entry: RawCapturedError): void {
    if (buffer.length >= maxBuffer) {
      buffer.shift();
    }
    buffer.push(entry);
  }

  let replacedStaleHook = false;
  if (existing) {
    replacedStaleHook = true;
    if (typeof existing.drain === "function") {
      try {
        const priorEntries = existing.drain();
        if (Array.isArray(priorEntries)) {
          for (let i = 0; i < priorEntries.length; i += 1) {
            const candidate = priorEntries[i];
            if (candidate !== null && typeof candidate === "object") {
              pushEntry(candidate);
            }
          }
        }
      } catch {
        // Ignore failures when draining a stale or partial collector.
      }
    }
    if (typeof existing.teardown === "function") {
      try {
        existing.teardown();
      } catch {
        // Ignore failures when tearing down a stale or partial collector.
      }
    }
    try {
      delete targetWindow[hookKey];
    } catch {
      targetWindow[hookKey] = undefined;
    }
  }

  function parseTopFrame(stack: unknown): {
    filename?: string;
    lineNumber?: number;
    columnNumber?: number;
  } {
    if (typeof stack !== "string" || !stack) {
      return {};
    }

    const lines = stack.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? "";
      const match = line.match(/(?:\(|\bat\s+)([^\s()]+):(\d+):(\d+)\)?$/);
      if (match) {
        const lineNumber = Number.parseInt(match[2] ?? "", 10);
        const columnNumber = Number.parseInt(match[3] ?? "", 10);
        return {
          filename: match[1],
          lineNumber:
            Number.isFinite(lineNumber) && lineNumber > 0
              ? lineNumber
              : undefined,
          columnNumber:
            Number.isFinite(columnNumber) && columnNumber > 0
              ? columnNumber
              : undefined,
        };
      }
    }

    return {};
  }

  function buildEntry(base: HookErrorEntryBase): RawCapturedError {
    const entry: RawCapturedError = {
      message: base.message,
      source: base.source,
      timestamp: Date.now(),
    };

    if (typeof base.errorType === "string" && base.errorType) {
      entry.errorType = base.errorType;
    }
    if (typeof base.filename === "string" && base.filename) {
      entry.filename = base.filename;
    }
    if (
      typeof base.lineNumber === "number" &&
      Number.isFinite(base.lineNumber) &&
      base.lineNumber > 0
    ) {
      entry.lineNumber = base.lineNumber;
    }
    if (
      typeof base.columnNumber === "number" &&
      Number.isFinite(base.columnNumber) &&
      base.columnNumber > 0
    ) {
      entry.columnNumber = base.columnNumber;
    }
    if (typeof base.stack === "string" && base.stack) {
      entry.stack = base.stack;
    }

    return entry;
  }

  function onError(event: Event): void {
    if (isTornDown) {
      return;
    }
    if (typeof ErrorEvent !== "undefined" && !(event instanceof ErrorEvent)) {
      return;
    }

    const errorEvent = event as ErrorEvent;
    const err = errorEvent.error as
      | { name?: unknown; message?: unknown; stack?: unknown }
      | null
      | undefined;
    const hasErrorObj = err !== null && typeof err === "object";
    const errorType =
      hasErrorObj && typeof err.name === "string" && err.name
        ? err.name
        : undefined;
    const message =
      (hasErrorObj && typeof err.message === "string" && err.message) ||
      (typeof errorEvent.message === "string" && errorEvent.message) ||
      "Uncaught JavaScript error";
    const stack =
      hasErrorObj && typeof err.stack === "string" ? err.stack : undefined;
    const frame = parseTopFrame(stack);

    pushEntry(
      buildEntry({
        source: "uncaught-error",
        message,
        errorType,
        filename:
          (typeof errorEvent.filename === "string" && errorEvent.filename) ||
          frame.filename,
        lineNumber:
          (typeof errorEvent.lineno === "number" && errorEvent.lineno > 0
            ? errorEvent.lineno
            : undefined) ?? frame.lineNumber,
        columnNumber:
          (typeof errorEvent.colno === "number" && errorEvent.colno > 0
            ? errorEvent.colno
            : undefined) ?? frame.columnNumber,
        stack,
      })
    );
  }

  function onUnhandledRejection(event: Event): void {
    if (isTornDown) {
      return;
    }

    const reason = (event as unknown as { reason?: unknown }).reason;
    let message: string;
    let errorType: string | undefined;
    let stack: string | undefined;

    if (reason !== null && typeof reason === "object") {
      const reasonObj = reason as {
        name?: unknown;
        message?: unknown;
        stack?: unknown;
      };
      if (typeof reasonObj.name === "string" && reasonObj.name) {
        errorType = reasonObj.name;
      }
      if (typeof reasonObj.message === "string" && reasonObj.message) {
        message = reasonObj.message;
      } else {
        message = `Unhandled Promise rejection (${errorType || "object"})`;
      }
      if (typeof reasonObj.stack === "string" && reasonObj.stack) {
        stack = reasonObj.stack;
      }
    } else if (typeof reason === "string") {
      message = reason || "Unhandled Promise rejection";
    } else if (typeof reason === "number" || typeof reason === "boolean") {
      message = String(reason);
    } else if (reason === null || reason === undefined) {
      message = `Unhandled Promise rejection (${String(reason)})`;
    } else {
      message = `Unhandled Promise rejection (${typeof reason})`;
    }

    const frame = parseTopFrame(stack);
    pushEntry(
      buildEntry({
        source: "unhandled-rejection",
        message,
        errorType,
        filename: frame.filename,
        lineNumber: frame.lineNumber,
        columnNumber: frame.columnNumber,
        stack,
      })
    );
  }

  targetWindow.addEventListener("error", onError);
  targetWindow.addEventListener("unhandledrejection", onUnhandledRejection);

  const collectorApi: PageCollectorApi = Object.freeze({
    installed: true,
    version: hookVersion,
    drain() {
      return buffer.splice(0, buffer.length);
    },
    teardown() {
      isTornDown = true;
      targetWindow.removeEventListener("error", onError);
      targetWindow.removeEventListener(
        "unhandledrejection",
        onUnhandledRejection
      );
      buffer.length = 0;
      try {
        delete targetWindow[hookKey];
      } catch {
        targetWindow[hookKey] = undefined;
      }
      return true;
    },
  });

  try {
    Object.defineProperty(targetWindow, hookKey, {
      value: collectorApi,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch {
    targetWindow[hookKey] = collectorApi;
  }

  return {
    installed: true,
    alreadyInstalled: false,
    replacedStaleHook,
    version: hookVersion,
  };
}

export function createInstallListenerScript(): string {
  return `(${installPageErrorHook.toString()})(window, ${JSON.stringify(PAGE_HOOK_KEY)}, ${JSON.stringify(PAGE_HOOK_VERSION)}, ${JSON.stringify(MAX_PAGE_ERROR_BUFFER)})`;
}

export function createDrainBufferScript(): string {
  return `(() => {
  const collector = window[${JSON.stringify(PAGE_HOOK_KEY)}];
  if (!collector || typeof collector.drain !== "function") {
    return null;
  }
  return collector.drain();
})()`;
}

export function createTeardownListenerScript(): string {
  return `(() => {
  const collector = window[${JSON.stringify(PAGE_HOOK_KEY)}];
  if (collector && typeof collector.teardown === "function") {
    return collector.teardown();
  }
  return false;
})()`;
}

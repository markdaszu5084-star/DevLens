import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJavaScriptErrorCollector } from "../src/collectors/console-collector.ts";
import { parseCapturedErrors } from "../src/shared/messaging.ts";
import {
  MAX_PAGE_ERROR_BUFFER,
  PAGE_HOOK_KEY,
  PAGE_HOOK_VERSION,
  createDrainBufferScript,
  createInstallListenerScript,
  createTeardownListenerScript,
  type PageErrorHookInstallResult,
} from "../src/shared/page-error-hook.ts";

interface CollectorHook {
  installed: boolean;
  version?: number;
  drain: () => unknown[];
  teardown: () => boolean;
}

describe("error listener synchronisation (content script & inspectedWindow script)", () => {
  afterEach(() => {
    const win = (globalThis as unknown as { window?: Record<string, unknown> })
      .window;
    const hook = win?.[PAGE_HOOK_KEY] as CollectorHook | undefined;
    if (hook && typeof hook.teardown === "function") {
      hook.teardown();
    }
    vi.restoreAllMocks();
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { chrome?: unknown }).chrome;
    delete (globalThis as { ErrorEvent?: unknown }).ErrorEvent;
  });

  function setupMockWindow() {
    const listeners = new Map<string, Set<(event: unknown) => void>>();

    class MockErrorEvent {
      message: string;
      filename?: string;
      lineno?: number;
      colno?: number;
      error?: unknown;

      constructor(init: {
        message: string;
        filename?: string;
        lineno?: number;
        colno?: number;
        error?: unknown;
      }) {
        this.message = init.message;
        this.filename = init.filename;
        this.lineno = init.lineno;
        this.colno = init.colno;
        this.error = init.error;
      }
    }

    const mockWindow: Record<string, unknown> & {
      addEventListener: (type: string, handler: (event: unknown) => void) => void;
      removeEventListener: (
        type: string,
        handler: (event: unknown) => void
      ) => void;
      setInterval: typeof globalThis.setInterval;
      clearInterval: typeof globalThis.clearInterval;
    } = {
      addEventListener: vi.fn(
        (type: string, handler: (event: unknown) => void) => {
          const set = listeners.get(type) ?? new Set();
          set.add(handler);
          listeners.set(type, set);
        }
      ),
      removeEventListener: vi.fn(
        (type: string, handler: (event: unknown) => void) => {
          listeners.get(type)?.delete(handler);
        }
      ),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    (globalThis as { ErrorEvent?: unknown }).ErrorEvent = MockErrorEvent;
    (globalThis as { window?: unknown }).window = mockWindow;

    return {
      mockWindow,
      MockErrorEvent,
      dispatch(type: string, event: unknown) {
        for (const handler of [...(listeners.get(type) ?? [])]) {
          handler(event);
        }
      },
      listenerCount(type: string) {
        return listeners.get(type)?.size ?? 0;
      },
      evalInPage<T = unknown>(script: string): T {
        const context = vm.createContext({
          window: mockWindow,
          ErrorEvent: MockErrorEvent,
          Object,
          Array,
          Number,
          String,
          Date,
        });
        return vm.runInContext(script, context) as T;
      },
    };
  }

  it("buffers early page-load errors and unhandled rejections without duplicating listeners", async () => {
    const env = setupMockWindow();

    await import("../src/content/error-listener.ts");

    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    const hook = env.mockWindow[PAGE_HOOK_KEY] as CollectorHook | undefined;
    expect(hook?.installed).toBe(true);
    expect(hook?.version).toBe(PAGE_HOOK_VERSION);

    // Non-ErrorEvent resource error events must be ignored
    env.dispatch("error", { message: "resource load failed" });

    // Synchronous page-load uncaught error + unhandled rejection before DevTools attaches
    env.dispatch(
      "error",
      new env.MockErrorEvent({
        message: "Uncaught ReferenceError: pageLoadMissing is not defined",
        filename: "https://example.com/app.js",
        lineno: 10,
        colno: 5,
        error: Object.assign(
          new ReferenceError("pageLoadMissing is not defined"),
          {
            stack:
              "ReferenceError: pageLoadMissing is not defined\n    at https://example.com/app.js:10:5",
          }
        ),
      })
    );
    env.dispatch("unhandledrejection", {
      reason: new Error("Initial fetch bootstrap failed"),
    });

    // Re-evaluating the module must not register duplicate listeners or clear the buffer
    vi.resetModules();
    await import("../src/content/error-listener.ts");
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    const navListeners = new Set<() => void>();

    // Wire a mock inspectedWindow.eval executing actual generated scripts inside vm
    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        inspectedWindow: {
          eval: (
            script: string,
            callback: (result: unknown) => void
          ) => {
            callback(env.evalInPage(script));
          },
        },
        network: {
          onNavigated: {
            addListener: vi.fn((cb: () => void) => {
              navListeners.add(cb);
            }),
            removeListener: vi.fn((cb: () => void) => {
              navListeners.delete(cb);
            }),
          },
        },
      },
    };

    const collector = createJavaScriptErrorCollector({ pollIntervalMs: 60000 });
    await collector.start();
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    await collector.drain();

    const errors = collector.getSnapshot().errors;
    expect(errors).toHaveLength(2);
    expect(errors[0]?.errorType).toBe("ReferenceError");
    expect(errors[0]?.message).toContain("pageLoadMissing is not defined");
    expect(errors[1]?.source).toBe("unhandled-rejection");
    expect(errors[1]?.message).toBe("Initial fetch bootstrap failed");

    // Simulate page navigation wiping window[PAGE_HOOK_KEY]
    hook?.teardown();
    expect(env.listenerCount("error")).toBe(0);

    for (const cb of navListeners) {
      cb();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    await collector.stop();
    expect(env.listenerCount("error")).toBe(0);
    expect(env.listenerCount("unhandledrejection")).toBe(0);
  });

  it("keeps createInstallListenerScript synchronised with error-listener.ts behavior", () => {
    const env = setupMockWindow();

    const firstInstall = env.evalInPage<PageErrorHookInstallResult>(
      createInstallListenerScript()
    );
    expect(firstInstall).toEqual({
      installed: true,
      alreadyInstalled: false,
      replacedStaleHook: false,
      version: PAGE_HOOK_VERSION,
    });
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    // Duplicate eval installation must not double-bind listeners
    const duplicateInstall = env.evalInPage<PageErrorHookInstallResult>(
      createInstallListenerScript()
    );
    expect(duplicateInstall).toEqual({
      installed: true,
      alreadyInstalled: true,
      replacedStaleHook: false,
      version: PAGE_HOOK_VERSION,
    });
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    env.dispatch(
      "error",
      new env.MockErrorEvent({
        message: "Script failure",
        filename: "https://app.test/main.js",
        lineno: 42,
        colno: 9,
        error: new TypeError("Cannot read properties of undefined"),
      })
    );
    env.dispatch("unhandledrejection", { reason: "string rejection" });
    env.dispatch("unhandledrejection", { reason: 404 });
    env.dispatch("unhandledrejection", { reason: null });
    env.dispatch("unhandledrejection", { reason: { custom: true } });

    const drained = env.evalInPage<Array<Record<string, unknown>>>(
      createDrainBufferScript()
    );
    expect(drained).toHaveLength(5);
    expect(drained[0]).toMatchObject({
      source: "uncaught-error",
      errorType: "TypeError",
      message: "Cannot read properties of undefined",
      filename: "https://app.test/main.js",
      lineNumber: 42,
      columnNumber: 9,
    });
    expect(drained[1]).toMatchObject({
      source: "unhandled-rejection",
      message: "string rejection",
    });
    expect(drained[2]).toMatchObject({
      source: "unhandled-rejection",
      message: "404",
    });
    expect(drained[3]).toMatchObject({
      source: "unhandled-rejection",
      message: "Unhandled Promise rejection (null)",
    });
    expect(drained[4]).toMatchObject({
      source: "unhandled-rejection",
      message: "Unhandled Promise rejection (object)",
    });

    // Respect MAX_PAGE_ERROR_BUFFER cap
    for (let i = 0; i < MAX_PAGE_ERROR_BUFFER + 15; i += 1) {
      env.dispatch("unhandledrejection", { reason: `err-${i}` });
    }
    const capped = env.evalInPage<Array<{ message: string }>>(
      createDrainBufferScript()
    );
    expect(capped).toHaveLength(MAX_PAGE_ERROR_BUFFER);
    expect(capped[0]?.message).toBe("err-15");

    expect(env.evalInPage<boolean>(createTeardownListenerScript())).toBe(true);
    expect(env.listenerCount("error")).toBe(0);
    expect(env.listenerCount("unhandledrejection")).toBe(0);
    expect(env.evalInPage(createDrainBufferScript())).toBeNull();
  });

  it("replaces stale or incompatible hooks on extension reload while preserving buffered errors", () => {
    const env = setupMockWindow();
    const staleErrorHandler = vi.fn();
    env.mockWindow.addEventListener("error", staleErrorHandler);

    const staleTeardown = vi.fn(() => {
      env.mockWindow.removeEventListener("error", staleErrorHandler);
      return true;
    });

    // Simulate an older-version hook without version (or outdated version) left on page
    env.mockWindow[PAGE_HOOK_KEY] = {
      installed: true,
      version: PAGE_HOOK_VERSION - 1,
      drain: () => [
        {
          source: "uncaught-error",
          message: "Buffered before extension reload",
          errorType: "Error",
          timestamp: 123456,
        },
      ],
      teardown: staleTeardown,
    };

    const reinstallResult = env.evalInPage<PageErrorHookInstallResult>(
      createInstallListenerScript()
    );
    expect(reinstallResult).toEqual({
      installed: true,
      alreadyInstalled: false,
      replacedStaleHook: true,
      version: PAGE_HOOK_VERSION,
    });
    expect(staleTeardown).toHaveBeenCalledTimes(1);
    expect(env.listenerCount("error")).toBe(1);
    expect(env.listenerCount("unhandledrejection")).toBe(1);

    const drained = env.evalInPage<Array<{ message: string }>>(
      createDrainBufferScript()
    );
    expect(drained).toHaveLength(1);
    expect(drained[0]?.message).toBe("Buffered before extension reload");
  });

  it("freezes collector API against page tampering and rejects oversized/malformed error payloads", () => {
    const env = setupMockWindow();
    env.evalInPage(createInstallListenerScript());

    const hook = env.mockWindow[PAGE_HOOK_KEY] as CollectorHook;
    expect(Object.isFrozen(hook)).toBe(true);

    const parsed = parseCapturedErrors([
      {
        message: "Valid error",
        source: "uncaught-error",
        timestamp: 1700000001000,
      },
      {
        message: "x".repeat(20_000),
        source: "uncaught-error",
        timestamp: 1700000001000,
      },
      {
        message: "Negative timestamp spoof",
        source: "uncaught-error",
        timestamp: -5,
      },
      {
        message: "Unexpected source spoof",
        source: "arbitrary-page-event",
        timestamp: 1700000001000,
      },
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.message).toBe("Valid error");
  });
});

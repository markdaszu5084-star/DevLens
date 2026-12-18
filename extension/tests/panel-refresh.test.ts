import { afterEach, describe, expect, it, vi } from "vitest";
import { createJavaScriptErrorCollector } from "../src/collectors/console-collector.ts";
import { createNetworkCollector } from "../src/collectors/network-collector.ts";
import {
  isDevToolsPanelMessage,
  isTrustedExtensionMessageOrigin,
  notifyDevToolsPanelShown,
} from "../src/shared/messaging.ts";

describe("DevLens automatic panel refresh", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    delete (globalThis as { chrome?: unknown }).chrome;
    delete (globalThis as { window?: unknown }).window;
  });

  it("validates DevToolsPanelMessage payloads safely", () => {
    expect(
      isDevToolsPanelMessage({
        type: "DEVLENS_PANEL_SHOWN",
        timestamp: 1700000000000,
      })
    ).toBe(true);

    expect(isDevToolsPanelMessage(null)).toBe(false);
    expect(isDevToolsPanelMessage(undefined)).toBe(false);
    expect(isDevToolsPanelMessage([])).toBe(false);
    expect(
      isDevToolsPanelMessage({
        type: "OTHER_EVENT",
        timestamp: 1700000000000,
      })
    ).toBe(false);
    expect(
      isDevToolsPanelMessage({
        type: "DEVLENS_PANEL_SHOWN",
        timestamp: Number.NaN,
      })
    ).toBe(false);
    expect(
      isDevToolsPanelMessage({
        type: "DEVLENS_PANEL_SHOWN",
        timestamp: 1700000000000,
        spoofedExtra: true,
      })
    ).toBe(false);
    expect(
      isDevToolsPanelMessage({
        type: "DEVLENS_PANEL_SHOWN",
        timestamp: 0,
      })
    ).toBe(false);
    expect(isTrustedExtensionMessageOrigin("https://evil.example.com")).toBe(
      false
    );
    expect(isTrustedExtensionMessageOrigin("null")).toBe(false);
    expect(
      isTrustedExtensionMessageOrigin(
        "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp"
      )
    ).toBe(true);
  });

  it("notifies the panel window strictly using chrome-extension origin and never falls back to '*'", () => {
    const postMessage = vi.fn();
    const fakePanelWindow = { postMessage } as unknown as Window;

    // Without a chrome-extension:// window origin, posting must be aborted (never "*").
    notifyDevToolsPanelShown(fakePanelWindow);
    expect(postMessage).not.toHaveBeenCalled();

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp",
      },
    };
    notifyDevToolsPanelShown(fakePanelWindow);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const [payload, targetOrigin] = postMessage.mock.calls[0] as [
      unknown,
      string,
    ];
    expect(isDevToolsPanelMessage(payload)).toBe(true);
    expect(targetOrigin).toBe(
      "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp"
    );

    expect(() =>
      notifyDevToolsPanelShown(null as unknown as Window)
    ).not.toThrow();
  });

  it("registers a single onShown listener in devtools.ts and fires on reopen without adding panelWindow listeners", async () => {
    const onShownListeners: Array<(panelWindow: Window) => void> = [];
    const mockPanel = {
      onShown: {
        addListener: vi.fn((listener: (panelWindow: Window) => void) => {
          onShownListeners.push(listener);
        }),
      },
    };
    const createMock = vi.fn(
      (
        _title: string,
        _iconPath: string,
        _pagePath: string,
        callback?: (panel: chrome.devtools.panels.ExtensionPanel) => void
      ) => {
        callback?.(
          mockPanel as unknown as chrome.devtools.panels.ExtensionPanel
        );
      }
    );

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp",
      },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        panels: {
          create: createMock,
        },
      },
    };

    await import("../src/devtools/devtools.ts");

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]?.[0]).toBe("DevLens");
    expect(createMock.mock.calls[0]?.[2]).toBe("index.html");
    expect(mockPanel.onShown.addListener).toHaveBeenCalledTimes(1);

    const panelPostMessage = vi.fn();
    const panelAddEventListener = vi.fn();
    const fakePanelWindow = {
      postMessage: panelPostMessage,
      addEventListener: panelAddEventListener,
    } as unknown as Window;

    onShownListeners[0]?.(fakePanelWindow);
    onShownListeners[0]?.(fakePanelWindow);

    expect(mockPanel.onShown.addListener).toHaveBeenCalledTimes(1);
    expect(panelAddEventListener).not.toHaveBeenCalled();
    expect(panelPostMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps network monitoring active without duplicating listeners or clearing captured requests", () => {
    const requestListeners: Array<
      (entry: chrome.devtools.network.Request) => void
    > = [];
    const reloadMock = vi.fn();

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp",
      },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        inspectedWindow: {
          reload: reloadMock,
        },
        network: {
          onRequestFinished: {
            addListener: vi.fn((listener) => {
              requestListeners.push(listener);
            }),
            removeListener: vi.fn(),
          },
        },
      },
    };

    const collector = createNetworkCollector();
    collector.start();

    requestListeners[0]?.({
      request: { url: "https://api.example.com/items", method: "GET" },
      response: { status: 500, statusText: "Internal Server Error" },
      time: 30,
      startedDateTime: "2026-12-08T00:00:00.000Z",
      _resourceType: "fetch",
    } as unknown as chrome.devtools.network.Request);

    // Simulates repeated dashboard refresh checks when the panel is reopened
    collector.start();
    collector.start();

    expect(requestListeners).toHaveLength(1);
    expect(collector.getSnapshot().state).toBe("active");
    expect(collector.getSnapshot().requests).toHaveLength(1);
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("drains buffered JS errors without reloading the page, duplicating listeners, or clearing existing errors", async () => {
    const evalMock = vi.fn(
      (
        script: string,
        callback: (
          result: unknown,
          exceptionInfo?: chrome.devtools.inspectedWindow.EvaluationExceptionInfo
        ) => void
      ) => {
        if (script.includes("alreadyInstalled")) {
          callback({ installed: true, alreadyInstalled: false });
          return;
        }
        callback([
          {
            message: "Uncaught ReferenceError: missingVar is not defined",
            source: "uncaught-error",
            errorType: "ReferenceError",
            timestamp: 1700000001000,
          },
        ]);
      }
    );
    const navAddListener = vi.fn();
    const reloadMock = vi.fn();

    (globalThis as { window?: unknown }).window = {
      location: {
        origin: "chrome-extension://mlcfgmkbppeadpelkeagiikgblljbgcp",
      },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    (globalThis as { chrome?: unknown }).chrome = {
      devtools: {
        inspectedWindow: {
          eval: evalMock,
          reload: reloadMock,
        },
        network: {
          onNavigated: {
            addListener: navAddListener,
            removeListener: vi.fn(),
          },
        },
      },
    };

    const collector = createJavaScriptErrorCollector({ pollIntervalMs: 60000 });
    await collector.start();
    await collector.drain();
    await collector.start();

    expect(navAddListener).toHaveBeenCalledTimes(1);
    expect(collector.getSnapshot().state).toBe("active");
    expect(collector.getSnapshot().errors).toHaveLength(1);
    expect(reloadMock).not.toHaveBeenCalled();

    await collector.stop();
  });
});

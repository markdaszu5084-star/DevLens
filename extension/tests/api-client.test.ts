import { describe, expect, it, vi } from "vitest";
import {
  API_ENDPOINTS,
  ApiClientError,
  DEFAULT_API_BASE_URL,
  checkBackendHealth,
  createApiClient,
  resolveApiBaseUrl,
  type FetchLike,
} from "../src/services/api-client.ts";

function makeJsonResponse(
  body: unknown,
  init: { status?: number; statusText?: string } = {}
): Response {
  const status = init.status ?? 200;
  return new Response(JSON.stringify(body), {
    status,
    statusText: init.statusText ?? (status === 200 ? "OK" : "Error"),
    headers: { "Content-Type": "application/json" },
  });
}

describe("Stage 7.4.1: Central DevLens API client", () => {
  it("resolves default localhost base URL, strips trailing slashes, and rejects invalid protocols", () => {
    expect(resolveApiBaseUrl()).toBe(DEFAULT_API_BASE_URL);
    expect(resolveApiBaseUrl("http://127.0.0.1:8000///")).toBe(
      "http://127.0.0.1:8000"
    );
    expect(
      resolveApiBaseUrl("https://user:pass@localhost:9000/api/?x=1#hash")
    ).toBe("https://localhost:9000/api");

    expect(() => resolveApiBaseUrl("ftp://127.0.0.1:8000")).toThrow(
      ApiClientError
    );
    expect(() => resolveApiBaseUrl("not-a-valid-url")).toThrow(ApiClientError);
  });

  it("checkBackendHealth calls GET /health once without retries and validates FastAPI HealthResponse", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      makeJsonResponse({
        status: "ok",
        application: "DevLens Backend API",
        version: "0.1.0",
        environment: "development",
      })
    );

    const client = createApiClient({
      baseUrl: "http://127.0.0.1:8000/",
      fetchFn: fetchMock,
    });

    const health = await checkBackendHealth(client);
    expect(health).toEqual({
      status: "ok",
      application: "DevLens Backend API",
      version: "0.1.0",
      environment: "development",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe(`http://127.0.0.1:8000${API_ENDPOINTS.HEALTH}`);
    expect(calledInit?.method).toBe("GET");
    expect(calledInit?.credentials).toBe("omit");
    expect(calledInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("supports extensible JSON POST requests via client.request()", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      makeJsonResponse({ accepted: true })
    );
    const client = createApiClient({ fetchFn: fetchMock });

    const res = await client.request<{ accepted: boolean }>(
      API_ENDPOINTS.EVENTS_JAVASCRIPT,
      {
        method: "POST",
        body: { events: [] },
      }
    );

    expect(res).toEqual({ accepted: true });
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe(
      `http://127.0.0.1:8000${API_ENDPOINTS.EVENTS_JAVASCRIPT}`
    );
    expect(calledInit?.method).toBe("POST");
    expect(calledInit?.body).toBe('{"events":[]}');
    expect((calledInit?.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json"
    );
  });

  it("classifies backend-unavailable failures as 'network' errors without retrying", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new TypeError("fetch failed");
    });

    const client = createApiClient({ fetchFn: fetchMock });

    let captured: unknown;
    try {
      await client.checkHealth();
    } catch (error) {
      captured = error;
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(captured).toBeInstanceOf(ApiClientError);
    const apiError = captured as ApiClientError;
    expect(apiError.kind).toBe("network");
    expect(apiError.isBackendUnavailable).toBe(true);
    expect(apiError.isTimeout).toBe(false);
    expect(apiError.message).toContain("Unable to reach DevLens backend");
  });

  it("distinguishes timeout errors from HTTP and network errors via AbortController", async () => {
    const fetchMock = vi.fn<FetchLike>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("The operation was aborted.", "AbortError"));
            },
            { once: true }
          );
        })
    );

    const client = createApiClient({
      timeoutMs: 25,
      fetchFn: fetchMock,
    });

    let captured: unknown;
    try {
      await client.checkHealth();
    } catch (error) {
      captured = error;
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(captured).toBeInstanceOf(ApiClientError);
    const apiError = captured as ApiClientError;
    expect(apiError.kind).toBe("timeout");
    expect(apiError.isTimeout).toBe(true);
    expect(apiError.isBackendUnavailable).toBe(false);
    expect(apiError.message).toContain("timed out after 25 ms");
  });

  it("extracts FastAPI HTTP error details (422 and 500) cleanly", async () => {
    const fetch422 = vi.fn<FetchLike>(async () =>
      makeJsonResponse(
        { detail: [{ msg: "Unable to extract tag using discriminator 'kind'" }] },
        { status: 422, statusText: "Unprocessable Content" }
      )
    );
    const fetch500 = vi.fn<FetchLike>(async () =>
      makeJsonResponse(
        { detail: "Internal server error" },
        { status: 500, statusText: "Internal Server Error" }
      )
    );

    const client422 = createApiClient({ fetchFn: fetch422 });
    const client500 = createApiClient({ fetchFn: fetch500 });

    await expect(client422.checkHealth()).rejects.toMatchObject({
      name: "ApiClientError",
      kind: "http",
      status: 422,
      detail: "Unable to extract tag using discriminator 'kind'",
    });

    await expect(client500.checkHealth()).rejects.toMatchObject({
      name: "ApiClientError",
      kind: "http",
      status: 500,
      detail: "Internal server error",
    });
  });

  it("rejects empty bodies, malformed JSON, and invalid /health response shapes", async () => {
    const emptyRespClient = createApiClient({
      fetchFn: async () => new Response("", { status: 200 }),
    });
    const malformedJsonClient = createApiClient({
      fetchFn: async () => new Response("<html>bad gateway</html>", { status: 200 }),
    });
    const wrongShapeClient = createApiClient({
      fetchFn: async () => makeJsonResponse({ status: "degraded", service: "other" }),
    });

    await expect(emptyRespClient.checkHealth()).rejects.toMatchObject({
      kind: "invalid-response",
    });
    await expect(malformedJsonClient.checkHealth()).rejects.toMatchObject({
      kind: "invalid-response",
    });
    await expect(wrongShapeClient.checkHealth()).rejects.toMatchObject({
      kind: "invalid-response",
    });
  });
});

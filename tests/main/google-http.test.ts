import { net } from "electron";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  GOOGLE_HTTP_BODY_LIMIT_BYTES,
  GOOGLE_HTTP_REQUEST_TIMEOUT_MS,
  GOOGLE_MAX_BACKOFF_MS,
  GOOGLE_POLL_BUDGET_MS,
  GoogleHttpError,
  googleHttpRequest,
  googleHttpJson,
  parseGoogleApiErrorCode,
  createPollBudgetSignal,
} from "../../src/main/calendar/google-http.js";

describe("google-http constants", () => {
  it("exports initial safety ceilings", () => {
    expect(GOOGLE_HTTP_REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(GOOGLE_HTTP_BODY_LIMIT_BYTES).toBe(8 * 1024 * 1024);
    expect(GOOGLE_POLL_BUDGET_MS).toBe(60_000);
  });
});

describe("parseGoogleApiErrorCode", () => {
  it("extracts OAuth error code without retaining body", () => {
    expect(parseGoogleApiErrorCode(JSON.stringify({ error: "invalid_grant" }))).toBe(
      "invalid_grant",
    );
  });

  it("extracts nested error.status / short message", () => {
    expect(
      parseGoogleApiErrorCode(JSON.stringify({ error: { status: "PERMISSION_DENIED" } })),
    ).toBe("PERMISSION_DENIED");
    expect(
      parseGoogleApiErrorCode(JSON.stringify({ error: { message: "short reason" } })),
    ).toBe("short reason");
  });

  it("prefers the reason that Calendar API errors carry", () => {
    const quota = {
      error: {
        errors: [
          { domain: "usageLimits", reason: "userRateLimitExceeded", message: "User Rate Limit Exceeded" },
        ],
        code: 403,
        message: "User Rate Limit Exceeded",
        status: "PERMISSION_DENIED",
      },
    };
    expect(parseGoogleApiErrorCode(JSON.stringify(quota))).toBe("userRateLimitExceeded");
  });

  it.each([
    { name: "a truncated body", body: '{"error":{"errors":[{"reason":"rateLimitExceeded"' },
    { name: "errors that are not a list", body: JSON.stringify({ error: { errors: "quotaExceeded" } }) },
    { name: "a reason that is free text", body: JSON.stringify({ error: { errors: [{ reason: "Team calendar <b>is</b> private" }] } }) },
    {
      name: "a body over the parse limit",
      body: JSON.stringify({ error: { errors: [{ reason: "quotaExceeded", message: "x".repeat(4096) }] } }),
    },
  ])("returns no code for $name", ({ body }) => {
    expect(parseGoogleApiErrorCode(body)).toBeUndefined();
  });
  it("returns undefined for oversized or invalid bodies", () => {
    expect(parseGoogleApiErrorCode("not-json")).toBeUndefined();
    expect(parseGoogleApiErrorCode("x".repeat(5000))).toBeUndefined();
    expect(parseGoogleApiErrorCode("")).toBeUndefined();
    expect(parseGoogleApiErrorCode("null")).toBeUndefined();
    expect(parseGoogleApiErrorCode(JSON.stringify({ error: { message: "x".repeat(200) } }))).toBeUndefined();
  });
});

describe("googleHttpRequest", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Replace the module's only transport, Electron's net.fetch. */
  function mockFetch(
    impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  ): ReturnType<typeof vi.fn> {
    return vi.spyOn(net, "fetch").mockImplementation(impl.As<typeof net.fetch>());
  }
  /** Hang until AbortSignal fires (mirrors real fetch abort behavior). */
  function hangUntilAbort(init?: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("Aborted", "AbortError"),
          );
        },
        { once: true },
      );
    });
  }

  it("sends requests through net.fetch only, uncached, without credentials and gzip-capable", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const transport = mockFetch(async () => new Response("{}", { status: 200 }));

    await googleHttpRequest({
      url: "https://example.test/ok",
      headers: { Authorization: "Bearer secret" },
    });

    expect(globalFetch).not.toHaveBeenCalled();
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe("https://example.test/ok");
    expect(init).toMatchObject({ method: "GET", cache: "no-store", credentials: "omit" });
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer secret");
    expect(headers.get("User-Agent")).toBe("GogMeet (gzip)");
  });

  it("turns a call before Electron is ready into a typed error", async () => {
    vi.spyOn(net, "fetch").mockImplementation(() => {
      throw new Error("Session can only be received when app is ready");
    });
    await expect(googleHttpRequest({ url: "https://example.test/early" })).rejects.toMatchObject({
      name: "GoogleHttpError",
      errorClass: "network",
    });
  });

  it("sends nothing once the caller's budget has run out", async () => {
    const transport = mockFetch(async () => new Response("{}", { status: 200 }));
    const budget = createPollBudgetSignal(100);
    vi.advanceTimersByTime(100);
    await expect(
      googleHttpRequest({ url: "https://example.test/late", signal: budget.signal }),
    ).rejects.toMatchObject({ errorClass: "timeout" });
    expect(transport).not.toHaveBeenCalled();
    budget.cleanup();
  });

  it.each([
    { name: "the request limit", abort: false, errorClass: "timeout" },
    { name: "a caller abort", abort: true, errorClass: "abort" },
  ])("covers a stalled body with $name", async ({ abort, errorClass }) => {
    // net.fetch ends the body with its own stream error, not with the abort reason.
    mockFetch(async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"items":'));
          init?.signal?.addEventListener("abort", () =>
            controller.error(new Error("Premature close")),
          );
        },
      });
      return new Response(stream, { status: 200 });
    });
    const caller = new AbortController();
    const assertion = expect(
      googleHttpRequest({
        url: "https://example.test/stalled",
        signal: caller.signal,
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ name: "GoogleHttpError", errorClass });
    await vi.advanceTimersByTimeAsync(50);
    if (abort) caller.abort();
    else await vi.advanceTimersByTimeAsync(50);
    await assertion;
  });

  it("classifies a connection lost while reading the body as network", async () => {
    mockFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("net::ERR_CONNECTION_RESET"));
        },
      });
      return new Response(stream, { status: 200 });
    });
    await expect(googleHttpRequest({ url: "https://example.test/reset" })).rejects.toMatchObject({
      name: "GoogleHttpError",
      errorClass: "network",
    });
  });

  it.each([
    { header: "120", expected: 120_000 },
    { header: " 7 ", expected: 7_000 },
    { header: "Mon, 27 Jul 2026 12:05:00 GMT", expected: 5 * 60_000 },
    { header: "Mon, 27 Jul 2026 11:00:00 GMT", expected: undefined },
    { header: "0", expected: undefined },
    { header: "-30", expected: undefined },
    { header: "1.5", expected: undefined },
    { header: "soon 2099", expected: undefined },
    { header: "", expected: undefined },
    { header: "9".repeat(400), expected: GOOGLE_MAX_BACKOFF_MS },
    { header: "Mon, 27 Jul 2099 12:00:00 GMT", expected: GOOGLE_MAX_BACKOFF_MS },
  ])("exposes Retry-After $header as $expected ms", async ({ header, expected }) => {
    vi.setSystemTime(new Date("2026-07-27T12:00:00.000Z"));
    mockFetch(async () => new Response("{}", { status: 429, headers: { "Retry-After": header } }));
    const res = await googleHttpRequest({ url: "https://example.test/429" });
    expect(res.retryAfterMs).toBe(expected);
  });

  it("exposes no retry delay when Google sends no header", async () => {
    mockFetch(async () => new Response("{}", { status: 429 }));
    const res = await googleHttpRequest({ url: "https://example.test/429" });
    expect(res.retryAfterMs).toBeUndefined();
  });

  it.each([
    "rateLimitExceeded",
    "userRateLimitExceeded",
    "quotaExceeded",
    "dailyLimitExceeded",
  ])("classifies 403 %s as rate-limit", async (reason) => {
    mockFetch(
      async () =>
        new Response(JSON.stringify({ error: { errors: [{ reason }], code: 403 } }), { status: 403 }),
    );
    await expect(googleHttpJson({ url: "https://example.test/403" })).rejects.toMatchObject({
      errorClass: "rate-limit",
      status: 403,
      apiErrorCode: reason,
    });
  });
  it("returns status and body for successful JSON response", async () => {
    mockFetch(async () =>
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const res = await googleHttpRequest({ url: "https://example.test/ok" });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.bodyText)).toEqual({ items: [] });
  });

  it("succeeds at body limit - 1 and limit", async () => {
    const limit = 1024;
    for (const size of [limit - 1, limit]) {
      mockFetch(async () => new Response("a".repeat(size), { status: 200 }));
      const res = await googleHttpRequest({
        url: "https://example.test/body",
        bodyLimitBytes: limit,
      });
      expect(res.bodyText.length).toBe(size);
    }
  });

  it("throws payload-too-large at body limit + 1", async () => {
    const limit = 512;
    const transport = mockFetch(async () => new Response("b".repeat(limit + 1), { status: 200 }));
    await expect(
      googleHttpRequest({ url: "https://example.test/big", bodyLimitBytes: limit }),
    ).rejects.toMatchObject({
      name: "GoogleHttpError",
      errorClass: "payload-too-large",
    });
    // Electron keeps the connection open when only the body is cancelled.
    expect(transport.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it("times out when fetch never resolves", async () => {
    mockFetch((_input, init) => hangUntilAbort(init));
    const promise = googleHttpRequest({
      url: "https://example.test/hang",
      timeoutMs: 100,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      errorClass: "timeout",
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it("aborts on upstream AbortSignal", async () => {
    mockFetch((_input, init) => hangUntilAbort(init));
    const controller = new AbortController();
    const promise = googleHttpRequest({
      url: "https://example.test/abort",
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    controller.abort();
    await expect(promise).rejects.toMatchObject({
      errorClass: "abort",
    });
  });

  it("classifies 401 as auth via googleHttpJson", async () => {
    mockFetch(async () =>
      new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 }),
    );
    await expect(googleHttpJson({ url: "https://example.test/401" })).rejects.toMatchObject({
      errorClass: "auth",
      status: 401,
      apiErrorCode: "invalid_token",
    });
  });

  it("classifies 429 and 5xx", async () => {
    mockFetch(async () => new Response("{}", { status: 429 }));
    await expect(googleHttpJson({ url: "https://example.test/429" })).rejects.toMatchObject({
      errorClass: "rate-limit",
    });

    mockFetch(async () => new Response("{}", { status: 503 }));
    await expect(googleHttpJson({ url: "https://example.test/503" })).rejects.toMatchObject({
      errorClass: "server",
    });
  });

  it("rejects malformed JSON on success status", async () => {
    mockFetch(async () => new Response("not-json", { status: 200 }));
    await expect(googleHttpJson({ url: "https://example.test/badjson" })).rejects.toMatchObject({
      errorClass: "protocol",
    });
  });

  it("allows a successful request immediately after a timeout", async () => {
    let calls = 0;
    mockFetch((_input, init) => {
      calls++;
      if (calls === 1) return hangUntilAbort(init);
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    });

    const first = googleHttpRequest({ url: "https://example.test/t1", timeoutMs: 50 });
    const firstAssert = expect(first).rejects.toMatchObject({ errorClass: "timeout" });
    await vi.advanceTimersByTimeAsync(50);
    await firstAssert;

    const second = await googleHttpRequest({ url: "https://example.test/t2", timeoutMs: 50 });
    expect(second.ok).toBe(true);
  });

  it("aborts immediately when the upstream signal is already aborted", async () => {
    mockFetch((_input, init) => hangUntilAbort(init));
    const controller = new AbortController();
    controller.abort();
    await expect(
      googleHttpRequest({
        url: "https://example.test/pre-aborted",
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ errorClass: "abort" });
  });

  it("classifies fetch TypeError as network", async () => {
    mockFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(googleHttpRequest({ url: "https://example.test/net" })).rejects.toMatchObject({
      errorClass: "network",
    });
  });

  it("classifies 403 as auth and other 4xx as protocol", async () => {
    mockFetch(async () => new Response("{}", { status: 403 }));
    await expect(googleHttpJson({ url: "https://example.test/403" })).rejects.toMatchObject({
      errorClass: "auth",
      status: 403,
    });

    mockFetch(async () => new Response(JSON.stringify({ error: "badRequest" }), { status: 400 }));
    await expect(googleHttpJson({ url: "https://example.test/400" })).rejects.toMatchObject({
      errorClass: "protocol",
      status: 400,
      apiErrorCode: "badRequest",
    });
  });

  it("posts URLSearchParams and reads streamed bodies with empty chunks", async () => {
    mockFetch(async (_url, init) => {
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array());
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    const res = await googleHttpRequest({
      url: "https://example.test/post",
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(res.ok).toBe(true);
    expect(res.bodyText).toContain("ok");
  });

  it("maps AbortError and TimeoutError from fetch", async () => {
    mockFetch(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    await expect(googleHttpRequest({ url: "https://example.test/ae" })).rejects.toMatchObject({
      errorClass: "abort",
    });

    mockFetch(async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    // When signal is not aborted, TimeoutError from fetch becomes network unless mapped via abort reason.
    // Force via aborted signal reason:
    const controller = new AbortController();
    controller.abort(
      Object.assign(new Error("deadline"), { name: "TimeoutError" }),
    );
    mockFetch((_input, init) => hangUntilAbort(init));
    await expect(
      googleHttpRequest({
        url: "https://example.test/to",
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ errorClass: "timeout" });
  });
});

describe("createPollBudgetSignal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts after budget ms", () => {
    const { signal, cleanup } = createPollBudgetSignal(100);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(100);
    expect(signal.aborted).toBe(true);
    cleanup();
  });
});

describe("GoogleHttpError redaction", () => {
  it("never stores arbitrary body text on the error instance", () => {
    const err = new GoogleHttpError("auth", "Google HTTP auth failure (401)", {
      status: 401,
      apiErrorCode: "invalid_token",
    });
    expect(JSON.stringify(err)).not.toMatch(/Bearer|refresh_token|access_token/i);
    expect(err.message).not.toContain("secret");
  });

  it("preserves cause when provided", () => {
    const cause = new Error("upstream");
    const err = new GoogleHttpError("network", "Google HTTP network failure", { cause });
    expect(err.cause).toBe(cause);
    expect(err.status).toBeUndefined();
  });
});

describe("createPollBudgetSignal defaults", () => {
  it("uses default budget and cleanup is idempotent", () => {
    vi.useFakeTimers();
    const { signal, cleanup } = createPollBudgetSignal();
    expect(signal.aborted).toBe(false);
    cleanup();
    cleanup();
    vi.useRealTimers();
  });
});

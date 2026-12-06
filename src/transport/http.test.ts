import assert from "node:assert/strict";
import { test } from "node:test";
import { FetchTransport } from "./http.js";
import { CliError } from "../problems.js";
import { withLeakReporter, type LeakDetectedEvent } from "../redact.js";

function spyResponse(body: Uint8Array | string, init: ResponseInit): {
  response: Response;
  textCalls: () => number;
  arrayBufferCalls: () => number;
} {
  const inner = new Response(body, init);
  let textCalls = 0;
  let arrayBufferCalls = 0;
  const response = {
    get status() {
      return inner.status;
    },
    get headers() {
      return inner.headers;
    },
    text: async () => {
      textCalls += 1;
      return inner.text();
    },
    arrayBuffer: async () => {
      arrayBufferCalls += 1;
      return inner.arrayBuffer();
    },
  } as Response;
  return {
    response,
    textCalls: () => textCalls,
    arrayBufferCalls: () => arrayBufferCalls,
  };
}

test("binary GET uses arrayBuffer and never calls text()", async () => {
  const payload = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50]);
  const spy = spyResponse(payload, {
    status: 200,
    headers: { "content-type": "image/webp", "content-length": String(payload.byteLength) },
  });
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async () => spy.response);
  const result = await transport.request({
    method: "GET",
    path: "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/screenshot",
    query: { capture_id: "shot_AAAAAAAAAAAAAAAA" },
    binary: true,
  });
  assert.equal(spy.textCalls(), 0);
  assert.equal(spy.arrayBufferCalls(), 1);
  assert.equal(result.status, 200);
  assert.equal(result.rawText, undefined);
  assert.ok(result.body instanceof Uint8Array);
  assert.deepEqual(Array.from(result.body), Array.from(payload));
});

test("binary GET problem response still avoids text() and does not leave bytes in rawText as image data", async () => {
  const problem = {
    type: "https://screenrig.ai/problems/screenshot-unavailable",
    title: "Screenshot is not available",
    status: 409,
    detail: "Screenshot is not available.",
    code: "screenshot_unavailable",
  };
  const spy = spyResponse(JSON.stringify(problem), {
    status: 409,
    headers: { "content-type": "application/problem+json" },
  });
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async () => spy.response);
  const result = await transport.request({
    method: "GET",
    path: "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/screenshot",
    binary: true,
  });
  assert.equal(spy.textCalls(), 0);
  assert.equal(spy.arrayBufferCalls(), 1);
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, problem);
});

test("JSON GET still uses text()", async () => {
  const spy = spyResponse(JSON.stringify({ state: "ready" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async () => spy.response);
  const result = await transport.request({
    method: "GET",
    path: "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/screenshot/status",
  });
  assert.equal(spy.textCalls(), 1);
  assert.equal(spy.arrayBufferCalls(), 0);
  assert.equal(result.rawText, '{"state":"ready"}');
  assert.deepEqual(result.body, { state: "ready" });
});

test("media download exposes response chunks without calling text or arrayBuffer", async () => {
  const chunks = [Uint8Array.from([1, 2]), Uint8Array.from([3, 4, 5])];
  const inner = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), {
    status: 200,
    headers: { "content-type": "image/png", "content-length": "5", etag: '"abc"' },
  });
  let textCalls = 0;
  let arrayBufferCalls = 0;
  const response = {
    get status() { return inner.status; },
    get headers() { return inner.headers; },
    get body() { return inner.body; },
    text: async () => { textCalls += 1; throw new Error("must not buffer as text"); },
    arrayBuffer: async () => { arrayBufferCalls += 1; throw new Error("must not buffer as arrayBuffer"); },
  } as unknown as Response;
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async () => response);
  const result = await transport.download({ method: "GET", path: "/api/media/med_1/content" });
  const received: number[] = [];
  assert.ok(result.body);
  for await (const chunk of result.body) received.push(...chunk);
  assert.deepEqual(received, [1, 2, 3, 4, 5]);
  assert.equal(textCalls, 0);
  assert.equal(arrayBufferCalls, 0);
});

for (const method of ["request", "download"] as const) {
  test(`${method} keeps its deadline when the caller supplies an abort signal`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let fetchSignal: AbortSignal | undefined;
    const transport = new FetchTransport("https://api.screenrig.ai/", undefined, async (_input, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        fetchSignal?.addEventListener("abort", () => reject(fetchSignal?.reason), { once: true });
      });
    });
    const caller = new AbortController();
    const rejected = assert.rejects(transport[method]({ method: "GET", path: "/api/media", timeout_ms: 5, signal: caller.signal }),
      (err: unknown) => err instanceof CliError && err.problem.code === "timeout");
    t.mock.timers.tick(5);
    const timedOut = fetchSignal?.aborted;
    if (!timedOut) caller.abort(); // Settle the request even on a regression.
    await rejected;
    assert.equal(timedOut, true, "the request deadline must abort the fetch");
    assert.equal(caller.signal.aborted, false, "the deadline must leave the caller signal alone");
  });

  test(`${method} also respects caller cancellation with a custom reason`, async () => {
    const caller = new AbortController();
    const transport = new FetchTransport("https://api.screenrig.ai/", undefined, async (_input, init) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const rejected = assert.rejects(transport[method]({ method: "GET", path: "/api/media", timeout_ms: 30_000, signal: caller.signal }),
      (err: unknown) => err instanceof CliError && err.problem.code === "timeout");
    caller.abort(new Error("Cancelled by caller"));
    await rejected;
  });
}

test("media download keeps its deadline while reading an error response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let abortSignal: AbortSignal | undefined;
  let releaseBody: (() => void) | undefined;
  const transport = new FetchTransport("https://api.screenrig.ai/", undefined, async (_input, init) => {
    abortSignal = init?.signal ?? undefined;
    return {
      status: 503,
      headers: new Headers({ "content-type": "application/problem+json" }),
      text: () => new Promise<string>((resolve, reject) => {
        releaseBody = () => resolve('{}');
        abortSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }),
    } as Response;
  });
  const rejected = assert.rejects(transport.download({ method: "GET", path: "/api/media/med_1/content", timeout_ms: 5 }),
    (err: unknown) => err instanceof CliError && err.problem.code === "timeout");
  await Promise.resolve();
  assert.ok(releaseBody, "the response body must be pending before the deadline");
  t.mock.timers.tick(5);
  if (!abortSignal?.aborted) releaseBody();
  await rejected;
  assert.equal(abortSignal?.aborted, true);
});


for (const kind of ["download", "stream"] as const) {
  test(`${kind} cancels an unfinished response when its consumer stops`, async () => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.from([1, 2])); },
      cancel() { cancelled = true; },
    }));
    const transport = new FetchTransport("https://api.screenrig.ai", undefined, async () => response);
    const result = kind === "download"
      ? (await transport.download({ method: "GET", path: "/media" })).body!
      : await transport.stream({ method: "GET", path: "/events" });
    for await (const _chunk of result) break;
    assert.equal(cancelled, true);
    assert.equal(response.body?.locked, false);
  });
}

test("an unused download can be cancelled before iteration and clears its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = 0;
  let signal: AbortSignal | null | undefined;
  const response = new Response(new ReadableStream({ cancel() { cancelled += 1; } }));
  const transport = new FetchTransport("https://api.screenrig.ai", undefined, async (_url, init) => {
    signal = init?.signal;
    return response;
  });
  const result = await transport.download({ method: "GET", path: "/media", timeout_ms: 5 });
  await result.body?.cancel?.();
  await result.body?.cancel?.();
  t.mock.timers.tick(5);
  assert.equal(cancelled, 1);
  assert.equal(response.body?.locked, false);
  assert.equal(signal?.aborted, false, "cancelled response must not leave a request timer behind");
});

test("download cancellation does not replace the consumer's original error", async () => {
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.from([1])); },
    cancel() { throw new Error("cancel failed"); },
  }));
  const transport = new FetchTransport("https://api.screenrig.ai", undefined, async () => response);
  const result = await transport.download({ method: "GET", path: "/media" });
  await assert.rejects(async () => {
    for await (const _chunk of result.body!) throw new Error("consumer failed");
  }, /consumer failed/);
  assert.equal(response.body?.locked, false);
});

test("idle_timeout_ms fails a stalled download but not a slow one that keeps making progress", async () => {
  let push: ((chunk: Uint8Array) => void) | undefined;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { push = (chunk) => controller.enqueue(chunk); } }));
  const transport = new FetchTransport("https://api.screenrig.ai", undefined, async (_url, init) => {
    init?.signal?.addEventListener("abort", () => undefined);
    return response;
  });
  const result = await transport.download({ method: "GET", path: "/plays", timeout_ms: 0, idle_timeout_ms: 40, label: "Playback export" });
  const received: number[] = [];
  const reading = (async () => {
    for await (const chunk of result.body!) received.push(chunk.byteLength);
  })();
  // Three chunks 25 ms apart: 75 ms in total, longer than the idle limit, never idle for 40 ms.
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    push!(Uint8Array.from([index]));
  }
  await assert.rejects(reading, (error: unknown) => error instanceof CliError && /Playback export timed out/.test(error.message));
  assert.deepEqual(received, [1, 1, 1]);
});

test("a connection failure names its cause instead of a bare 'fetch failed'", async () => {
  const failing = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" }) });
  }) as unknown as typeof fetch;
  const transport = new FetchTransport("http://127.0.0.1:8080", undefined, failing);
  await assert.rejects(transport.request({ method: "GET", path: "/api/project" }), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.problem.code, "transport_error");
    assert.match(error.problem.detail, /^fetch failed \(ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:8080\)$/);
    return true;
  });
});

test("every request kind carries the screenrig-cli User-Agent", async () => {
  const seen: Array<string | undefined> = [];
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async (_url, init) => {
    seen.push((init?.headers as Record<string, string>)["user-agent"]);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  await transport.request({ method: "GET", path: "/api/screens" });
  await transport.stream({ method: "GET", path: "/stream/events" }).catch(() => undefined);
  await transport.download({ method: "GET", path: "/api/media/med_x/content" });
  assert.equal(seen.length, 3);
  for (const agent of seen) {
    assert.match(agent ?? "", new RegExp(`^screenrig-cli/\\d{2}\\.\\d{2}\\.\\d+(-dev)? \\(${process.platform}; ${process.arch}\\)$`));
  }
});

test("queryRepeated sends one query parameter per value after the single-value query", async () => {
  let requested = "";
  const transport = new FetchTransport("https://api.screenrig.ai/", "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_test", async (input) => {
    requested = String(input);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  await transport.request({
    method: "GET",
    path: "/api/feeds/cap",
    query: { lat: "49.25", lon: "-123" },
    queryRepeated: { url: ["https://example.com/a.xml?x=1,2", "https://example.com/b.xml"], geocode: ["UGC:WAC033"] },
  });
  const url = new URL(requested);
  assert.equal(url.pathname, "/api/feeds/cap");
  assert.deepEqual(url.searchParams.getAll("url"), ["https://example.com/a.xml?x=1,2", "https://example.com/b.xml"]);
  assert.deepEqual(url.searchParams.getAll("geocode"), ["UGC:WAC033"]);
  assert.equal(url.searchParams.get("lat"), "49.25");
  assert.equal(url.searchParams.get("lon"), "-123");
});

test("FetchTransport redacts credentials in stream, download, and error-body failure paths and emits security.leak_detected", async () => {
  const token = `sr_cs_${"M".repeat(43)}`;
  const dtok = `stage_dtok_${"1".repeat(16)}.${"D".repeat(43)}`;
  const leaks: LeakDetectedEvent[] = [];

  // 1. SSE stream async iterator read error (line 207)
  const failingStream = new Response(new ReadableStream<Uint8Array>({
    pull() {
      throw new Error(`upstream failed with Bearer ${token} and ${dtok}`);
    },
  }));
  const streamTransport = new FetchTransport("https://api.screenrig.ai", undefined, async () => failingStream);
  await assert.rejects(
    () => withLeakReporter((event) => leaks.push(event), async () => {
      const stream = await streamTransport.stream({ method: "GET", path: "/stream/events" });
      for await (const _chunk of stream) {
        // unreachable
      }
    }),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.doesNotMatch(err.problem.detail, /MMMM|DDDD/);
      assert.match(err.problem.detail, /Bearer \*\*\*/);
      assert.match(err.problem.detail, /dtok_\*\*\*/);
      return true;
    },
  );

  // 2. Download error while reading a 500 error body (line 276)
  const failingErrorText = {
    status: 500,
    headers: new Headers({ "content-type": "text/plain" }),
    text: async () => { throw new Error(`read failed for https://user:hunter2@api.screenrig.ai/?password=secret99`); },
  } as unknown as Response;
  const errorTextTransport = new FetchTransport("https://api.screenrig.ai", undefined, async () => failingErrorText);
  await assert.rejects(
    () => withLeakReporter((event) => leaks.push(event), () => errorTextTransport.download({ method: "GET", path: "/api/media/med_1/content" })),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.doesNotMatch(err.problem.detail, /hunter2|secret99/);
      assert.match(err.problem.detail, /https:\/\/user:\*\*\*@api\.screenrig\.ai\/\?password=\*\*\*/);
      return true;
    },
  );

  // 3. Download stream chunk read failure (line 316)
  const failingDownload = new Response(new ReadableStream<Uint8Array>({
    pull() {
      throw new Error(`chunk lost carrying ${token}`);
    },
  }));
  const downloadTransport = new FetchTransport("https://api.screenrig.ai", undefined, async () => failingDownload);
  await assert.rejects(
    () => withLeakReporter((event) => leaks.push(event), async () => {
      const dl = await downloadTransport.download({ method: "GET", path: "/api/media/med_1/content" });
      for await (const _chunk of dl.body!) {
        // unreachable
      }
    }),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.doesNotMatch(err.problem.detail, /MMMM/);
      assert.match(err.problem.detail, /sr_cs_\*\*\*/);
      return true;
    },
  );

  // 4. SSE non-OK response redacts credentials even when they sit across byte 300
  const longBody = `${"x".repeat(290)}https://user:verysecretpassword@example.invalid/path`;
  const sseErrorTransport = new FetchTransport("https://api.screenrig.ai", undefined, async () => new Response(longBody, { status: 502 }));
  await assert.rejects(
    () => withLeakReporter((event) => leaks.push(event), () => sseErrorTransport.stream({ method: "GET", path: "/stream/events" })),
    (err: unknown) => {
      assert.ok(err instanceof CliError);
      assert.doesNotMatch(err.problem.detail, /verysecretpassword/);
      return true;
    },
  );

  assert.ok(leaks.length >= 4);
  assert.ok(leaks.every((event) => event.level === "error" && event.event_code === "security.leak_detected"));
});

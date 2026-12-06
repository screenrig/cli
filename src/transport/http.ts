import { ExitCode } from "../exit-codes.js";
import { CliError, makeProblem, networkError, normalizeProblem, parseRetryAfter, timeoutError, withRetryAfter } from "../problems.js";
import { redactTextForSurface } from "../redact.js";
import { USER_AGENT } from "../user-agent.js";
import type {
  Transport,
  TransportByteStream,
  TransportDownloadResponse,
  TransportRequest,
  TransportResponse,
  TransportStream,
} from "./types.js";

/**
 * Node's fetch reports every connection failure as "fetch failed"; the cause
 * (ECONNREFUSED, ENOTFOUND, a TLS error) is what tells the caller what to fix.
 */
function fetchFailure(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return redactTextForSurface(fallback, "transport_error");
  const cause = (err as Error & { cause?: unknown }).cause;
  const code = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  const causeMessage = cause instanceof Error ? cause.message : undefined;
  const detail = [typeof code === "string" ? code : undefined, causeMessage && causeMessage !== code ? causeMessage : undefined]
    .filter(Boolean).join(": ");
  return redactTextForSurface(detail && !err.message.includes(detail) ? `${err.message} (${detail})` : err.message || fallback, "transport_error");
}

function headerMap(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function decodeTextBody(text: string, contentType: string): unknown {
  if (text && (contentType.includes("json") || text.startsWith("{") || text.startsWith("["))) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text || undefined;
}

function buildUrl(base: string, path: string, query?: Record<string, string | undefined>, repeated?: Record<string, readonly string[]>): string {
  const url = new URL(path, base.endsWith("/") ? base : `${base}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, value);
      }
    }
  }
  if (repeated) {
    for (const [key, values] of Object.entries(repeated)) {
      for (const value of values) url.searchParams.append(key, value);
    }
  }
  return url.toString();
}

/** A request that carries a credential never follows a redirect (manual), so a 3xx is refused here. */
function carriesCredential(req: TransportRequest, headers: Record<string, string>): boolean {
  return req.credential === true || headers.authorization !== undefined;
}

function redirectRefused(req: TransportRequest, status: number): CliError {
  return new CliError(makeProblem("credential_redirect_refused", "Redirect refused", status,
    redactTextForSurface(`The API answered ${req.method} ${req.path} with a redirect (HTTP ${status}). The CLI never follows a redirect with a credential, so nothing was sent onward.`, "transport_error"), {
      request_id: req.headers?.["x-request-id"],
      hint: "Check the API origin with screenrig doctor. A proxy in front of the API may be redirecting requests.",
    }), ExitCode.Unexpected);
}

export class FetchTransport implements Transport {
  constructor(
    private readonly apiUrl: string,
    private readonly token: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(req: TransportRequest): Record<string, string> {
    const headers: Record<string, string> = {
      "user-agent": USER_AGENT,
      accept: req.binary ? "image/webp" : req.json === false ? "*/*" : "application/json",
      ...req.headers,
    };
    if (this.token && !headers.authorization) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (req.body !== undefined && headers["content-type"] === undefined) {
      headers["content-type"] =
        req.body instanceof Uint8Array ? "application/octet-stream" : "application/json";
    }
    return headers;
  }

  private serialize(body: unknown): Buffer | string | undefined {
    if (body === undefined) {
      return undefined;
    }
    if (body instanceof Uint8Array) {
      return Buffer.from(body);
    }
    if (typeof body === "string") {
      return body;
    }
    return JSON.stringify(body);
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    const controller = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
    const timer =
      req.timeout_ms && req.timeout_ms > 0
        ? setTimeout(() => controller.abort(), req.timeout_ms)
        : undefined;
    const requestHeaders = this.headers(req);
    const manual = carriesCredential(req, requestHeaders);
    try {
      const response = await this.fetchImpl(buildUrl(this.apiUrl, req.path, req.query, req.queryRepeated), {
        method: req.method,
        headers: requestHeaders,
        body: this.serialize(req.body),
        signal,
        redirect: manual ? "manual" : "follow",
      });
      if (manual && response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw redirectRefused(req, response.status);
      }
      const headers = headerMap(response.headers);
      if (req.binary) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (response.status >= 400) {
          const text = new TextDecoder().decode(bytes);
          return { status: response.status, headers, body: decodeTextBody(text, headers["content-type"] ?? ""), rawText: text };
        }
        return { status: response.status, headers, body: bytes };
      }
      const text = await response.text();
      return { status: response.status, headers, body: decodeTextBody(text, headers["content-type"] ?? ""), rawText: text };
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (signal.aborted || (err as Error).name === "AbortError") {
        throw timeoutError("API request timed out", req.headers?.["x-request-id"]);
      }
      throw networkError(fetchFailure(err, "API request failed"), req.headers?.["x-request-id"]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async stream(req: TransportRequest): Promise<TransportStream> {
    let response: Response;
    const streamHeaders = { ...this.headers(req), accept: "text/event-stream" };
    const manual = carriesCredential(req, streamHeaders);
    try {
      response = await this.fetchImpl(buildUrl(this.apiUrl, req.path, req.query, req.queryRepeated), {
        method: req.method,
        headers: streamHeaders,
        signal: req.signal,
        redirect: manual ? "manual" : "follow",
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw timeoutError("SSE connection timed out", req.headers?.["x-request-id"]);
      }
      throw networkError(fetchFailure(err, "SSE connection failed"), req.headers?.["x-request-id"]);
    }
    if (manual && response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw redirectRefused(req, response.status);
    }
    if (!response.ok || !response.body) {
      const text = await response.text();
      let body: unknown = text;
      try { body = JSON.parse(text) as unknown; } catch { /* Preserve the bounded fallback text. */ }
      const problem = normalizeProblem(body, {
        status: response.status,
        request_id: response.headers.get("x-request-id") ?? req.headers?.["x-request-id"],
        bodyText: text,
      });
      throw new CliError(withRetryAfter(problem, parseRetryAfter(response.headers.get("retry-after") ?? undefined, Date.now())));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const requestId = req.headers?.["x-request-id"];
    return {
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            yield decoder.decode(value, { stream: true });
          }
        } catch (err) {
          if ((err as Error).name === "AbortError") {
            throw err;
          }
          throw networkError(fetchFailure(err, "SSE stream failed"), requestId);
        } finally {
          try { await reader.cancel(); } catch { /* Preserve the original stream error. */ }
          reader.releaseLock();
        }
      },
    };
  }

  async download(req: TransportRequest): Promise<TransportDownloadResponse> {
    const controller = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
    const what = req.label ?? "Media download";
    const idleMs = req.idle_timeout_ms && req.idle_timeout_ms > 0 ? req.idle_timeout_ms : undefined;
    let timer =
      req.timeout_ms && req.timeout_ms > 0
        ? setTimeout(() => controller.abort(), req.timeout_ms)
        : undefined;
    let idleTimer = idleMs ? setTimeout(() => controller.abort(), idleMs) : undefined;
    // Progress, not total duration: every received chunk re-arms the idle limit.
    const touch = () => {
      if (!idleMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), idleMs);
    };
    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      timer = undefined;
      idleTimer = undefined;
    };
    let response: Response;
    const downloadHeaders = { ...this.headers(req), accept: "*/*" };
    const manual = carriesCredential(req, downloadHeaders);
    try {
      response = await this.fetchImpl(buildUrl(this.apiUrl, req.path, req.query, req.queryRepeated), {
        method: req.method,
        headers: downloadHeaders,
        signal,
        redirect: manual ? "manual" : "follow",
      });
    } catch (err) {
      clearTimers();
      if (signal.aborted || (err as Error).name === "AbortError") {
        throw timeoutError(`${what} timed out`, req.headers?.["x-request-id"]);
      }
      throw networkError(fetchFailure(err, `${what} failed`), req.headers?.["x-request-id"]);
    }

    if (manual && response.status >= 300 && response.status < 400) {
      clearTimers();
      await response.body?.cancel().catch(() => undefined);
      throw redirectRefused(req, response.status);
    }
    touch();
    const headers = headerMap(response.headers);
    if (response.status >= 400) {
      try {
        const text = await response.text();
        return {
          status: response.status,
          headers,
          problem: decodeTextBody(text, headers["content-type"] ?? ""),
          rawText: text,
        };
      } catch (err) {
        if (signal.aborted || (err as Error).name === "AbortError") {
          throw timeoutError(`${what} timed out`, req.headers?.["x-request-id"]);
        }
        throw networkError(fetchFailure(err, `${what} failed`), req.headers?.["x-request-id"]);
      } finally {
        clearTimers();
      }
    }
    if (!response.body) {
      clearTimers();
      return { status: response.status, headers };
    }

    const reader = response.body.getReader();
    const requestId = req.headers?.["x-request-id"];
    // An abort (deadline, idle limit, caller) also ends a pending read even when
    // the fetch implementation does not tie the body to the signal.
    const onAbort = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", onAbort, { once: true });
    let released = false;
    const cancel = async () => {
      if (released) return;
      released = true;
      clearTimers();
      signal.removeEventListener("abort", onAbort);
      try { await reader.cancel(); } catch { /* Preserve the caller's original failure. */ }
      reader.releaseLock();
    };
    const body: TransportByteStream = {
      cancel,
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              if (signal.aborted) throw new DOMException("aborted", "AbortError");
              break;
            }
            touch();
            yield value;
          }
        } catch (err) {
          if (signal.aborted || (err as Error).name === "AbortError") throw timeoutError(`${what} timed out`, requestId);
          throw networkError(fetchFailure(err, `${what} stream failed`), requestId);
        } finally {
          await cancel();
        }
      },
    };
    return { status: response.status, headers, body };
  }
}

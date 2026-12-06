import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Warning } from "../envelope.js";
import { CliError } from "../problems.js";
import { isSensitiveKey, isSensitiveValue, redactTextDetected, redactValueDetected } from "../redact.js";
import type { SignedRawPut } from "../runtime.js";
import type { RunProcess } from "../runtime.js";
import type { Transport, TransportStream } from "../transport/types.js";
import { httpResourceId, httpTag, localTag } from "./tag.js";
import type {
  HttpSpan,
  LocalSpan,
  LogEvent,
  LogFields,
  LogSink,
  OperationLogger,
  StartHttpInit,
  StartLocalInit,
} from "./types.js";
import { LOG_EVENT_VERSION } from "./types.js";

const SUMMARY_LIMIT = 8_192;

type LogParamValue = string | number | boolean;

const LOCAL_PARAM_KEYS = new Set([
  "width",
  "height",
  "encoder",
  "file_count",
  "exit_code",
  "state",
  "capture_id",
  "operation_id",
]);

function isLogParamValue(value: unknown): value is LogParamValue {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean";
}

function keepParam(key: string, value: LogParamValue, onLeak?: () => void): boolean {
  if (isSensitiveKey(key)) {
    if (typeof value === "string" && value.length > 0 && value !== "***" && !/^[a-z_]+_\*\*\*$/i.test(value)) {
      onLeak?.();
    }
    return false;
  }
  if (typeof value === "string" && value.length === 0) {
    return false;
  }
  if (typeof value === "string" && isSensitiveValue(value)) {
    onLeak?.();
    return false;
  }
  return true;
}

function takeParams(
  source: Record<string, unknown> | undefined,
  keys?: ReadonlySet<string>,
  onLeak?: () => void,
): Record<string, LogParamValue> {
  const out: Record<string, LogParamValue> = {};
  if (!source) {
    return out;
  }
  for (const [key, value] of Object.entries(source)) {
    if (keys && !keys.has(key)) {
      continue;
    }
    if (!isLogParamValue(value) || !keepParam(key, value, onLeak)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function asParamRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function compactParams(
  explicit?: unknown,
  fields?: LogFields,
  onLeak?: () => void,
): Record<string, LogParamValue> | undefined {
  const out: Record<string, LogParamValue> = {
    ...takeParams(asParamRecord(explicit), undefined, onLeak),
    ...takeParams(asParamRecord(fields?.params), undefined, onLeak),
    ...takeParams(fields, LOCAL_PARAM_KEYS, onLeak),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function omitResourceFields(fields?: LogFields): LogFields | undefined {
  if (!fields) {
    return undefined;
  }
  const { id: _id, params: _params, ...rest } = fields;
  return rest;
}

function resourceId(explicit?: string, fields?: LogFields): string | undefined {
  if (typeof explicit === "string" && explicit.length > 0 && !isSensitiveValue(explicit)) {
    return explicit;
  }
  if (!fields) {
    return undefined;
  }
  if (typeof fields.id === "string" && fields.id.length > 0 && !isSensitiveValue(fields.id)) {
    return fields.id;
  }
  for (const key of ["capture_id", "operation_id"] as const) {
    const value = fields[key];
    if (typeof value === "string" && value.length > 0 && !isSensitiveValue(value)) {
      return value;
    }
  }
  return undefined;
}

export function commandWords(positionals: string[]): string[] {
  return positionals.slice(0, 2).filter((word) => word.length > 0);
}

function isoNow(now: () => Date): string {
  return now().toISOString();
}

function errorMessage(err: unknown, onLeak?: () => void): string {
  const raw = err instanceof CliError
    ? err.problem.detail || err.problem.title
    : typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : undefined;
  if (raw === undefined) {
    return "unknown error";
  }
  const result = redactTextDetected(raw);
  if (result.detected) onLeak?.();
  return result.value;
}

function errorProblem(err: unknown, onLeak?: () => void): LogEvent["problem"] | undefined {
  if (err instanceof CliError) {
    const detail = redactTextDetected(err.problem.detail);
    const title = redactTextDetected(err.problem.title);
    if (detail.detected || title.detected) onLeak?.();
    return {
      code: err.problem.code,
      detail: detail.value,
      message: title.value,
    };
  }
  return undefined;
}

function summarizeJson(value: unknown, onLeak?: () => void): unknown {
  const result = redactValueDetected(value);
  if (result.detected) onLeak?.();
  const redacted = result.value;
  let encoded: string;
  try {
    encoded = JSON.stringify(redacted);
  } catch {
    return { omitted: "unserializable" };
  }
  if (encoded.length <= SUMMARY_LIMIT) {
    return redacted;
  }
  return {
    truncated: true,
    byte_length: Buffer.byteLength(encoded, "utf8"),
  };
}

export function requestSummary(
  body: unknown,
  contentType?: string,
  onLeak?: () => void,
): { content_type?: string; byte_length?: number; request?: unknown } {
  if (body === undefined) {
    return contentType ? { content_type: contentType } : {};
  }
  if (body instanceof Uint8Array) {
    return { content_type: contentType ?? "application/octet-stream", byte_length: body.byteLength };
  }
  if (typeof body === "string") {
    const redacted = redactTextDetected(body);
    if (redacted.detected) onLeak?.();
    return {
      content_type: contentType ?? "text/plain",
      byte_length: Buffer.byteLength(body, "utf8"),
      request: summarizeJson(redacted.value.slice(0, SUMMARY_LIMIT), onLeak),
    };
  }
  return {
    content_type: contentType ?? "application/json",
    request: summarizeJson(body, onLeak),
  };
}

export function responseSummary(
  body: unknown,
  binary: boolean,
  contentType?: string,
  onLeak?: () => void,
): { content_type?: string; byte_length?: number; response?: unknown } {
  if (binary || body instanceof Uint8Array) {
    const bytes = body instanceof Uint8Array ? body.byteLength : undefined;
    return { content_type: contentType, byte_length: bytes };
  }
  if (body === undefined) {
    return contentType ? { content_type: contentType } : {};
  }
  return { content_type: contentType, response: summarizeJson(body, onLeak) };
}

function serializeEvent(event: LogEvent): { line: string; detected: boolean } {
  const valueResult = redactValueDetected(event);
  const redacted = valueResult.value as LogEvent;
  const rawLine = JSON.stringify(redacted);
  const textResult = redactTextDetected(rawLine);
  return { line: textResult.value, detected: valueResult.detected || textResult.detected };
}

class SpanStack {
  private readonly ids: string[] = [];

  parent(): string | undefined {
    return this.ids[this.ids.length - 1];
  }

  push(id: string): string | undefined {
    const parent = this.parent();
    this.ids.push(id);
    return parent;
  }

  pop(id: string): void {
    const index = this.ids.lastIndexOf(id);
    if (index >= 0) {
      this.ids.splice(index, 1);
    }
  }
}

class BaseLogger implements OperationLogger {
  readonly enabled: boolean;
  readonly runId: string;
  command: string[];
  private readonly now: () => Date;
  private readonly sink: LogSink;
  private readonly stack = new SpanStack();
  private runSpan: LocalSpan | undefined;
  private closed = false;
  /** Nested spans under a quiet parent are omitted. The quiet span itself still emits start/finish. */
  private suppressNested = 0;

  constructor(options: { enabled: boolean; command: string[]; now: () => Date; sink: LogSink; runId?: string }) {
    this.enabled = options.enabled;
    this.runId = options.runId ?? randomUUID();
    this.command = options.command;
    this.now = options.now;
    this.sink = options.sink;
  }

  setCommand(command: string[]): void {
    this.command = command;
  }

  droppedLines(): number {
    return this.sink.droppedCount();
  }

  emitLeakDetected(surface: string, correlationId?: string): void {
    if (!this.enabled || this.closed) {
      return;
    }
    const event: LogEvent = {
      v: LOG_EVENT_VERSION,
      ts: isoNow(this.now),
      event_id: randomUUID(),
      correlation_id: correlationId ?? this.stack.parent() ?? randomUUID(),
      run_id: this.runId,
      command: this.command,
      kind: "local",
      phase: "error",
      op: "security.leak_detected",
      tag: "security_leak_detected",
      level: "error",
      event_code: "security.leak_detected",
      surface,
      message: "credential material redacted before emission",
    };
    try {
      this.sink.writeLine(JSON.stringify(event));
    } catch {
      // The sink must never fail the command.
    }
  }

  private emitWithLeakSurface(
    event: Omit<LogEvent, "v" | "ts" | "event_id" | "run_id" | "command"> & Partial<Pick<LogEvent, "command">>,
    preDetectedSurface?: string,
  ): void {
    if (!this.enabled || this.closed) {
      return;
    }
    const full = {
      ...event,
      v: LOG_EVENT_VERSION,
      ts: isoNow(this.now),
      event_id: randomUUID(),
      run_id: this.runId,
      command: event.command ?? this.command,
    } as LogEvent;
    const { line, detected } = serializeEvent(full);
    try {
      this.sink.writeLine(line);
    } catch {
      // The sink must never fail the command. DroppingLogSink and UnixSocketSink
      // already count without throwing; this is a last-resort guard.
    }
    if ((detected || preDetectedSurface) && full.event_code !== "security.leak_detected") {
      this.emitLeakDetected(preDetectedSurface ?? "operation_log", full.correlation_id);
    }
  }

  emit(event: Omit<LogEvent, "v" | "ts" | "event_id" | "run_id" | "command"> & Partial<Pick<LogEvent, "command">>): void {
    this.emitWithLeakSurface(event);
  }

  startHttp(init: StartHttpInit): HttpSpan {
    if (this.suppressNested > 0) {
      return silentHttpSpan();
    }
    const correlationId = randomUUID();
    const parent = this.stack.push(correlationId);
    const started = this.now().getTime();
    const tag = httpTag(init.method, init.path);
    const id = resourceId(init.id) ?? httpResourceId(init.path);
    let paramLeak = false;
    const params = compactParams(init.params, undefined, () => { paramLeak = true; });
    this.emitWithLeakSurface({
      kind: "http",
      phase: "request",
      op: init.op,
      tag,
      correlation_id: correlationId,
      ...(parent ? { parent_correlation_id: parent } : {}),
      method: init.method,
      path: init.path,
      ...(init.query_keys && init.query_keys.length > 0 ? { query_keys: init.query_keys } : {}),
      ...(init.request_id ? { request_id: init.request_id } : {}),
      ...(init.invocation_id ? { invocation_id: init.invocation_id } : {}),
      ...(init.content_type ? { content_type: init.content_type } : {}),
      ...(init.byte_length !== undefined ? { byte_length: init.byte_length } : {}),
      ...(init.request !== undefined ? { request: init.request } : {}),
      ...(id ? { id } : {}),
      ...(params ? { params } : {}),
    }, paramLeak ? "operation_log" : undefined);
    let closed = false;
    const close = (phase: "response" | "error", fields?: LogFields, preDetectedSurface?: string) => {
      if (closed) {
        return;
      }
      closed = true;
      this.stack.pop(correlationId);
      let closeParamLeak = false;
      const closeParams = compactParams(params, fields, () => { closeParamLeak = true; }) ?? params;
      this.emitWithLeakSurface({
        kind: "http",
        phase,
        op: init.op,
        correlation_id: correlationId,
        ...(parent ? { parent_correlation_id: parent } : {}),
        method: init.method,
        path: init.path,
        duration_ms: Math.max(0, this.now().getTime() - started),
        ...(init.request_id ? { request_id: init.request_id } : {}),
        ...(omitResourceFields(fields) ?? {}),
        tag,
        ...(id ? { id } : {}),
        ...(closeParams ? { params: closeParams } : {}),
      }, preDetectedSurface ?? (closeParamLeak ? "operation_log" : undefined));
    };
    return {
      correlationId,
      get closed() {
        return closed;
      },
      response: (status, fields) => close("response", { status, ...(fields ?? {}) }),
      error: (err, fields) => {
        let errorLeak = false;
        const onLeak = () => { errorLeak = true; };
        const problem = errorProblem(err, onLeak);
        close("error", {
          message: errorMessage(err, onLeak),
          ...(problem ? { problem } : {}),
          ...(err instanceof CliError ? { status: err.problem.status } : {}),
          ...(fields ?? {}),
        }, errorLeak ? "http_error_log" : undefined);
      },
    };
  }

  startLocal(init: StartLocalInit): LocalSpan {
    if (this.suppressNested > 0) {
      return silentLocalSpan();
    }
    const correlationId = randomUUID();
    const parent = this.stack.push(correlationId);
    const started = this.now().getTime();
    const { op, message, id: initId, params: initParams, quiet, ...rest } = init;
    const tag = localTag(op);
    const id = resourceId(typeof initId === "string" ? initId : undefined, rest);
    let paramLeak = false;
    const params = compactParams(initParams, rest, () => { paramLeak = true; });
    this.emitWithLeakSurface({
      kind: "local",
      phase: "start",
      op,
      correlation_id: correlationId,
      ...(parent ? { parent_correlation_id: parent } : {}),
      ...(message ? { message } : {}),
      ...rest,
      tag,
      ...(id ? { id } : {}),
      ...(params ? { params } : {}),
    }, paramLeak ? "operation_log" : undefined);
    if (quiet) {
      this.suppressNested += 1;
    }
    let closed = false;
    const close = (phase: "finish" | "error", fields?: LogFields, preDetectedSurface?: string) => {
      if (closed) {
        return;
      }
      closed = true;
      if (quiet) {
        this.suppressNested = Math.max(0, this.suppressNested - 1);
      }
      this.stack.pop(correlationId);
      const closeId = resourceId(id, fields);
      let closeParamLeak = false;
      const closeParams = compactParams(params, fields, () => { closeParamLeak = true; });
      this.emitWithLeakSurface({
        kind: "local",
        phase,
        op,
        correlation_id: correlationId,
        ...(parent ? { parent_correlation_id: parent } : {}),
        duration_ms: Math.max(0, this.now().getTime() - started),
        ...(omitResourceFields(fields) ?? {}),
        tag,
        ...(closeId ? { id: closeId } : {}),
        ...(closeParams ? { params: closeParams } : {}),
      }, preDetectedSurface ?? (closeParamLeak ? "operation_log" : undefined));
    };
    return {
      correlationId,
      get closed() {
        return closed;
      },
      progress: (fields) => {
        if (closed || quiet) {
          return;
        }
        const progressId = resourceId(id, fields);
        let progressParamLeak = false;
        const progressParams = compactParams(params, fields, () => { progressParamLeak = true; });
        this.emitWithLeakSurface({
          kind: "local",
          phase: "progress",
          op,
          correlation_id: correlationId,
          ...(parent ? { parent_correlation_id: parent } : {}),
          ...(omitResourceFields(fields) ?? {}),
          tag,
          ...(progressId ? { id: progressId } : {}),
          ...(progressParams ? { params: progressParams } : {}),
        }, progressParamLeak ? "operation_log" : undefined);
      },
      finish: (fields) => close("finish", fields),
      error: (err, fields) => {
        let errorLeak = false;
        const onLeak = () => { errorLeak = true; };
        const problem = errorProblem(err, onLeak);
        close("error", {
          message: errorMessage(err, onLeak),
          ...(problem ? { problem } : {}),
          ...(fields ?? {}),
        }, errorLeak ? "operation_log_error" : undefined);
      },
    };
  }

  async withLocal<T>(init: StartLocalInit, fn: (span: LocalSpan) => Promise<T>): Promise<T> {
    const span = this.startLocal(init);
    try {
      const result = await fn(span);
      if (!span.closed) {
        span.finish();
      }
      return result;
    } catch (err) {
      if (!span.closed) {
        span.error(err);
      }
      throw err;
    }
  }

  beginRun(): void {
    if (!this.enabled || this.runSpan) {
      return;
    }
    this.runSpan = this.startLocal({
      op: "cli.run",
      message: this.command.length > 0 ? this.command.join(" ") : "screenrig",
    });
  }

  endRun(err?: unknown): void {
    if (!this.runSpan || this.runSpan.closed) {
      return;
    }
    if (err !== undefined) {
      this.runSpan.error(err);
    } else {
      this.runSpan.finish();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.sink.close();
    } catch {
      // Close is best-effort; a stalled consumer must not fail the command.
    }
  }
}

function silentHttpSpan(): HttpSpan {
  let closed = false;
  return {
    correlationId: randomUUID(),
    get closed() {
      return closed;
    },
    response() {
      closed = true;
    },
    error() {
      closed = true;
    },
  };
}

function silentLocalSpan(): LocalSpan {
  let closed = false;
  return {
    correlationId: randomUUID(),
    get closed() {
      return closed;
    },
    progress() {},
    finish() {
      closed = true;
    },
    error() {
      closed = true;
    },
  };
}

const silentSink: LogSink = {
  writeLine() {},
  async close() {},
  droppedCount() {
    return 0;
  },
};

export const LOG_SINK_DEGRADED_CODE = "log_sink_degraded";

export function logSinkDegradedWarning(dropped: number): Warning | undefined {
  if (!Number.isInteger(dropped) || dropped <= 0) {
    return undefined;
  }
  return {
    code: LOG_SINK_DEGRADED_CODE,
    dropped,
    message: `Operation log dropped ${dropped} line(s) because log_socket was unavailable or the consumer fell behind.`,
  };
}

export const noopLogger: OperationLogger = new BaseLogger({
  enabled: false,
  command: [],
  now: () => new Date(),
  sink: silentSink,
});

export function loggerOf(runtime: { logger?: OperationLogger }): OperationLogger {
  return runtime.logger ?? noopLogger;
}

export function createMemoryLogger(options: { command?: string[]; now?: () => Date } = {}): {
  logger: OperationLogger;
  events: LogEvent[];
} {
  const events: LogEvent[] = [];
  const sink: LogSink = {
    writeLine(line) {
      events.push(JSON.parse(line) as LogEvent);
    },
    async close() {},
    droppedCount() {
      return 0;
    },
  };
  const logger = new BaseLogger({
    enabled: true,
    command: options.command ?? [],
    now: options.now ?? (() => new Date()),
    sink,
  });
  return { logger, events };
}

export function createSinkLogger(options: {
  sink: LogSink;
  command?: string[];
  now?: () => Date;
  runId?: string;
}): OperationLogger {
  return new BaseLogger({
    enabled: true,
    command: options.command ?? [],
    now: options.now ?? (() => new Date()),
    sink: options.sink,
    runId: options.runId,
  });
}

export function queryKeys(query?: Record<string, string | undefined>): string[] | undefined {
  if (!query) {
    return undefined;
  }
  const keys = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key]) => key);
  return keys.length > 0 ? keys : undefined;
}

export function loggingRunProcess(run: RunProcess, logger: OperationLogger): RunProcess {
  if (!logger.enabled) {
    return run;
  }
  return async (request) => {
    const commandName = path.basename(request.command) || request.command;
    let argsLeak = false;
    const safeArgs = request.args.map((arg) => {
      const result = redactTextDetected(arg);
      if (result.detected) argsLeak = true;
      return result.value;
    });
    return logger.withLocal(
      {
        op: "process.spawn",
        message: commandName,
        command_name: commandName,
        args: safeArgs,
      },
      async (span) => {
        if (argsLeak) {
          logger.emitLeakDetected("process_log", span.correlationId);
        }
        const result = await run(request);
        if (result.spawnError || result.timedOut || (result.code !== 0 && result.code !== null)) {
          const tail = redactTextDetected(result.stderrTail);
          span.error(result.spawnError ?? `exit ${result.code ?? "unknown"}`, {
            exit_code: result.code,
            timed_out: result.timedOut,
            stderr_tail: tail.value.slice(-800),
          });
          if (tail.detected) {
            logger.emitLeakDetected("process_log", span.correlationId);
          }
          return result;
        }
        span.finish({ exit_code: result.code });
        return result;
      },
    );
  };
}

export function loggingTransport(transport: Transport, logger: OperationLogger): Transport {
  if (!logger.enabled) {
    return transport;
  }
  return {
    request: (req) => transport.request(req),
    download: (req) => transport.download(req),
    stream: async (req) => {
      const keys = queryKeys(req.query);
      const span = logger.startLocal({
        op: "sse.connect",
        message: `SSE ${req.method} ${req.path}`,
        method: req.method,
        path: req.path,
        ...(keys ? { query_keys: keys } : {}),
      });
      let stream: TransportStream;
      try {
        stream = await transport.stream(req);
      } catch (err) {
        span.error(err);
        throw err;
      }
      return {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const chunk of stream) {
              const eventMatch = /^event:\s*(\S+)/m.exec(chunk);
              if (eventMatch?.[1]) {
                span.progress({ event_type: eventMatch[1] });
              }
              yield chunk;
            }
            span.finish();
          } catch (err) {
            span.error(err);
            throw err;
          }
        },
      };
    },
  };
}

export function loggingSignedRawPut(put: SignedRawPut, logger: OperationLogger): SignedRawPut {
  if (!logger.enabled) {
    return put;
  }
  return async (request) => {
    const byteLength = request.body instanceof Uint8Array ? request.body.byteLength : undefined;
    return logger.withLocal(
      {
        op: "media.signed_put",
        message: "PUT signed media object",
        method: "PUT",
        ...(byteLength !== undefined ? { byte_length: byteLength } : {}),
      },
      async (span) => {
        try {
          const response = await put(request);
          if (response.status < 200 || response.status >= 300) {
            span.error(`HTTP ${response.status}`, { status: response.status });
            return response;
          }
          span.finish({ status: response.status, ...(byteLength !== undefined ? { byte_length: byteLength } : {}) });
          return response;
        } catch (err) {
          span.error(err);
          throw err;
        }
      },
    );
  };
}

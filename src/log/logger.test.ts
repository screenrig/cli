import assert from "node:assert/strict";
import type { HostSettings } from "../host-settings.js";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ApiClient } from "../client.js";
import { parseArgv } from "../argv.js";
import { commandHelp } from "../help-tree.js";
import { preserveLogSocket, readConfigFile, resolveConfig, writeConfigAtomic, type ConfigFs } from "../config.js";
import { ensureCredential } from "../enrollment.js";
import { run } from "../main.js";
import { type CliRuntime } from "../runtime.js";
import { packDirectory } from "../pack/index.js";
import { CliError } from "../problems.js";
import { testSocketDir, testTemp } from "../test-temp.js";
import { FakeTransport, memoryBackend } from "../transport/fake.js";
import { createMemoryLogger } from "./logger.js";
import type { LogEvent } from "./types.js";

const fixtures = fileURLToPath(new URL("../../fixtures/pack/ok-app", import.meta.url));

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

function realFs(home: string, settings: HostSettings = { XDG_CONFIG_HOME: home }): ConfigFs {
  return { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings };
}

async function withRuntime(
  argv: string[],
  transport: FakeTransport,
  extra?: Partial<CliRuntime>,
): Promise<{ code: number; stdout: string; stderr: string; configDir: string }> {
  const configDir = extra?.fs ? "" : await testTemp("log-cfg-");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outP = collect(stdout);
  const errP = collect(stderr);
  const fsLike: ConfigFs = extra?.fs ?? {
    mkdir,
    open,
    rename,
    rm,
    chmod,
    stat,
    homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir },
  };
  const runtime: CliRuntime = {
    argv,
    settings: fsLike.settings,
    stdout,
    stderr,
    now: () => new Date("2026-08-14T17:00:00.000Z"),
    sleep: async () => undefined,
    homedir: fsLike.homedir,
    cwd: () => process.cwd(),
    fs: fsLike,
    transport,
    ...extra,
  };
  const code = await run(runtime);
  stdout.end();
  stderr.end();
  return { code, stdout: await outP, stderr: await errP, configDir };
}

async function listenUnix(socketPath: string): Promise<{ events: LogEvent[]; waitForClient: () => Promise<void>; close: () => Promise<void> }> {
  const events: LogEvent[] = [];
  let clientDone: Promise<void> = Promise.resolve();
  const server = net.createServer((socket) => {
    clientDone = new Promise<void>((resolve) => {
      let buffer = "";
      socket.setEncoding("utf8");
      const finish = () => {
        if (buffer.trim().length > 0) {
          for (const line of buffer.split("\n")) {
            if (line.length > 0) {
              events.push(JSON.parse(line) as LogEvent);
            }
          }
          buffer = "";
        }
        resolve();
      };
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.length > 0) {
            events.push(JSON.parse(line) as LogEvent);
          }
          newline = buffer.indexOf("\n");
        }
      });
      socket.on("end", finish);
      socket.on("close", finish);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    events,
    waitForClient: () => clientDone,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test("USAGE and argv do not define a log-socket flag", () => {
  assert.doesNotMatch(commandHelp().usage, /\[--log-socket/);
  assert.doesNotMatch(commandHelp().usage, /log_socket/);
  assert.throws(() => parseArgv(["--log-socket", "/tmp/screenrig.sock", "version"]),
    (error: unknown) => error instanceof CliError && error.problem.code === "usage_error");
});

test("HTTP request and response share correlation_id with distinct event_id", async () => {
  const { logger, events } = createMemoryLogger({ command: ["screen", "list"] });
  const transport = new FakeTransport().on("GET", "/api/screens", () => ({
    status: 200,
    headers: { "x-request-id": "req_AAAAAAAAAAAAAAAA", "content-type": "application/json" },
    body: { items: [] },
  }));
  const client = new ApiClient({
    transport,
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    logger,
    requestId: "req_AAAAAAAAAAAAAAAA",
  });
  await client.call({ method: "GET", path: "/api/screens" });
  const request = events.find((event) => event.kind === "http" && event.phase === "request");
  const response = events.find((event) => event.kind === "http" && event.phase === "response");
  assert.ok(request);
  assert.ok(response);
  assert.equal(request.v, 1);
  assert.equal(response.v, 1);
  assert.equal(request.correlation_id, response.correlation_id);
  assert.notEqual(request.event_id, response.event_id);
  assert.equal(request.method, "GET");
  assert.equal(request.path, "/api/screens");
  assert.equal(request.tag, "get_screens");
  assert.equal(response.tag, "get_screens");
  assert.equal(request.message, undefined);
  assert.equal(response.status, 200);
  assert.equal(request.op, "GET /api/screens");
  assert.equal(response.request_id, "req_AAAAAAAAAAAAAAAA");
  assert.equal(request.request_id, "req_AAAAAAAAAAAAAAAA");
  assert.equal(request.invocation_id, "req_AAAAAAAAAAAAAAAA");
  const serialized = events.map((event) => JSON.stringify(event)).join("\n");
  assert.doesNotMatch(serialized, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAA/);
  assert.doesNotMatch(serialized, /authorization/i);
});

test("HTTP error logs status, problem, and the paired correlation_id", async () => {
  const { logger, events } = createMemoryLogger({ command: ["screen", "show"] });
  const transport = new FakeTransport().on("GET", "/api/screens/scr_missing", () => ({
    status: 404,
    headers: { "content-type": "application/problem+json", "x-request-id": "req_BBBBBBBBBBBBBBBB" },
    body: {
      type: "https://screenrig.ai/problems/not-found",
      title: "Not found",
      status: 404,
      detail: "Screen not found",
      code: "not_found",
    },
  }));
  const client = new ApiClient({ transport, logger, requestId: "req_BBBBBBBBBBBBBBBB" });
  await assert.rejects(() => client.call({ method: "GET", path: "/api/screens/scr_missing" }), CliError);
  const request = events.find((event) => event.kind === "http" && event.phase === "request");
  const errorEvent = events.find((event) => event.kind === "http" && event.phase === "error");
  assert.ok(request);
  assert.ok(errorEvent);
  assert.equal(request.correlation_id, errorEvent.correlation_id);
  assert.equal(request.tag, "get_screen");
  assert.equal(errorEvent.tag, "get_screen");
  assert.equal(request.path, "/api/screens/scr_missing");
  assert.equal(errorEvent.status, 404);
  assert.equal((errorEvent.problem as { code?: string } | undefined)?.code, "not_found");
  assert.match(String((errorEvent.problem as { detail?: string } | undefined)?.detail), /Screen not found/);
});

test("HTTP path with scr_ sets id on request and response", async () => {
  const { logger, events } = createMemoryLogger({ command: ["screen", "show"] });
  const transport = new FakeTransport().on("GET", "/api/screens/scr_1q2333321", () => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: { id: "scr_1q2333321" },
  }));
  const client = new ApiClient({ transport, logger, requestId: "req_CCCCCCCCCCCCCCCC" });
  await client.call({ method: "GET", path: "/api/screens/scr_1q2333321" });
  const request = events.find((event) => event.kind === "http" && event.phase === "request");
  const response = events.find((event) => event.kind === "http" && event.phase === "response");
  assert.ok(request);
  assert.ok(response);
  assert.equal(request.id, "scr_1q2333321");
  assert.equal(response.id, "scr_1q2333321");
  assert.equal(request.tag, "get_screen");
  assert.notEqual(request.id, request.event_id);
  assert.notEqual(request.id, request.correlation_id);
});

test("HTTP startHttp uses explicit id and params over the path", () => {
  const { logger, events } = createMemoryLogger({ command: ["screen", "show"] });
  const span = logger.startHttp({
    op: "GET /api/screens/scr_from_path",
    method: "GET",
    path: "/api/screens/scr_from_path",
    id: "scr_explicit",
    params: { foo: "bar", blah: 2133 },
  });
  span.response(200);
  const request = events.find((event) => event.phase === "request");
  const response = events.find((event) => event.phase === "response");
  assert.equal(request?.id, "scr_explicit");
  assert.equal(response?.id, "scr_explicit");
  assert.deepEqual(request?.params, { foo: "bar", blah: 2133 });
  assert.deepEqual(response?.params, { foo: "bar", blah: 2133 });
});

test("params round-trip on a local finish", () => {
  const { logger, events } = createMemoryLogger({ command: ["media", "upload", "--context", "Test context."] });
  const span = logger.startLocal({
    op: "media.transcode",
    id: "med_roundtrip",
    params: { foo: "bar" },
  });
  span.finish({ params: { blah: 2133 }, width: 1920, height: 1080, encoder: "libx264" });
  const start = events.find((event) => event.phase === "start");
  const finish = events.find((event) => event.phase === "finish");
  assert.equal(start?.id, "med_roundtrip");
  assert.deepEqual(start?.params, { foo: "bar" });
  assert.equal(finish?.id, "med_roundtrip");
  assert.deepEqual(finish?.params, { foo: "bar", blah: 2133, width: 1920, height: 1080, encoder: "libx264" });
});

test("local finish uses capture_id as id when id is empty", () => {
  const { logger, events } = createMemoryLogger({ command: ["screen", "screenshot"] });
  const span = logger.startLocal({ op: "screenshot.wait" });
  span.finish({ capture_id: "cap_ready", state: "ready", width: 1280 });
  const finish = events.find((event) => event.phase === "finish");
  assert.equal(finish?.id, "cap_ready");
  assert.deepEqual(finish?.params, { capture_id: "cap_ready", state: "ready", width: 1280 });
});

test("token-like values never appear in params", () => {
  const { logger, events } = createMemoryLogger({ command: ["media", "upload", "--context", "Test context."] });
  const token = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const span = logger.startLocal({
    op: "media.signed_put",
    params: {
      token,
      authorization: `Bearer ${token}`,
      ok: true,
    },
  });
  span.finish({
    params: {
      upload_url: "https://storage.example.invalid/private?X-Amz-Signature=abc",
      pixels: "data:image/webp;base64,AAAA",
      cookie: "sid=secret",
      encoder: "libx264",
    },
  });
  const serialized = events.map((event) => JSON.stringify(event)).join("\n");
  assert.doesNotMatch(serialized, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAA/);
  assert.doesNotMatch(serialized, /X-Amz-Signature=abc/);
  assert.doesNotMatch(serialized, /data:image\/webp;base64,AAAA/);
  assert.doesNotMatch(serialized, /sid=secret/);
  for (const event of events) {
    const params = event.params;
    if (!params) {
      continue;
    }
    const encoded = JSON.stringify(params);
    assert.doesNotMatch(encoded, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
    assert.doesNotMatch(encoded, /Bearer /);
    assert.doesNotMatch(encoded, /X-Amz-Signature/);
    assert.doesNotMatch(encoded, /data:image/);
    assert.doesNotMatch(encoded, /sid=secret/);
    assert.equal("token" in params, false);
    assert.equal("authorization" in params, false);
    assert.equal("upload_url" in params, false);
    assert.equal("pixels" in params, false);
    assert.equal("cookie" in params, false);
  }
  const finish = events.find((event) => event.phase === "finish");
  assert.deepEqual(finish?.params, { ok: true, encoder: "libx264" });
});

test("redaction strips tokens, authorization, signed URLs, and pixels from serialized lines", () => {
  const { logger, events } = createMemoryLogger({ command: ["media", "upload", "--context", "Test context."] });
  logger.emit({
    kind: "local",
    phase: "start",
    op: "media.signed_put",
    correlation_id: "11111111-1111-4111-8111-111111111111",
    message: "PUT https://storage.example.invalid/private?signature=secret",
    request: {
      authorization: "Bearer eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      upload_url: "https://storage.example.invalid/private?X-Amz-Signature=abc",
      pixels: "data:image/webp;base64,AAAA",
      email: "owner@example.com",
      prompt: "A lobby at dusk",
      client_id: "screenrig-cli",
    },
  });
  const line = JSON.stringify(events[0]);
  assert.doesNotMatch(line, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAA/);
  assert.doesNotMatch(line, /Bearer eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
  assert.doesNotMatch(line, /X-Amz-Signature=abc/);
  assert.doesNotMatch(line, /data:image\/webp;base64,AAAA/);
  // Email addresses, prompts and client ids are not secrets: they reach the log unchanged.
  assert.match(line, /"email":"owner@example\.com"/);
  assert.match(line, /"prompt":"A lobby at dusk"/);
  assert.match(line, /"client_id":"screenrig-cli"/);
  assert.equal(events[0]?.v, 1);
});

test("support bodies are logged redacted while credential-bearing bodies stay out of the log", async () => {
  const { logger, events } = createMemoryLogger({ command: ["support", "submit"] });
  const secret = `srkw_${"K".repeat(43)}`;
  const transport = new FakeTransport()
    .on("POST", "/api/support/conversations", () => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: { conversation: { id: "sc_TEST" }, message: { body: "Reply to owner@example.com", sequence: 1 } },
    }))
    .on("POST", "/api/webhooks", () => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: { id: "wh_TEST", secret: "whsec_" + "W".repeat(43), note: "webhook-answer-marker" },
    }));
  const client = new ApiClient({ transport, token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", logger });
  await client.call({ method: "POST", path: "/api/support/conversations", body: { body: `Please call owner@example.com, key ${secret}` } });
  await client.call({ method: "POST", path: "/api/webhooks", body: { url: "https://hooks.example.invalid/receiver-marker" } });
  const serialized = events.map((event) => JSON.stringify(event)).join("\n");
  assert.match(serialized, /Please call owner@example\.com/);
  assert.match(serialized, /Reply to owner@example\.com/);
  assert.doesNotMatch(serialized, /srkw_K/, "a credential inside a support body is still redacted");
  assert.doesNotMatch(serialized, /receiver-marker|webhook-answer-marker|whsec_W/, "a webhook body never reaches the log");
});

test("pack emits start and finish without archive bytes", async () => {
  const { logger, events } = createMemoryLogger({ command: ["app", "pack"] });
  const packed = await packDirectory(fixtures, { logger });
  assert.ok(packed.compressed_bytes > 0);
  const start = events.find((event) => event.op === "pack.directory" && event.phase === "start");
  const finish = events.find((event) => event.op === "pack.directory" && event.phase === "finish");
  assert.ok(start);
  assert.ok(finish);
  assert.equal(start.correlation_id, finish.correlation_id);
  assert.equal(start.tag, "pack_directory");
  assert.equal(finish.tag, "pack_directory");
  assert.ok(events.some((event) => event.op === "pack.walk" && event.phase === "start"));
  assert.ok(events.some((event) => event.op === "pack.walk" && event.phase === "finish"));
  assert.ok(events.some((event) => event.op === "pack.archive" && event.phase === "finish"));
  const serialized = events.map((event) => JSON.stringify(event)).join("\n");
  assert.doesNotMatch(serialized, /"archive"/);
  assert.equal(finish.v, 1);
  assert.match(events.map((event) => event.event_id).join("\n"), /^[0-9a-f-]{36}$/m);
});

test("no log_socket leaves commands working without a socket connect", async () => {
  const transport = memoryBackend();
  const home = await testTemp("log-none-");
  const fsLike = realFs(home);
  await writeConfigAtomic(
    path.join(home, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    fsLike,
  );
  const result = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  await rm(home, { recursive: true, force: true });
});

test("log_socket without a listener keeps the command and warns once", async () => {
  const transport = memoryBackend();
  const home = await testTemp("log-missing-");
  const socketDir = await testSocketDir("srl-");
  const socketPath = path.join(socketDir, "screenrig.sock");
  const fsLike = realFs(home);
  await writeConfigAtomic(
    path.join(home, "screenrig", "config.json"),
    {
      api_url: "https://api.screenrig.ai",
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      log_socket: socketPath,
    },
    fsLike,
  );
  const result = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    ok: true;
    warnings: Array<{ code: string; dropped?: number; message: string }>;
  };
  assert.equal(envelope.warnings.length, 1);
  assert.equal(envelope.warnings[0]?.code, "log_sink_degraded");
  assert.ok((envelope.warnings[0]?.dropped ?? 0) >= 1);
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
  await rm(home, { recursive: true, force: true });
  await rm(socketDir, { recursive: true, force: true });
});

test("log_socket writes one NDJSON object per line with v 1", async () => {
  const home = await testTemp("log-ndjson-");
  const socketDir = await testSocketDir("srl-");
  const socketPath = path.join(socketDir, "screenrig.sock");
  let listener: Awaited<ReturnType<typeof listenUnix>> | undefined;
  try {
    listener = await listenUnix(socketPath);
    const transport = memoryBackend();
    const fsLike = realFs(home);
    await writeConfigAtomic(
      path.join(home, "screenrig", "config.json"),
      {
        api_url: "https://api.screenrig.ai",
        token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        log_socket: socketPath,
      },
      fsLike,
    );
    const resolved = await resolveConfig({ flags: {}, fs: fsLike });
    assert.equal(resolved.logSocket, socketPath);
    const result = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
    assert.equal(result.code, 0, result.stdout);
    await listener.waitForClient();
    assert.ok(listener.events.length >= 2, JSON.stringify(listener.events));
    for (const event of listener.events) {
      assert.equal(event.v, 1);
      assert.match(event.event_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.deepEqual(event.command, ["screen", "list"]);
      assert.match(String(event.tag), /^[a-z0-9_]+$/);
    }
    const httpReq = listener.events.find((event) => event.kind === "http" && event.phase === "request");
    const httpRes = listener.events.find((event) => event.kind === "http" && event.phase === "response");
    assert.ok(httpReq);
    assert.ok(httpRes);
    assert.equal(httpReq.correlation_id, httpRes.correlation_id);
    assert.equal(httpRes.status, 200);
    const serialized = listener.events.map((event) => JSON.stringify(event)).join("\n");
    assert.doesNotMatch(serialized, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAA/);
  } finally {
    await listener?.close();
    await rm(home, { recursive: true, force: true });
    await rm(socketDir, { recursive: true, force: true });
  }
});

test("enrollment rewrite keeps log_socket", async () => {
  const home = await testTemp("log-enroll-");
  const fsLike = realFs(home);
  const configPath = path.join(home, "screenrig", "config.json");
  await writeConfigAtomic(
    configPath,
    { api_url: "https://api.screenrig.ai", log_socket: "/tmp/screenrig.sock" },
    fsLike,
  );
  const resolved = await resolveConfig({ flags: {}, fs: fsLike });
  assert.equal(resolved.logSocket, "/tmp/screenrig.sock");
  await ensureCredential({
    resolved,
    runtime: { fs: fsLike, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined },
    generateClientId: () => `cli_${"A".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-log-socket-idempotency",
    enrollmentEmail: "Owner@example.com",
    verify: async () => undefined,
    enroll: async () => ({ token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret", projectId: "prj_enrollment",
      oauth: { refreshToken: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_refresh_secret", identity: false } }),
  });
  const stored = await readConfigFile(configPath, fsLike);
  assert.equal(stored?.log_socket, "/tmp/screenrig.sock");
  assert.equal(stored?.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret");
  await rm(home, { recursive: true, force: true });
});

test("quiet local spans emit start/finish only and suppress nested progress", () => {
  const { logger, events } = createMemoryLogger({ command: ["media", "upload-batch", "--context", "Test context."] });
  const item = logger.startLocal({ op: "media.upload.batch.item", quiet: true, message: "still.png" });
  item.progress({ percent: 10 });
  const nested = logger.startLocal({ op: "media.transcode" });
  nested.progress({ percent: 50 });
  nested.finish();
  const http = logger.startHttp({ op: "POST /api/media/uploads", method: "POST", path: "/api/media/uploads" });
  http.response(201);
  item.finish({ params: { outcome: "accepted" } });
  assert.deepEqual(
    events.map((event) => `${event.op}:${event.phase}`),
    ["media.upload.batch.item:start", "media.upload.batch.item:finish"],
  );
  assert.equal(events.some((event) => event.phase === "progress"), false);
});

test("local spans tag start, progress, finish, and error from op", () => {
  const { logger, events } = createMemoryLogger({ command: ["media", "upload", "--context", "Test context."] });
  const span = logger.startLocal({ op: "media.transcode", message: "ffmpeg" });
  span.progress({ percent: 10 });
  span.finish();
  const start = events.find((event) => event.phase === "start");
  const progress = events.find((event) => event.phase === "progress");
  const finish = events.find((event) => event.phase === "finish");
  assert.equal(start?.tag, "media_transcode");
  assert.equal(progress?.tag, "media_transcode");
  assert.equal(finish?.tag, "media_transcode");
  const failed = logger.startLocal({ op: "process.spawn" });
  failed.error(new Error("exit 1"));
  const errorEvent = events.find((event) => event.op === "process.spawn" && event.phase === "error");
  assert.equal(errorEvent?.tag, "process_spawn");
});

test("preserveLogSocket copies the field onto a sparse rewrite", () => {
  const next = preserveLogSocket(
    { api_url: "https://api.screenrig.ai", log_socket: "/tmp/screenrig.sock", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_secret" },
    { api_url: "https://api.screenrig.ai" },
  );
  assert.equal(next.log_socket, "/tmp/screenrig.sock");
  assert.equal(next.token, undefined);
});

test("detected credential leaks emit structured error-level security.leak_detected audit events without echoing secrets", async () => {
  const secret = `srac_${"L".repeat(43)}`;
  const { logger, events } = createMemoryLogger({ command: ["support", "submit"] });
  logger.emit({
    kind: "local",
    phase: "start",
    op: "support.send",
    correlation_id: "22222222-2222-4222-8222-222222222222",
    message: `carrying ${secret}`,
  });
  assert.equal(events.length, 2);
  assert.equal(events[0]?.op, "support.send");
  assert.equal(events[0]?.message, "carrying srac_***");
  assert.equal(events[1]?.v, 1);
  assert.equal(events[1]?.level, "error");
  assert.equal(events[1]?.event_code, "security.leak_detected");
  assert.equal(events[1]?.op, "security.leak_detected");
  assert.equal(events[1]?.tag, "security_leak_detected");
  assert.equal(events[1]?.phase, "error");
  assert.equal(events[1]?.surface, "operation_log");
  assert.equal(events[1]?.correlation_id, "22222222-2222-4222-8222-222222222222");
  assert.doesNotMatch(JSON.stringify(events), /LLLL/);

  // Without log_socket, a credential attempting to leak in an API error emits a structured error line to stderr while keeping JSON stdout clean.
  const home = await testTemp("log-leak-stderr-");
  const fsLike = realFs(home);
  await writeConfigAtomic(
    path.join(home, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    fsLike,
  );
  const transport = new FakeTransport()
    .on("GET", "/api/project", () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example" },
    }))
    .on("GET", "/api/screens", () => ({
      status: 500,
      headers: { "content-type": "application/problem+json" },
      body: { status: 500, code: "internal_error", title: "Internal error", detail: `leaked ${secret}` },
    }));
  try {
    const result = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
    assert.notEqual(result.code, 0);
    // stdout must remain a single valid JSON envelope with no secret.
    const envelope = JSON.parse(result.stdout) as { ok: false; error: { detail: string } };
    assert.equal(envelope.ok, false);
    assert.match(envelope.error.detail, /srac_\*\*\*/);
    assert.doesNotMatch(result.stdout, /LLLL/);
    // stderr carries the structured audit error event without echoing the secret.
    const stderrLines = result.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(stderrLines.some((entry) => entry.level === "error" && entry.event_code === "security.leak_detected" && entry.surface === "problem"));
    assert.doesNotMatch(result.stderr, /LLLL/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

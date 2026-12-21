import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { MediaUploadDeclaration, Operation } from "./adapters/protocol.js";
import { ApiClient } from "./client.js";
import { commandHelp } from "./help-tree.js";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { createMemoryLogger } from "./log/logger.js";
import { run } from "./main.js";
import { spawnRunProcess, type CliRuntime } from "./runtime.js";
import { deriveCommitIdempotencyKey, uploadMediaFile } from "./media-upload.js";
import {
  computeBackoffMs,
  deriveBatchIdempotencyKey,
  parseUploadBatchManifest,
  parseUploadBatchState,
  runMediaUploadBatch,
  UPLOAD_BATCH_BACKOFF_CAP_MS,
  UPLOAD_BATCH_BACKOFF_START_MS,
  UPLOAD_BATCH_MAX_ATTEMPTS,
  type RunMediaUploadBatchInput,
  type UploadBatchState,
  writeUploadBatchStateAtomic,
} from "./media-upload-batch.js";
import { silentProgressReporter } from "./media/progress.js";
import { DEFAULT_CODEC, DEFAULT_WEBP_QUALITY } from "./media/transcode.js";
import { resetFfmpegToolchainCache } from "./media/ffmpeg.js";
import { networkError } from "./problems.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport, listPage } from "./transport/fake.js";
import type { TransportRequest, TransportResponse } from "./transport/types.js";

const PROJECT_ID = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
const API_URL = "https://api.screenrig.ai";
const TOKEN = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr";

const DEFAULT_TRANSCODE = {
  codec: DEFAULT_CODEC,
  webpQuality: DEFAULT_WEBP_QUALITY,
} as const;

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

function realFs(home: string): ConfigFs {
  return { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings: { XDG_CONFIG_HOME: home } };
}

async function withRuntime(
  argv: string[],
  transport: FakeTransport,
  extra: Partial<CliRuntime> & { configDir: string; cwdDir: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outP = collect(stdout);
  const errP = collect(stderr);
  const fsLike = extra.fs ?? realFs(extra.configDir);
  const runtime: CliRuntime = {
    argv,
    settings: fsLike.settings,
    stdout,
    stderr,
    now: extra.now ?? (() => new Date("2026-08-14T17:00:00.000Z")),
    sleep: extra.sleep ?? (async () => undefined),
    homedir: fsLike.homedir,
    cwd: extra.cwd ?? (() => extra.cwdDir),
    fs: fsLike,
    transport,
    signedRawPut: extra.signedRawPut ?? (async () => ({ status: 200 })),
    ...extra,
  };
  const code = await run(runtime);
  stdout.end();
  stderr.end();
  return { code, stdout: await outP, stderr: await errP };
}

async function enrolled(configDir: string, projectId = PROJECT_ID): Promise<ConfigFs> {
  const fsLike = realFs(configDir);
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: API_URL, token: TOKEN, project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", project_id: projectId },
    fsLike,
  );
  return fsLike;
}

interface BatchTransportOptions {
  rateLimitAt?: number;
  failAfter?: number;
  retryAfter?: string;
  failStatus?: number;
}

interface BatchTransport {
  transport: FakeTransport;
  declareCount: () => number;
  declareKeys: () => string[];
}

function batchTransport(options: BatchTransportOptions = {}): BatchTransport {
  const transport = new FakeTransport();
  const operations = new Map<string, Operation>();
  const uploads = new Map<string, { declaration: MediaUploadDeclaration; seq: number; opId: string }>();
  let seq = 0;
  let declares = 0;
  const declareKeys: string[] = [];
  transport.on("GET", "/api/project", () => ({
    status: 200,
    headers: {},
    body: { id: PROJECT_ID },
  }));
  transport.on("POST", "/api/media/uploads", (req: TransportRequest): TransportResponse => {
    declares += 1;
    declareKeys.push(req.headers?.["idempotency-key"] ?? "");
    if (options.rateLimitAt !== undefined && declares === options.rateLimitAt) {
      return {
        status: 429,
        headers: {
          "content-type": "application/problem+json",
          "retry-after": options.retryAfter ?? "1",
        },
        body: {
          status: 429,
          code: "rate_limited",
          title: "Rate limited",
          detail: "Too many media upload declarations.",
        },
      };
    }
    if (options.failAfter !== undefined && declares > options.failAfter) {
      const status = options.failStatus ?? 400;
      return {
        status,
        headers: { "content-type": "application/problem+json" },
        body: {
          status,
          code: status >= 500 ? "internal_error" : "invalid_request",
          title: status >= 500 ? "Internal error" : "Invalid request",
          detail: "Upload rejected by test transport.",
        },
      };
    }
    seq += 1;
    const id = `upload_${seq}`;
    const opId = `op_${seq}`;
    const declaration = req.body as MediaUploadDeclaration;
    uploads.set(id, { declaration, seq, opId });
    const operation: Operation = {
      id: opId,
      kind: "media.upload",
      state: "queued",
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:00.000Z",
    };
    operations.set(opId, operation);
    return {
      status: 201,
      headers: { "cache-control": "private, no-store" },
      body: {
        id,
        operation,
        upload_url: "https://storage.example.invalid/signed/object",
        method: "PUT",
        headers: { "content-type": declaration.content_type },
        expires_at: "2099-08-14T17:05:00.000Z",
      },
    };
  });
  transport.on("POST", /^\/api\/media\/uploads\/[^/]+\/commit$/, (req) => {
    const uploadId = req.path.split("/").at(-2) ?? "";
    const stored = uploads.get(uploadId);
    const mediaId = `med_${String(stored?.seq ?? 0).padStart(24, "A")}`;
    const opId = stored?.opId ?? "op_unknown";
    const operation: Operation = {
      id: opId,
      kind: "media.upload",
      state: "succeeded",
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:01.000Z",
      result: { media_id: mediaId, revision: 1 },
    };
    operations.set(opId, operation);
    return { status: 202, headers: {}, body: operation };
  });
  transport.on("GET", /^\/api\/operations\/[^/]+$/, (req) => {
    const id = req.path.split("/").pop() ?? "";
    const existing = operations.get(id) ?? {
      id,
      kind: "media.upload",
      state: "succeeded" as const,
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:01.000Z",
    };
    return { status: 200, headers: {}, body: existing };
  });
  return {
    transport,
    declareCount: () => declares,
    declareKeys: () => declareKeys,
  };
}

async function writePng(dir: string, name: string, payload: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, Buffer.from(payload));
  return file;
}

async function writeManifest(dir: string, files: string[]): Promise<string> {
  const manifest = path.join(dir, "manifest.json");
  await writeFile(
    manifest,
    `${JSON.stringify({ items: files.map((file) => ({ path: `./${path.basename(file)}` })) }, null, 2)}\n`,
  );
  return manifest;
}

/** One millisecond per request, including storage. Backoff advances the clock separately. */
async function retryBatch(t: TestContext, count = 1) {
  const dir = await testTemp("batch-retry-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = await Promise.all(Array.from({ length: count }, (_, i) => writePng(dir, `poster-${i}.png`, `bytes-${i}`)));
  const fs = realFs(dir);
  const sleeps: number[] = [];
  const puts: number[] = [];
  let now = Date.parse("2026-08-14T17:00:00.000Z");
  const backend = batchTransport();
  const control: { intercept?: (req: TransportRequest) => TransportResponse | Promise<TransportResponse> | undefined } = {};
  const request = (req: TransportRequest) => {
    now += 1;
    return control.intercept?.(req) ?? backend.transport.request(req);
  };
  const transport = new FakeTransport().on("POST", /.*/, request).on("GET", /.*/, request);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  t.after(() => { stdout.end(); stderr.end(); });
  const input: RunMediaUploadBatchInput = {
    runtime: {
      argv: [], settings: fs.settings, fs, homedir: fs.homedir, cwd: () => dir, stdout, stderr,
      now: () => new Date(now),
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
      signedRawPut: async ({ body }) => {
        now += 1;
        puts.push(body instanceof Uint8Array ? body.byteLength : -1);
        return { status: 200 };
      },
    },
    client: new ApiClient({ transport, token: TOKEN }),
    manifestPath: await writeManifest(dir, files), statePath: path.join(dir, "state.json"),
    apiUrl: API_URL, projectId: PROJECT_ID, concurrency: count, context: "Lobby slides.",
    transcodeOptions: DEFAULT_TRANSCODE, noTranscode: true, reporter: silentProgressReporter(),
    json: true, noProgress: true, random: () => 1,
  };
  return {
    input, control, puts, sleeps, transport, calls: transport.calls, backend: backend.transport,
    advance: (ms: number) => { now += ms; },
    run: () => runMediaUploadBatch(input),
    state: async (): Promise<UploadBatchState> => JSON.parse(await readFile(input.statePath, "utf8")),
  };
}

function refused(status: number, code: string, detail = "Try later."): TransportResponse {
  return {
    status, headers: { "content-type": "application/problem+json", "retry-after": "7" },
    body: { status, code, title: "Request refused", detail },
  };
}

const capsPath = "/api/project/capabilities";
const videoPlan = { status: 200, headers: {}, body: { media_video_bytes: 500_000_000 } };

async function videoBatch(t: TestContext, count = 1) {
  const f = await retryBatch(t);
  const dir = path.dirname(f.input.manifestPath);
  const files = Array.from({ length: count }, (_, index) => path.join(dir, `clip-${index}.mp4`));
  for (const [index, file] of files.entries()) {
    const bytes = Buffer.alloc(96, index);
    bytes.write("ftypisom", 4);
    await writeFile(file, bytes);
  }
  await writeManifest(dir, files);
  return { ...f, files };
}

for (const concurrency of [1, 4, 8]) {
  test(`one video plan read waits out a throttled batch at concurrency ${concurrency}`, async (t) => {
    const f = await videoBatch(t, 12);
    f.input.concurrency = concurrency;
    const reads: number[] = [];
    f.control.intercept = req => {
      if (req.path !== capsPath) return;
      reads.push(f.input.runtime.now().getTime());
      if (reads.length > 1) return videoPlan;
      const answer = refused(429, "rate_limited");
      answer.headers["retry-after"] = "57";
      return answer;
    };
    const { data, exitCode } = await f.run();
    assert.equal(exitCode, ExitCode.Success);
    assert.deepEqual(f.sleeps, [57_000]);
    assert.equal(reads.length, 2);
    assert.ok(reads[1]! - reads[0]! >= 57_000);
    assert.deepEqual([data.attempts, data.rate_limited, data.wait_ms, data.accepted, data.failed.length, f.puts.length],
      [12, 1, 57_000, 12, 0, 12]);
    assert.deepEqual(data.items.map(item => item.source_filename), f.files.map(file => path.basename(file)));
    if (concurrency === 1) assert.equal(data.transfer_ms, 48);
    const calls = f.calls.length;
    f.input.client = new ApiClient({ transport: f.transport });
    const warm = (await f.run()).data;
    assert.deepEqual([warm.resumed, warm.attempts, warm.rate_limited, warm.wait_ms, f.calls.length], [12, 0, 0, 0, calls]);
    assert.deepEqual(warm.items.map(item => item.media_id), data.items.map(item => item.media_id));
  });
}

for (const mode of ["429", "503", "network", "nonretryable", "denied", "nonretryable 429"] as const) {
  test(`a video plan refusal is bounded once per batch and cleared on restart (${mode})`, async (t) => {
    const f = await videoBatch(t, 12);
    f.input.concurrency = 4;
    const dir = path.dirname(f.input.manifestPath);
    await writeManifest(dir, [...f.files, f.files[0]!, "poster-0.png"]);
    f.control.intercept = req => {
      if (req.path !== capsPath) return;
      if (mode === "network") throw networkError("Connection closed.");
      if (mode === "denied") return refused(403, "insufficient_access");
      if (mode === "nonretryable 429") return {
        status: 429, headers: { "retry-after": "7" }, body: { status: 429, code: "rate_limited", retryable: false },
      };
      if (mode === "nonretryable") return {
        status: 500, headers: {}, body: { status: 500, code: "internal_error", retryable: false },
      };
      return mode === "429" ? refused(429, "rate_limited") : refused(503, "dependency_unavailable");
    };
    const { data, exitCode } = await f.run();
    const terminal = mode.startsWith("nonretryable") || mode === "denied";
    const waits = terminal ? [] : mode === "network" ? [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000] : Array(7).fill(7000);
    assert.equal(exitCode, mode === "denied" ? ExitCode.Client : mode.endsWith("429") ? ExitCode.RateLimited : ExitCode.Server);
    assert.equal(f.calls.filter(req => req.path === capsPath).length, terminal ? 1 : 8);
    assert.deepEqual(f.sleeps, waits);
    assert.deepEqual([data.attempts, data.accepted, data.failed.length, f.puts.length], [1, 1, 13, 1]);
    assert.equal(data.rate_limited, mode === "429" ? 8 : mode === "nonretryable 429" ? 1 : 0);
    assert.equal(data.wait_ms, waits.reduce((total, ms) => total + ms, 0));
    assert.equal(data.items[0]?.source_filename, "poster-0.png");
    assert.equal(new Set(data.failed.map(item => item.problem.request_id)).size, 1);
    if (mode.endsWith("429") || mode === "503") assert.ok(data.failed.every(item => item.problem.retry_after_seconds === 7));
    // Same client and state file. Only an exhausted read belongs to the previous invocation.
    const start = f.calls.length;
    f.control.intercept = req => req.path === capsPath ? videoPlan : undefined;
    const next = (await f.run()).data;
    assert.deepEqual([next.accepted, next.resumed, next.failed.length, next.rate_limited, next.wait_ms], [12, 2, 0, 0, 0]);
    assert.equal(f.calls.slice(start).filter(req => req.path === capsPath).length, 1);
  });
}

for (const phase of ["commit", "poll"]) {
  for (const failures of [1, 2, 7, 8]) test(`${phase} refused ${failures} times retries only that step within the batch budget`, async (t) => {
    const f = await retryBatch(t);
    let remaining = failures;
    f.control.intercept = (req) => {
      if (req.path === "/api/media/uploads") {
        return f.backend.request(req).then((response) => ({
          ...response,
          body: { ...response.body as object, warnings: [{ code: "context_not_stored", message: "Context omitted." }] },
        }));
      }
      if (remaining > 0 && (phase === "commit" ? req.path.endsWith("/commit") : req.path.startsWith("/api/operations/"))) {
        remaining -= 1;
        return phase === "commit" ? refused(429, "rate_limited") : refused(503, "dependency_unavailable");
      }
    };
    const { data, exitCode, warnings } = await f.run();
    const exhausted = failures === 8;
    const attempts = Math.min(8, failures + 1);
    assert.equal(exitCode, exhausted ? (phase === "commit" ? ExitCode.RateLimited : ExitCode.Server) : ExitCode.Success);
    assert.deepEqual(f.puts, [7]);
    assert.equal(f.calls.filter((req) => req.path === "/api/media/uploads").length, 1);
    const commits = f.calls.filter((req) => req.path.endsWith("/commit"));
    assert.equal(commits.length, phase === "commit" ? attempts : 1);
    for (const commit of commits) {
      assert.equal(commit.path, "/api/media/uploads/upload_1/commit");
      assert.equal(commit.headers?.["idempotency-key"], deriveCommitIdempotencyKey(f.calls[0]!.headers!["idempotency-key"]!));
      assert.deepEqual(commit.body, commits[0]!.body);
    }
    assert.equal(f.calls.filter((req) => req.path === "/api/operations/op_1").length, phase === "poll" ? attempts : exhausted ? 0 : 1);
    assert.equal(data.attempts, attempts);
    assert.equal(data.rate_limited, phase === "commit" ? failures : 0);
    assert.equal(data.wait_ms, (attempts - 1) * 7000);
    assert.equal(data.transfer_ms, f.calls.length + f.puts.length);
    assert.deepEqual(f.sleeps, Array(attempts - 1).fill(7000));
    assert.equal(data.failed.length, exhausted ? 1 : 0);
    assert.equal(data.accepted, exhausted ? 0 : 1);
    assert.equal(data.resumed, 0);
    assert.deepEqual(warnings.map(({ code }) => code), exhausted ? [] : ["context_not_stored"]);
    const [record] = Object.values((await f.state()).items);
    if (exhausted) {
      assert.equal(data.failed[0]?.problem.retry_after_seconds, 7);
      assert.equal(record?.media_id, undefined);
    } else {
      assert.equal(record?.media_id, data.items[0]?.media_id);
      assert.equal(record?.revision, 1);
      assert.equal(record?.transferred, undefined);
    }
  });
}

test("declare, commit and poll share one eight-attempt budget", async (t) => {
  const f = await retryBatch(t);
  let declares = 0, commits = 0, polls = 0;
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads" && ++declares <= 2) return refused(429, "rate_limited");
    if (req.path.endsWith("/commit") && ++commits <= 2) return refused(503, "dependency_unavailable");
    if (req.path.startsWith("/api/operations/") && ++polls <= 4) return refused(429, "rate_limited");
  };
  const result = await f.run();
  assert.equal(result.exitCode, ExitCode.RateLimited);
  assert.deepEqual([declares, commits, polls, f.puts.length], [3, 3, 4, 1]);
  assert.deepEqual([result.data.attempts, result.data.rate_limited, result.data.wait_ms, result.data.transfer_ms], [8, 6, 49_000, 11]);
  assert.equal(f.sleeps.length, 7);
});

test("a storage wait crossing the declaration deadline checks the live owner before another reservation", async (t) => {
  const f = await retryBatch(t);
  let puts = 0;
  f.input.runtime.signedRawPut = async () => ++puts === 1
    ? { status: 429, retryAfterSeconds: 86_400 } : { status: 200 };
  const { data } = await f.run();
  assert.deepEqual(f.sleeps, [86_400_000]);
  assert.deepEqual(f.calls.map(req => req.path), ["/api/media/uploads", "/api/operations/op_1"]);
  assert.equal(data.failed[0]?.problem.code, "usage_error");
  assert.equal(puts, 1);
  assert.equal((await f.state()).items[savedMedia().sha256]?.operation_id, "op_1");
});

/** A confirmed PUT with a queued owner, still valid for one second at its first read. */
async function nearExpiryVideo(t: TestContext) {
  const f = await videoBatch(t);
  let session: TransportResponse | undefined;
  f.control.intercept = req => {
    if (req.path === capsPath) return videoPlan;
    if (req.path === "/api/media/uploads") return f.backend.request(req).then(answer => session = answer);
    if (req.path.endsWith("/commit")) return refused(403, "insufficient_access");
  };
  assert.equal((await f.run()).exitCode, ExitCode.Client);
  const state = await f.state();
  const [record] = Object.values(state.items);
  assert.ok(record?.transferred);
  assert.ok(session);
  const owner = (session.body as { operation: Operation }).operation;
  const expiry = Date.parse(owner.created_at) + 86_400_000;
  f.advance(expiry - f.input.runtime.now().getTime() - 1001);
  f.input.client = new ApiClient({ transport: f.transport, token: TOKEN });
  const start = f.calls.length;
  return { ...f, session, owner, record, stateBefore: state, restartCalls: () => f.calls.slice(start) };
}

for (const mode of ["before", "boundary", "held", "committed", "swept", "rate limit", "network"] as const) {
  test(`a pending video rechecks declaration expiry after preparation (${mode})`, async (t) => {
    const f = await nearExpiryVideo(t);
    let caps = 0;
    let reads = 0;
    f.control.intercept = req => {
      if (req.path === capsPath) {
        if (++caps === 1) {
          if (mode === "rate limit") return refused(429, "rate_limited");
          if (mode === "network") throw networkError("Connection closed.");
          f.advance(mode === "before" ? 998 : mode === "boundary" ? 999 : 1999);
        }
        return videoPlan;
      }
      if (req.path === "/api/operations/op_1" && ++reads === 2) {
        if (mode === "committed") return {
          status: 200, headers: {}, body: { ...f.owner, state: "succeeded", result: { media_id: savedMedia().id, revision: 2 } },
        };
        if (mode === "swept") return { status: 200, headers: {}, body: { ...f.owner, state: "failed" } };
      }
      if (req.path === "/api/media") return listPage(req, [], 1);
      if (req.path === "/api/media/uploads" && mode === "before") return f.session;
    };
    const { data } = await f.run();
    const declarations = f.restartCalls().filter(req => req.path === "/api/media/uploads");
    assert.deepEqual(f.sleeps, mode === "rate limit" ? [7000] : mode === "network" ? [1000] : []);
    assert.equal(data.rate_limited, mode === "rate limit" ? 1 : 0);
    assert.equal(data.wait_ms, f.sleeps[0] ?? 0);
    assert.equal(f.puts.length, mode === "swept" ? 2 : 1);
    if (mode === "swept" || mode === "before") {
      assert.equal(data.accepted, 1);
      assert.equal(declarations.length, 1);
      assert.equal(declarations[0]?.headers?.["idempotency-key"] === f.record.idempotency_key, mode === "before");
      assert.equal(Object.values((await f.state()).items)[0]?.operation_id, mode === "before" ? "op_1" : "op_2");
    } else {
      assert.equal(declarations.length, 0);
      assert.equal(reads, 2);
      assert.equal(data.transfer_ms, 2, "preparation and its shared backoff are outside transfer time");
      if (mode === "committed") {
        assert.equal(data.items[0]?.media_id, savedMedia().id);
        assert.equal(data.items[0]?.revision, 2);
      } else {
        assert.equal(data.failed[0]?.problem.code, "usage_error");
        assert.deepEqual(await f.state(), f.stateBefore);
      }
    }
  });
}

for (const mode of ["renewal", "network", "throttle", "late reply", "another commit"] as const) {
  test(`a declaration crossing expiry cannot replace the pending owner during ${mode}`, async (t) => {
    const f = await nearExpiryVideo(t);
    if (mode === "renewal") f.input.client = new ApiClient({
      transport: f.transport, token: TOKEN, auth: {
        renewRejected: async () => { f.advance(2000); return "renewed"; },
      },
    });
    let declares = 0;
    f.control.intercept = req => {
      if (req.path === capsPath) return videoPlan;
      if (req.path !== "/api/media/uploads" || ++declares !== 1) return;
      assert.equal("beforeSend" in req, false);
      if (mode === "renewal") return { ...refused(401, "unauthorized"), headers: { "www-authenticate": 'Bearer error="invalid_token"' } };
      if (mode === "network") throw networkError("Connection closed.");
      if (mode === "throttle") return refused(429, "rate_limited");
      f.advance(2000);
      if (mode === "another commit") return f.backend.request(req).then(answer => ({
        ...answer, body: { ...answer.body as object, operation: { ...f.owner, id: "op_2", stage: "commit_requested" } },
      }));
    };
    const { data } = await f.run();
    assert.deepEqual([declares, f.puts.length, data.accepted, data.failed.length], [1, 1, 0, 1]);
    assert.ok(!f.restartCalls().some(req => req.path.endsWith("/commit")));
    assert.equal(data.failed[0]?.problem.code, mode === "late reply" || mode === "another commit" ? "idempotency_mismatch" : "usage_error");
    assert.deepEqual(f.sleeps, mode === "network" ? [1000] : mode === "throttle" ? [7000] : []);
    assert.deepEqual(await f.state(), f.stateBefore);
  });
}

test("a credential renewed one millisecond before expiry still replays the confirmed transfer", async (t) => {
  const f = await nearExpiryVideo(t);
  f.input.client = new ApiClient({
    transport: f.transport, token: TOKEN, auth: { renewRejected: async () => { f.advance(997); return "renewed"; } },
  });
  const keys: (string | undefined)[] = [];
  f.control.intercept = req => {
    if (req.path === capsPath) return videoPlan;
    if (req.path !== "/api/media/uploads") return;
    keys.push(req.headers?.["idempotency-key"]);
    return keys.length === 1 ? refused(401, "unauthorized") : f.session;
  };
  const { data } = await f.run();
  assert.deepEqual(keys, [f.record.idempotency_key, f.record.idempotency_key]);
  assert.deepEqual([data.accepted, f.puts.length, f.sleeps.length], [1, 1, 0]);
});

for (const phase of ["commit", "poll"]) {
  test(`a ${phase} wait beyond declaration expiry keeps the same session`, async (t) => {
    const f = await retryBatch(t);
    let calls = 0;
    f.control.intercept = req => {
      if (!(phase === "commit" ? req.path.endsWith("/commit") : req.path.startsWith("/api/operations/"))) return;
      if (++calls > 1) return;
      const answer = refused(429, "rate_limited");
      answer.headers["retry-after"] = "86400";
      return answer;
    };
    const { data } = await f.run();
    assert.deepEqual(f.sleeps, [86_400_000]);
    assert.deepEqual([data.accepted, data.attempts, data.rate_limited, calls, f.puts.length], [1, 2, 1, 2, 1]);
    assert.equal(f.calls.filter(req => req.path === "/api/media/uploads").length, 1);
  });
}

test("missing owner recovery cannot restart an exhausted video plan read", async (t) => {
  const f = await nearExpiryVideo(t);
  f.control.intercept = req => req.path === capsPath ? refused(429, "rate_limited") : refused(404, "not_found");
  const { data } = await f.run();
  assert.deepEqual(f.restartCalls().map(r => r.path), ["/api/operations/op_1", ...Array(8).fill(capsPath)]);
  assert.deepEqual([data.attempts, data.rate_limited, data.wait_ms, data.transfer_ms, data.failed.length], [1, 8, 49_000, 1, 1]);
  assert.deepEqual(await f.state(), f.stateBefore);
});

test("a lost declaration reply cannot replay its key after 24 hours", async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = req => {
    if (req.path !== "/api/media/uploads") return undefined;
    // No owner ID reached the caller before the network outage.
    f.advance(86_399_000);
    throw networkError("Connection closed.");
  };
  const { data } = await f.run();
  assert.deepEqual(f.sleeps, [1000]);
  assert.deepEqual(f.calls.map(req => req.path), ["/api/media/uploads"]);
  assert.equal(data.failed[0]?.problem.code, "transport_error");
  assert.equal(data.attempts, 1);
  assert.equal(f.puts.length, 0);
});

test("unconfirmed storage bytes still retry the PUT and renew the session under the original key", async (t) => {
  const f = await retryBatch(t);
  let puts = 0;
  f.input.runtime.signedRawPut = async () => ({ status: ++puts <= 4 ? 503 : 200 });
  const { data, exitCode } = await f.run();
  assert.equal(exitCode, ExitCode.Success);
  assert.deepEqual([puts, data.attempts, data.accepted, data.wait_ms], [5, 2, 1, 1000]);
  assert.equal(f.sleeps.length, 4, "three storage waits and one batch wait");
  const keys = f.calls.filter((req) => req.path === "/api/media/uploads").map((req) => req.headers?.["idempotency-key"]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(f.calls.some((req) => req.path.endsWith("/cancel")), false);
  assert.deepEqual(f.calls.filter((req) => req.path.endsWith("/commit")).map((req) => req.path), ["/api/media/uploads/upload_2/commit"]);
});

for (const [status, errorCode, attempts, puts] of [
  [400, "BadDigest", 1, 1], [413, undefined, 1, 1], [403, "AccessDenied", 1, 1],
  [403, undefined, 2, 2], [403, "ExpiredRequest", 2, 2], [400, "ExpiredToken", 2, 2],
  [429, undefined, 2, 2], [503, undefined, 2, 8], [408, undefined, 2, 8],
] as const) {
  test(`storage retry budget for ${status} ${errorCode ?? "without a code"}`, async (t) => {
    const f = await retryBatch(t);
    let offered = 0;
    f.input.runtime.signedRawPut = async () => {
      offered++;
      return { status, errorCode, ...(status === 429 ? { retryAfterSeconds: 13 } : {}) };
    };
    const { data, exitCode } = await f.run();
    assert.deepEqual([data.accepted, data.attempts, offered], [0, attempts, puts]);
    // Storage's own status sets the batch exit, as an API refusal's does.
    assert.equal(data.failed[0]?.problem.status, status);
    assert.equal(exitCode, status === 429 ? ExitCode.RateLimited : status >= 500 ? ExitCode.Server : ExitCode.Client);
    assert.equal(f.calls.length, attempts);
    assert.equal(new Set(f.calls.map((call) => call.headers?.["idempotency-key"])).size, 1);
    assert.equal(f.sleeps.length, puts - 1);
    if (status === 429) {
      assert.deepEqual(f.sleeps, [13_000]);
      assert.deepEqual([data.rate_limited, data.wait_ms, data.failed[0]?.problem.retry_after_seconds], [2, 13_000, 13]);
    }
  });
}

test("storage renewal gets a new session after a single refusal and still commits once", async (t) => {
  const f = await retryBatch(t);
  let attempts = 0;
  f.input.runtime.signedRawPut = async () => ({ status: ++attempts === 1 ? 403 : 200 });
  const { data } = await f.run();
  assert.deepEqual([attempts, data.accepted, data.failed.length], [2, 1, 0]);
  assert.deepEqual(f.calls.map((r) => r.path), [
    "/api/media/uploads", "/api/media/uploads", "/api/media/uploads/upload_2/commit", "/api/operations/op_2",
  ]);
});

test("storage retry on an explicit single upload key keeps the same URL and honors the wait", async (t) => {
  const f = await retryBatch(t);
  let attempts = 0;
  const sessions = new Set<string>();
  f.input.runtime.signedRawPut = async input => {
    sessions.add(input.url);
    return ++attempts === 1 ? { status: 429, retryAfterSeconds: 9 } : { status: 200 };
  };
  await uploadMediaFile({
    runtime: f.input.runtime, client: f.input.client, sourcePath: path.join(path.dirname(f.input.manifestPath), "poster-0.png"),
    reporter: f.input.reporter, noTranscode: true, transcodeOptions: DEFAULT_TRANSCODE,
    noWait: true, resumable: true, idempotencyKey: "explicit-key",
  });
  assert.deepEqual([attempts, sessions.size], [2, 1]);
  assert.deepEqual(f.sleeps, [9000]);
  assert.equal(f.calls.filter(req => req.path === "/api/media/uploads").length, 1);
});

test("an already processing declaration confirms the commit action without another PUT", async (t) => {
  const f = await retryBatch(t);
  const op = { id: "op_1", kind: "media.upload", stage: "commit_requested", state: "running" };
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads") return f.backend.request(req).then((answer) => ({
      ...answer, body: { ...answer.body as object, operation: op },
    }));
    if (req.path === "/api/operations/op_1") return {
      status: 200, headers: {}, body: { ...op, state: "succeeded", result: { media_id: "med_ready" } },
    };
  };
  const result = await f.run();
  assert.deepEqual([result.exitCode, result.data.accepted, f.puts.length], [ExitCode.Success, 1, 0]);
  assert.deepEqual(f.calls.map((req) => req.path), ["/api/media/uploads", "/api/media/uploads/upload_1/commit", "/api/operations/op_1"]);
});

test("an explicit key reused after a replacement cannot turn it into a new upload", async (t) => {
  const f = await retryBatch(t);
  const input = {
    runtime: f.input.runtime, client: f.input.client, sourcePath: path.join(path.dirname(f.input.manifestPath), "poster-0.png"),
    reporter: f.input.reporter, noTranscode: true, transcodeOptions: DEFAULT_TRANSCODE,
    noWait: true, resumable: true, idempotencyKey: "same-declare-key",
  };
  const op = { id: "op_1", kind: "media.upload", stage: "commit_requested", state: "queued" };
  let session: TransportResponse | undefined;
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads") {
      if (!session) return f.backend.request(req).then((answer) => session = answer);
      return { ...session, body: { ...session.body as object, operation: op } };
    }
    if (req.path === "/api/media") return { status: 200, headers: {}, body: { items: [] } };
    if (req.path.endsWith("/replace")) return { status: 202, headers: {}, body: op };
    if (req.path.endsWith("/commit")) return refused(409, "resource_conflict", "This upload's commit was already requested.");
  };
  const replace = { ...input, replace: { mediaId: "med_existing" } };
  await uploadMediaFile(replace);
  await uploadMediaFile(replace);
  const replacements = f.calls.filter((req) => req.path.endsWith("/replace"));
  assert.equal(replacements.length, 2);
  assert.equal(replacements[0]?.headers?.["idempotency-key"], replacements[1]?.headers?.["idempotency-key"]);
  await assert.rejects(uploadMediaFile(input), /commit was already requested/);
  assert.equal(f.puts.length, 1);
  assert.equal(f.calls.at(-1)?.headers?.["idempotency-key"], deriveCommitIdempotencyKey(input.idempotencyKey));
});

test("terminal commit refusal stops immediately but keeps the confirmed PUT for authorized replay", async (t) => {
  const f = await retryBatch(t);
  let session: TransportResponse | undefined;
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads") return f.backend.request(req).then(answer => session = answer);
    if (req.path.endsWith("/commit")) return {
      status: 500, headers: { "content-type": "application/problem+json" },
      body: { status: 500, code: "internal_error", title: "Commit failed", retryable: false },
    };
  };
  const first = await f.run();
  assert.equal(first.exitCode, ExitCode.Server);
  assert.equal(first.data.attempts, 1);
  assert.deepEqual(f.sleeps, []);
  assert.ok(session);
  assert.match(Object.values((await f.state()).items)[0]?.transferred ?? "", /^[a-f0-9]{64}$/);
  f.control.intercept = req => req.path === "/api/media/uploads" ? session : undefined;
  assert.equal((await f.run()).data.accepted, 1);
  assert.equal(f.puts.length, 1);
  assert.equal(f.calls.filter(r => r.path === "/api/media/uploads").length, 2);
});

for (const replay of ["same", "different session", "different context", "denied"]) {
  test(`interrupted commit resumes only an identical authorized declaration (${replay})`, async (t) => {
    const f = await retryBatch(t);
    let session: TransportResponse | undefined;
    f.control.intercept = (req) => {
      if (req.path === "/api/media/uploads") return f.backend.request(req).then((answer) => session = answer);
      if (req.path.endsWith("/commit")) return refused(429, "rate_limited");
    };
    const sleep = f.input.runtime.sleep;
    f.input.runtime.sleep = async () => { throw new Error("interrupted"); };
    await assert.rejects(f.run(), /interrupted/);
    const [record] = Object.values((await f.state()).items);
    assert.match(record?.transferred ?? "", /^[a-f0-9]{64}$/);
    assert.doesNotMatch(await readFile(f.input.statePath, "utf8"), /storage\.example|content-type|Lobby slides|upload_url/);
    assert.ok(session);
    f.input.runtime.sleep = sleep;
    if (replay === "different context") f.input.context = "Different request.";
    f.control.intercept = (req) => {
      if (req.path !== "/api/media/uploads") return;
      if (replay === "denied") return refused(403, "insufficient_access");
      if (replay !== "different session") return session;
    };
    const result = await f.run();
    if (replay === "different context") {
      assert.equal(result.data.failed[0]?.problem.code, "idempotency_mismatch");
      assert.equal(result.data.accepted, 0);
      assert.deepEqual(Object.values((await f.state()).items), [record]);
      assert.equal(f.puts.length, 1);
      assert.equal(f.calls.filter((req) => req.path.endsWith("/commit")).length, 1);
      return;
    }
    assert.equal(result.exitCode, replay === "denied" ? ExitCode.Client : ExitCode.Success);
    assert.equal(result.data.accepted, replay === "denied" ? 0 : 1);
    const keys = f.calls.filter((req) => req.path === "/api/media/uploads").map((req) => req.headers?.["idempotency-key"]);
    assert.deepEqual(keys, [record?.idempotency_key, record?.idempotency_key]);
    assert.equal(f.puts.length, replay === "same" || replay === "denied" ? 1 : 2);
    const commits = f.calls.filter((req) => req.path.endsWith("/commit"));
    assert.equal(commits.length, replay === "denied" ? 1 : 2);
    if (replay === "same") assert.equal(commits[0]?.headers?.["idempotency-key"], commits[1]?.headers?.["idempotency-key"]);
    if (replay === "different session") assert.equal(commits[1]?.path, "/api/media/uploads/upload_2/commit");
  });
}

for (const change of ["none", "folder", "context", "tag", "filename", "completed in old folder", "stale fingerprint"]) {
  test(`restart after commit checks the saved declaration (${change})`, async (t) => {
    const f = await retryBatch(t);
    f.input.folderId = "mfd_A";
    f.input.defaultTag = "old";
    // Leave just the pre-PUT checkpoint, as if interrupted before the first poll.
    f.control.intercept = (req) => req.path.startsWith("/api/operations/") ? refused(403, "insufficient_access") : undefined;
    assert.equal((await f.run()).exitCode, ExitCode.Client);
    const state = await f.state();
    const [record] = Object.values(state.items);
    assert.equal(record?.operation_id, "op_1");
    assert.match(record.declaration_sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.equal(record.transferred, undefined);
    const start = f.calls.length;
    if (change === "stale fingerprint") {
      record.declaration_sha256 = "0".repeat(64);
      await writeUploadBatchStateAtomic(f.input.statePath, state, f.input.runtime.fs, 1);
    }
    if (change === "folder" || change === "completed in old folder") f.input.folderId = "mfd_B";
    if (change === "tag") f.input.defaultTag = "new";
    if (change === "context") f.input.context = "Another purpose.";
    if (change === "filename") {
      const dir = path.dirname(f.input.manifestPath);
      await writeManifest(dir, [await writePng(dir, "another.png", "bytes-0")]);
    }
    let reads = 0;
    f.control.intercept = (req) => {
      // The original key may have expired and been reused for another completed upload.
      if (req.path === "/api/media/uploads") return refused(409, "resource_conflict", "This upload already finished.");
      if (req.path === "/api/operations/op_1" && ++reads === 1 && change !== "completed in old folder") {
        return { status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", stage: "commit_requested", state: "running" } };
      }
    };
    const { data } = await f.run();
    const replay = f.calls.slice(start);
    assert.equal(f.puts.length, 1);
    if (change === "none") {
      assert.deepEqual(replay.map((call) => call.path), ["/api/operations/op_1", "/api/operations/op_1"]);
      assert.equal(data.accepted, 1);
      assert.equal(Object.values((await f.state()).items)[0]?.declaration_sha256, undefined);
    } else {
      assert.deepEqual(replay, []);
      assert.equal(data.failed[0]?.problem.code, "idempotency_mismatch");
      assert.equal(data.accepted, 0);
    }
  });
}

for (const mode of ["succeeded", "processing", "denied", "accepted", "missing", "legacy", "edited", "changed input"] as const) {
  test(`pending video recovery consults the bound operation before preparation (${mode})`, async (t) => {
    const f = await retryBatch(t);
    const dir = path.dirname(f.input.manifestPath);
    const file = path.join(dir, "clip.mp4");
    const source = Buffer.alloc(512 * 1024 + 19, 7);
    source.write("ftypisom", 4);
    source.fill(5, 256 * 1024);
    await writeFile(file, source);
    await writeManifest(dir, [file]);
    f.control.intercept = (req) => {
      if (req.path === "/api/project/capabilities") return { status: 200, headers: {}, body: { media_video_bytes: source.length } };
      if (req.path.startsWith("/api/operations/")) return refused(403, "insufficient_access");
    };
    assert.equal((await f.run()).exitCode, ExitCode.Client);
    const state = await f.state();
    const [record] = Object.values(state.items);
    assert.ok(record?.declaration_sha256);
    assert.equal(state.items[createHash("sha256").update(source).digest("hex")], record);
    assert.doesNotMatch(JSON.stringify(state), /clip\.mp4|Lobby slides|storage\.example/);
    if (mode === "legacy" || mode === "edited") {
      if (mode === "legacy") delete record.pending_hash;
      else record.operation_id = "op_other";
      await writeUploadBatchStateAtomic(f.input.statePath, state, f.input.runtime.fs, 1);
    }
    if (mode === "changed input") {
      source[1000] = 0;
      await writeFile(file, source);
    }
    const start = f.calls.length;
    f.input.client = new ApiClient({ transport: f.transport });
    let reads = 0;
    f.control.intercept = (req) => {
      if (req.path === "/api/project/capabilities") return { status: 200, headers: {}, body: { media_video_bytes: source.length - 1 } };
      if (req.path.startsWith("/api/operations/")) {
        reads++;
        if (mode === "denied") return refused(403, "insufficient_access");
        if (mode === "missing") return refused(404, "not_found");
        if (mode === "accepted" || (mode === "processing" && reads === 1)) return {
          status: 200, headers: {}, body: {
            id: "op_1", kind: "media.upload", state: "queued", created_at: f.input.runtime.now().toISOString(),
            stage: mode === "accepted" ? "accepted" : "commit_requested",
          },
        };
      }
    };
    const { data } = await f.run();
    const paths = f.calls.slice(start).map(({ path }) => path);
    const op = "/api/operations/op_1", caps = "/api/project/capabilities";
    assert.equal(f.puts.length, 1);
    if (mode === "succeeded" || mode === "processing") {
      assert.equal(data.accepted, 1);
      assert.deepEqual(paths, mode === "succeeded" ? [op] : [op, op]);
    } else {
      assert.deepEqual(await f.state(), state);
      assert.equal(data.failed[0]?.problem.code, mode === "denied" ? "insufficient_access" : mode === "edited" ? "idempotency_mismatch" : "usage_error");
      assert.deepEqual(paths, mode === "denied" ? [op] : mode === "edited" ? [] : mode === "legacy" || mode === "changed input" ? [caps] : [op, caps]);
    }
  });
}

test("restart after commit refuses a video prepared with a different codec", {
  skip: process.env.SCREENRIG_TEST_FFMPEG !== "1" && "set SCREENRIG_TEST_FFMPEG=1 with libx264 and libx265 installed",
  timeout: 60_000,
}, async (t) => {
  const f = await retryBatch(t);
  const dir = path.dirname(f.input.manifestPath);
  const file = path.join(dir, "clip.mp4");
  const run = spawnRunProcess();
  const source = await run({
    command: process.env.SCREENRIG_FFMPEG || "ffmpeg", timeoutMs: 15_000,
    args: ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24", "-frames:v", "12", "-c:v", "libx264", "-nostdin", file],
  });
  assert.equal(source.code, 0, source.spawnError ?? source.stderrTail);
  await writeManifest(dir, [file]);
  f.input.runtime.runProcess = run;
  f.input.noTranscode = false;
  let restarted = false;
  let reads = 0;
  f.control.intercept = (req) => {
    if (req.path === "/api/project/capabilities") return { status: 200, headers: {}, body: { media_video_bytes: 500_000_000 } };
    if (req.path === "/api/media/uploads" && restarted) return refused(409, "idempotency_mismatch");
    if (req.path === "/api/operations/op_1") {
      if (!restarted) return refused(403, "insufficient_access");
      if (++reads > 1) return refused(403, "insufficient_access");
      return { status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", stage: "commit_requested", state: "queued" } };
    }
  };
  assert.equal((await f.run()).data.failed[0]?.problem.code, "insufficient_access");
  restarted = true;
  f.input.transcodeOptions = { ...DEFAULT_TRANSCODE, codec: "hevc" };
  assert.equal((await f.run()).data.failed[0]?.problem.code, "idempotency_mismatch");
  const declarations = f.calls.filter((call) => call.path === "/api/media/uploads");
  assert.equal(declarations.length, 1);
  assert.equal(reads, 0);
  assert.equal(f.puts.length, 1);
  f.input.transcodeOptions = DEFAULT_TRANSCODE;
  f.input.client = new ApiClient({ transport: f.transport });
  let preparations = 0;
  f.input.runtime.runProcess = async () => { preparations++; throw new Error("unexpected preparation"); };
  f.control.intercept = undefined;
  const start = f.calls.length;
  assert.equal((await f.run()).data.accepted, 1);
  assert.deepEqual(f.calls.slice(start).map(req => req.path), ["/api/operations/op_1"]);
  assert.deepEqual([preparations, f.puts.length], [0, 1]);
});

for (const denied of [false, true]) {
  test(`identical batch sources share the confirmed upload outcome (denied=${denied})`, async (t) => {
    const f = await retryBatch(t, 2);
    const dir = path.dirname(f.input.manifestPath);
    await writePng(dir, "poster-1.png", "bytes-0");
    await writeManifest(dir, ["poster-0.png", "poster-1.png", "poster-0.png"]);
    if (denied) f.control.intercept = () => refused(403, "insufficient_access");
    const { data } = await f.run();
    assert.equal(f.calls.filter((call) => call.path === "/api/media/uploads").length, 1);
    assert.equal(f.puts.length, denied ? 0 : 1);
    assert.deepEqual([data.accepted, data.resumed, data.failed.length], denied ? [0, 0, 3] : [1, 2, 0]);
    if (denied) {
      assert.deepEqual(data.items, []);
      assert.deepEqual(data.failed.map((item) => item.path), ["./poster-0.png", "./poster-1.png", "./poster-0.png"]);
      assert.ok(data.failed.every((item) => item.problem.code === "insufficient_access"));
    } else {
      assert.deepEqual(data.items.map((item) => item.outcome), ["accepted", "resumed", "resumed"]);
      assert.deepEqual(data.items.map((item) => item.source_filename), ["poster-0.png", "poster-1.png", "poster-0.png"]);
      assert.ok(data.items[0]?.media_id);
      assert.ok(data.items.every((item) => item.media_id === data.items[0]?.media_id && item.revision === 1));
      const calls = f.calls.length;
      assert.equal((await f.run()).data.resumed, 3);
      assert.equal(f.calls.length, calls);
    }
  });
}

for (const change of ["context", "folder", "tag", "filename", "content type", "transcode", "media id"]) {
  test(`completed checkpoint refuses changed ${change} and preserves the original result`, async (t) => {
    const f = await retryBatch(t);
    const { data } = await f.run();
    assert.equal(data.accepted, 1);
    const calls = f.calls.length;
    const original = await f.state();
    const dir = path.dirname(f.input.manifestPath);
    assert.match(Object.values(original.items)[0]!.request_hash ?? "", /^[\w-]{43}$/);
    assert.doesNotMatch(JSON.stringify(original), /Lobby slides|storage\.example|upload_url/);
    if (change === "context") f.input.context = "Other context.";
    if (change === "folder") f.input.folderId = "mfd_B";
    if (change === "tag") f.input.defaultTag = "new";
    if (change === "transcode") f.input.noTranscode = false;
    if (change === "filename") await writeManifest(dir, [await writePng(dir, "renamed.png", "bytes-0")]);
    if (change === "content type") {
      await writeFile(f.input.manifestPath, JSON.stringify({ items: [{ path: "poster-0.png", content_type: "image/jpeg" }] }));
    }
    if (change === "media id") {
      const edited = await f.state();
      Object.values(edited.items)[0]!.media_id = "med_OTHERAAAAAAAAAAAAAAAAAAAA";
      await writeUploadBatchStateAtomic(f.input.statePath, edited, f.input.runtime.fs, 1);
    }
    const before = await f.state();
    const result = await f.run();
    assert.equal(result.data.failed[0]?.problem.code, "idempotency_mismatch");
    assert.deepEqual(result.data.items, []);
    assert.deepEqual(await f.state(), before);
    assert.equal(f.calls.length, calls);
    assert.equal(f.puts.length, 1);
  });
}

function savedMedia() {
  return {
    id: "med_READYAAAAAAAAAAAAAAAAAAAA", operation_id: "op_1", state: "ready", revision: 5,
    sha256: createHash("sha256").update("bytes-0").digest("hex"), bytes: 7,
    source_filename: "poster-0.png", content_type: "image/png", context: { text: "Lobby slides." },
  };
}

for (const mode of ["held", "failed", "failed denied", "committing", "legacy commit", "legacy wrong file"] as const) {
  test(`expired declaration never reserves twice while its upload is active (${mode})`, async (t) => {
    const f = await retryBatch(t);
    f.control.intercept = req => req.path.endsWith("/commit") ? refused(403, "insufficient_access") : undefined;
    assert.equal((await f.run()).exitCode, ExitCode.Client);
    const media = savedMedia();
    const old = await f.state();
    if (mode.startsWith("legacy")) {
      old.items[media.sha256] = { operation_id: media.operation_id, idempotency_key: deriveBatchIdempotencyKey(media.sha256) };
      await writeUploadBatchStateAtomic(f.input.statePath, old, f.input.runtime.fs, 1);
    }
    const start = f.calls.length;
    const created = new Date(f.input.runtime.now().getTime() - 86_400_000).toISOString();
    let reads = 0;
    f.control.intercept = req => {
      if (req.path === "/api/operations/op_1") {
        const owner = { id: "op_1", kind: "media.upload", created_at: created };
        const body = ++reads === 1
          ? { ...owner, state: mode.startsWith("failed") ? "failed" : "queued", stage: mode === "held" ? "accepted" : "commit_requested" }
          : { ...owner, state: "succeeded", result: { media_id: media.id } };
        return { status: 200, headers: {}, body };
      }
      if (req.path === `/api/media/${media.id}`) return {
        status: 200, headers: {}, body: mode === "legacy wrong file" ? { ...media, operation_id: "op_other" } : media,
      };
      if (req.path === "/api/media") return mode === "failed denied" ? refused(403, "insufficient_access") : listPage(req, [], 1);
    };
    const { data } = await f.run();
    assert.equal(f.calls.slice(start).filter(req => req.path === "/api/media/uploads").length, mode === "failed" ? 1 : 0);
    assert.equal(f.calls.slice(start).filter(req => req.path === "/api/media").length, mode.startsWith("failed") ? 1 : 0);
    assert.equal(f.puts.length, mode === "failed" ? 2 : 1);
    if (mode === "held" || mode === "legacy wrong file" || mode === "failed denied") {
      assert.equal(data.failed[0]?.problem.code, mode === "held" ? "usage_error" : mode === "failed denied" ? "insufficient_access" : "idempotency_mismatch");
      assert.deepEqual(await f.state(), old);
    } else {
      assert.equal(data.accepted, 1);
      assert.equal((await f.state()).items[media.sha256]?.operation_id, mode === "failed" ? "op_2" : media.operation_id);
    }
  });
}

for (const mode of ["present", "other owner", "moved", "gone", "denied", "retry"] as const) {
  test(`reaped upload operation checks the saved owner before declaring again (${mode})`, async (t) => {
    const f = await retryBatch(t);
    // Lose the final poll. On restart the declaration key and operation
    // have both expired, but a successful transfer may still be in media.
    f.control.intercept = req => req.path === "/api/operations/op_1" ? refused(403, "insufficient_access") : undefined;
    assert.equal((await f.run()).data.failed.length, 1);
    const before = await f.state();
    const media = savedMedia();
    assert.equal(before.items[media.sha256]?.operation_id, media.operation_id);
    const start = f.calls.length;
    f.input.client = new ApiClient({ transport: f.transport, token: TOKEN });
    let pages = 0;
    f.control.intercept = req => {
      if (req.path === "/api/operations/op_1") return refused(404, "not_found");
      if (req.path === "/api/media") {
        pages++;
        if (mode === "denied") return refused(403, "insufficient_access");
        if (mode === "retry" && pages === 2) return refused(503, "unavailable");
        const row = mode === "other owner" ? { ...media, operation_id: "op_other" } : media;
        return listPage(req, mode === "gone" ? [] : [recoveryRows(2)[1], row], 1);
      }
      if (req.path === `/api/media/${media.id}`) return {
        status: 200, headers: {}, body: mode === "moved" ? { ...media, folder_id: "fld_moved" } : media,
      };
    };
    const { data } = await f.run();
    const calls = f.calls.slice(start);
    assert.equal(calls.filter(req => req.path === "/api/operations/op_1").length, 1);
    assert.equal(pages, mode === "gone" || mode === "denied" ? 1 : mode === "retry" ? 3 : 2);
    assert.equal(calls.filter(req => req.path === "/api/media/uploads").length, mode === "gone" ? 1 : 0);
    assert.equal(f.puts.length, mode === "gone" ? 2 : 1);
    if (mode === "gone") {
      assert.equal(data.accepted, 1);
      assert.equal((await f.state()).items[media.sha256]?.operation_id, "op_2");
    } else if (mode === "present" || mode === "retry") {
      assert.equal(data.items[0]?.media_id, media.id);
      assert.equal((await f.state()).items[media.sha256]?.operation_id, media.operation_id);
    } else {
      assert.equal(data.failed[0]?.problem.code, mode === "denied" ? "insufficient_access" : "idempotency_mismatch");
      assert.deepEqual(await f.state(), before);
    }
  });
}

for (const shape of ["pending", "list"]) {
  for (const match of ["yes", "context", "folder", "denied", "missing context"]) {
    test(`unbound ${shape} recovery verifies the actual media once (${match})`, async (t) => {
      const f = await retryBatch(t);
      const media = savedMedia();
      const record = { operation_id: media.operation_id, idempotency_key: deriveBatchIdempotencyKey(media.sha256) };
      if (shape !== "list") await writeUploadBatchStateAtomic(f.input.statePath, {
        api_url: API_URL, project_id: PROJECT_ID, items: { [media.sha256]: record },
      }, f.input.runtime.fs, 1);
      let reads = 0;
      f.control.intercept = (req) => {
        if (req.path === "/api/operations/op_1") return {
          status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", state: "succeeded", result: { media_id: media.id } },
        };
        if (req.path === "/api/media/uploads") return refused(409, "resource_conflict", "This upload already finished.");
        if (req.path === "/api/media") return { status: 200, headers: {}, body: { items: [{ ...media, context: undefined }] } };
        if (req.path === `/api/media/${media.id}`) {
          if (++reads === 1) return refused(429, "rate_limited");
          if (match === "denied") return refused(403, "insufficient_access");
          const context = match === "missing context" ? undefined : match === "context" ? { text: "Old context." } : media.context;
          return { status: 200, headers: {}, body: {
            ...media, context, folder_id: match === "folder" ? "mfd_other" : undefined,
            upload_source: { ...media }, sha256: "a".repeat(64), bytes: 1,
          } };
        }
      };
      const { data } = await f.run();
      assert.equal(reads, 2);
      assert.deepEqual(f.sleeps, [7000]);
      assert.equal(f.calls.filter((r) => r.path === "/api/media/uploads").length, shape === "list" ? 1 : 0);
      assert.equal(f.calls.filter((r) => r.path === "/api/media").length, shape === "list" ? 1 : 0);
      assert.equal(f.puts.length, 0);
      if (match === "yes") {
        assert.equal(data.items[0]?.media_id, media.id);
        assert.equal(data.items[0]?.outcome, "accepted");
        const calls = f.calls.length;
        assert.equal((await f.run()).data.resumed, 1);
        assert.equal(f.calls.length, calls);
      } else {
        assert.equal(data.failed[0]?.problem.code, match === "denied" ? "insufficient_access" : "idempotency_mismatch");
        assert.equal(data.items.length, 0);
        assert.deepEqual((await f.state()).items[media.sha256], shape === "list" ? undefined : record);
      }
    });
  }
}

for (const since of ["unchanged", "moved", "tagged"] as const) {
  test(`a completed receipt from a released CLI resumes without preparing or reading its media (${since})`, async (t) => {
    const f = await retryBatch(t, 2);
    const dir = path.dirname(f.input.manifestPath);
    await writeManifest(dir, [
      path.join(dir, "poster-0.png"), path.join(dir, "poster-1.png"), await writePng(dir, "copy-0.png", "bytes-0"),
    ]);
    // A released CLI wrote these receipts: no request_hash, pretty-printed.
    const ids = ["med_DONEAAAAAAAAAAAAAAAAAAAA0", "med_DONEAAAAAAAAAAAAAAAAAAAA1"];
    const items = Object.fromEntries(ids.map((id, index) => [createHash("sha256").update(`bytes-${index}`).digest("hex"), {
      media_id: id, completed_at: "2026-08-01T00:00:00.000Z", revision: 4, operation_id: `op_done_${index}`,
    }]));
    await writeFile(f.input.statePath, `${JSON.stringify({ api_url: API_URL, project_id: PROJECT_ID, items }, null, 2)}\n`, { mode: 0o600 });
    // Since the upload the media may have moved into a folder or taken a tag.
    f.control.intercept = (req) => {
      const id = /^\/api\/media\/(med_\w+)$/.exec(req.path)?.[1];
      const index = id ? ids.indexOf(id) : -1;
      if (req.method !== "GET" || index < 0) return undefined;
      return { status: 200, headers: {}, body: {
        id, state: "ready", primitive: "image", operation_id: `op_done_${index}`, revision: 4, project_id: PROJECT_ID,
        sha256: createHash("sha256").update(`bytes-${index}`).digest("hex"), bytes: 7, content_type: "image/png",
        source_filename: `poster-${index}.png`, context: { text: "Lobby slides." },
        ...(since === "moved" ? { folder_id: "mfd_MOVEDAAAAAAAAAAAAAAAAAA" } : {}), ...(since === "tagged" ? { tag: "Lobby" } : {}),
      } };
    };
    const result = await f.run();
    assert.deepEqual(result.data.failed, []);
    assert.equal(result.exitCode, ExitCode.Success);
    assert.equal(result.data.resumed, 3);
    assert.equal(result.data.accepted, 0);
    assert.deepEqual(result.data.items.map((item) => [item.path, item.outcome, item.media_id, item.revision]), [
      ["./poster-0.png", "resumed", ids[0], 4], ["./poster-1.png", "resumed", ids[1], 4], ["./copy-0.png", "resumed", ids[0], 4],
    ]);
    assert.deepEqual(f.calls, []);
    assert.equal(f.puts.length, 0);
    // The receipts stay as the released CLI wrote them; no hash is added.
    assert.deepEqual((await f.state()).items, items);
  });
}

test("a pending batch never accepts a later replacement on the same upload", async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = (req) => req.path.endsWith("/commit") ? refused(403, "insufficient_access") : undefined;
  assert.equal((await f.run()).exitCode, ExitCode.Client);
  const before = await f.state();
  let reads = 0;
  f.control.intercept = (req) => {
    if (req.path !== "/api/operations/op_1") return;
    const operation = { id: "op_1", kind: "media.upload" };
    return { status: 200, headers: {}, body: ++reads === 1
      ? { ...operation, stage: "commit_requested", state: "running" }
      : { ...operation, state: "succeeded", result: { media_id: savedMedia().id, version: 2 } } };
  };
  const result = await f.run();
  assert.equal(result.data.failed[0]?.problem.code, "idempotency_mismatch");
  assert.equal(result.data.accepted, 0);
  assert.equal(reads, 2);
  assert.equal(f.puts.length, 1);
  assert.deepEqual(await f.state(), before);
});

test("digest-only list matches in other folders neither complete nor rekey the upload", async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads") return refused(409, "resource_conflict", "This upload already finished.");
    if (req.path === "/api/media") return {
      status: 200, headers: {}, body: { items: [{ ...savedMedia(), folder_id: "mfd_other" }] },
    };
  };
  const result = await f.run();
  assert.equal(result.data.failed[0]?.problem.code, "idempotency_mismatch");
  assert.deepEqual(f.calls.map((r) => r.path), ["/api/media/uploads", "/api/media"]);
  assert.equal(f.puts.length, 0);
  assert.deepEqual((await f.state()).items, {});
});

const finishedUpload = (operation_id?: string): TransportResponse => {
  const response = refused(409, "resource_conflict", "This upload already finished.");
  return { ...response, body: { ...response.body as object, operation_id } };
};

for (const mode of ["success", "denied", "wrong source", "wrong operation", "replacement", "other project"] as const) {
  test(`terminal recovery checks a supplied operation and the current media (${mode})`, async (t) => {
    const f = await retryBatch(t);
    const media = savedMedia();
    let reads = 0;
    f.control.intercept = (req) => {
      if (req.path === "/api/media/uploads") return finishedUpload(media.operation_id);
      if (req.path === "/api/operations/op_1") {
        if (mode === "denied") return refused(403, "insufficient_access");
        return { status: 200, headers: {}, body: {
          id: media.operation_id, kind: "media.upload", state: "succeeded",
          result: { media_id: media.id, ...(mode === "replacement" ? { version: 2 } : {}) },
        } };
      }
      if (req.path === `/api/media/${media.id}`) {
        if (++reads === 1) return refused(429, "rate_limited");
        return { status: 200, headers: {}, body: {
          ...media, ...(mode === "wrong source" ? { bytes: 6 } : {}),
          ...(mode === "wrong operation" ? { operation_id: "op_another" } : {}),
          ...(mode === "other project" ? { project_id: "prj_another" } : {}),
        } };
      }
    };
    const { data } = await f.run();
    assert.equal(f.puts.length, 0);
    assert.equal(f.calls.filter(r => r.path === "/api/operations/op_1").length, 1);
    assert.equal(f.calls.filter(r => r.path === "/api/media").length, 0);
    assert.equal(reads, mode === "denied" || mode === "replacement" ? 0 : 2);
    if (mode === "success") {
      assert.equal(data.items[0]?.media_id, media.id);
      assert.equal((await f.state()).items[media.sha256]?.operation_id, media.operation_id);
    } else assert.equal(data.failed[0]?.problem.code, mode === "denied" ? "insufficient_access" : "idempotency_mismatch");
  });
}

test("terminal recovery ignores names in prose and refuses unrelated conflicts", async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = () => refused(409, "resource_conflict", "A terminal setting is locked by op_other.");
  const { data } = await f.run();
  assert.equal(data.failed[0]?.problem.code, "resource_conflict");
  assert.deepEqual(f.calls.map(r => r.path), ["/api/media/uploads"]);
});

for (const mode of ["original", "another upload", "wrong digest", "failed", "conflicting owner"] as const) {
  test(`terminal recovery keeps its owner constraint when the operation is unavailable (${mode})`, async (t) => {
    const f = await retryBatch(t);
    const media = savedMedia();
    f.control.intercept = req => {
      if (req.path === "/api/media/uploads" && mode !== "conflicting owner") return finishedUpload(media.operation_id);
      if (req.path.endsWith("/commit")) return finishedUpload("op_different");
      if (req.path === "/api/operations/op_1") return mode === "failed"
        ? { status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", state: "failed" } }
        : refused(404, "not_found");
      if (req.path === "/api/media") return listPage(req, [{
        ...media, ...(mode === "another upload" ? { operation_id: "op_other" } : {}),
        ...(mode === "wrong digest" ? { sha256: "d".repeat(64) } : {}),
      }], 1);
      if (req.path === `/api/media/${media.id}`) return { status: 200, headers: {}, body: media };
    };
    const { data } = await f.run();
    assert.equal(f.calls.filter(req => req.path === "/api/media/uploads").length, 1);
    assert.equal(f.calls.filter(req => req.path === "/api/media").length, mode === "conflicting owner" ? 0 : 1);
    assert.equal(f.puts.length, mode === "conflicting owner" ? 1 : 0);
    if (mode === "original") assert.equal(data.items[0]?.media_id, media.id);
    else assert.equal(data.failed[0]?.problem.code, "idempotency_mismatch");
  });
}

function recoveryRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...savedMedia(), id: `med_ready_${i}`, operation_id: `op_ready_${i}`,
    source_filename: `poster-${i}.png`, sha256: createHash("sha256").update(`bytes-${i}`).digest("hex"),
  }));
}

test("terminal recovery never publishes a partial malformed page to the next worker", async (t) => {
  const f = await retryBatch(t, 2);
  f.input.concurrency = 1;
  const rows = recoveryRows(2);
  f.control.intercept = req => {
    if (req.path === "/api/media/uploads") return finishedUpload();
    if (req.path === "/api/media") return listPage(req, [...rows, {}], 3);
    return { status: 200, headers: {}, body: rows[1] };
  };
  const { data } = await f.run();
  assert.deepEqual(data.failed.map(item => item.problem.code), ["unexpected_response", "unexpected_response"]);
  assert.deepEqual(f.calls.map(req => req.path), ["/api/media/uploads", "/api/media", "/api/media/uploads"]);
  assert.equal(f.puts.length, 0);
});

for (const concurrency of [1, 4]) {
  test(`terminal recovery shares verified candidates and retries only the refused page at concurrency ${concurrency}`, async (t) => {
    const f = await retryBatch(t, 8);
    f.input.concurrency = concurrency;
    const rows = recoveryRows(8);
    let refusedOnce = false;
    f.control.intercept = (req) => {
      if (req.path === "/api/media/uploads") return finishedUpload();
      if (req.path === "/api/media") {
        if (req.query?.after === "pg_4" && !refusedOnce) {
          refusedOnce = true;
          return refused(429, "rate_limited");
        }
        return listPage(req, rows, 4);
      }
      return { status: 200, headers: {}, body: rows.find(row => req.path === `/api/media/${row.id}`) };
    };
    const { data } = await f.run();
    assert.deepEqual(data.items.map(i => i.media_id), rows.map(row => row.id));
    assert.deepEqual(f.calls.filter(r => r.path === "/api/media").map(r => r.query?.after), [undefined, "pg_4", "pg_4"]);
    assert.equal(f.calls.filter(r => r.path.startsWith("/api/media/med_")).length, 8);
    assert.ok(f.sleeps.length && f.sleeps.every(ms => ms === 7000));
    assert.equal(f.puts.length, 0);
  });
}

for (const mode of ["first page", "cap", "repeated", "invalid", "ambiguous", "truncated"] as const) {
  test(`terminal recovery stops at a verified match or an incomplete or ambiguous list (${mode})`, async (t) => {
    const f = await retryBatch(t);
    const media = savedMedia();
    let pages = 0;
    f.control.intercept = req => {
      if (req.path === "/api/media/uploads") return finishedUpload();
      if (req.path === "/api/media") {
        pages++;
        if (mode === "truncated") return { status: 200, headers: {}, body: { items: [], total: 1, next_cursor: null } };
        const items = mode === "first page" ? [media] : mode === "ambiguous" ? [media, { ...media, id: "med_other" }] : [];
        const next_cursor = mode === "repeated" ? "same" : mode === "invalid" ? 5 : mode === "ambiguous" ? null : `next${pages}`;
        return { status: 200, headers: {}, body: { items, next_cursor } };
      }
      if (req.path === `/api/media/${media.id}`) return { status: 200, headers: {}, body: media };
    };
    const { data } = await f.run();
    assert.equal(pages, mode === "cap" ? 50 : mode === "repeated" ? 2 : 1);
    assert.equal(f.calls.filter(r => r.path === "/api/media/uploads").length, 1);
    assert.equal(f.puts.length, 0);
    assert.deepEqual(f.sleeps, []);
    if (mode === "first page") assert.equal(data.items[0]?.media_id, media.id);
    else assert.equal(data.failed[0]?.problem.code, mode === "ambiguous" ? "idempotency_mismatch" : "unexpected_response");
  });
}

for (const mode of ["deleted", "still listed", "denied"] as const) {
  test(`terminal recovery confirms absence after a successful operation outlives the file (${mode})`, async (t) => {
    const f = await retryBatch(t);
    const media = savedMedia();
    let declarations = 0, details = 0, lists = 0;
    f.control.intercept = req => {
      if (req.path === "/api/media/uploads" && ++declarations === 1) return finishedUpload("op_original");
      if (req.path === "/api/operations/op_original") return {
        status: 200, headers: {}, body: { id: "op_original", kind: "media.upload", state: "succeeded", result: { media_id: media.id } },
      };
      if (req.path === `/api/media/${media.id}`) {
        details++;
        return refused(404, "not_found");
      }
      if (req.path === "/api/media") {
        if (++lists === 1) return refused(429, "rate_limited");
        if (mode === "denied") return refused(403, "insufficient_access");
        return listPage(req, mode === "still listed" ? [{ ...media, operation_id: "op_original" }] : [], 1);
      }
    };
    const { data } = await f.run();
    assert.deepEqual([details, lists, declarations, f.puts.length], mode === "deleted" ? [1, 2, 2, 1] : [1, 2, 1, 0]);
    assert.deepEqual(f.sleeps, [7000]);
    if (mode === "deleted") assert.equal(data.accepted, 1);
    else assert.equal(data.failed[0]?.problem.code, mode === "denied" ? "insufficient_access" : "idempotency_mismatch");
  });
}

test("terminal recovery never rotates a key on a miss cached before the conflict", async (t) => {
  const f = await retryBatch(t, 2);
  f.input.concurrency = 1;
  const rows = recoveryRows(2);
  let pages = 0;
  f.control.intercept = req => {
    if (req.path === "/api/media/uploads") return finishedUpload();
    if (req.path === "/api/media") return listPage(req, rows.slice(0, ++pages), 2);
    return { status: 200, headers: {}, body: rows.find(row => req.path === `/api/media/${row.id}`) };
  };
  const { data } = await f.run();
  assert.deepEqual(data.items.map(i => i.media_id), rows.map(row => row.id));
  assert.equal(pages, 2);
  assert.equal(f.puts.length, 0);
  assert.equal(f.calls.filter(r => r.path === "/api/media/uploads").length, 2);
});

test("a batch cannot transfer a source changed after batch hashing", async (t) => {
  const f = await retryBatch(t, 2);
  f.input.concurrency = 1;
  let declarations = 0;
  f.control.intercept = req => {
    if (req.path === "/api/media/uploads" && ++declarations === 1) {
      return writePng(path.dirname(f.input.manifestPath), "poster-1.png", "changed").then(() => f.backend.request(req));
    }
  };
  const { data } = await f.run();
  assert.deepEqual([data.accepted, data.failed.length, declarations, f.puts.length], [1, 1, 1, 1]);
  assert.match(data.failed[0]!.problem.detail, /changed after hashing/);
  assert.equal(Object.keys((await f.state()).items).length, 1);
});

for (const change of ["replaced before", "overwritten during"]) {
  test(`a source ${change} conversion cannot supply a batch receipt or duplicate`, async t => {
    const f = await retryBatch(t, 2);
    const dir = path.dirname(f.input.manifestPath);
    const second = path.join(dir, "poster-1.png");
    const copy = await writePng(dir, "copy.png", "bytes-1");
    await writeManifest(dir, [path.join(dir, "poster-0.png"), second, copy]);
    f.input.noTranscode = false;
    f.input.concurrency = 1;
    resetFfmpegToolchainCache();
    t.after(resetFfmpegToolchainCache);
    let encodes = 0, changed = false;
    f.control.intercept = req => {
      if (change !== "replaced before" || changed || req.path !== "/api/media/uploads") return;
      changed = true;
      return writePng(dir, "new.png", "changed").then(file => rename(file, second)).then(() => f.backend.request(req));
    };
    f.input.runtime.runProcess = async ({ args }) => {
      let stdout = "";
      if (args.includes("-encoders")) stdout = " V....D libwebp WebP";
      if (args.includes("-show_streams")) stdout = JSON.stringify({ streams: [{ codec_type: "video", codec_name: "png", width: 8, height: 8 }] });
      if (args.includes("-c:v")) {
        encodes++;
        if (change === "overwritten during" && !changed && args.includes(second)) {
          changed = true;
          await writeFile(second, "changed");
        }
        // An 8 by 8 VP8X canvas, enough for the delivery checks.
        await writeFile(args.at(-1)!, Buffer.from("524946461600000057454250565038580a00000000000000070000070000", "hex"));
      }
      return { code: 0, signal: null, stdout, stderrTail: "" };
    };
    const { data } = await f.run();
    assert.ok(changed);
    assert.deepEqual([data.accepted, data.resumed, data.failed.length, f.puts.length], [1, 0, 2, 1]);
    for (const failure of data.failed) assert.match(failure.problem.detail, /changed after hashing/);
    assert.equal(Object.keys((await f.state()).items).length, 1);
    assert.equal(encodes, change === "replaced before" ? 1 : 2);
    await writeFile(second, "bytes-1");
    const next = await f.run();
    assert.deepEqual([next.data.accepted, next.data.resumed, f.puts.length], [1, 2, 2]);
    assert.equal(next.data.items[1]!.media_id, next.data.items[2]!.media_id);
    const completed = encodes;
    assert.equal((await f.run()).data.resumed, 3);
    assert.equal(encodes, completed);
  });
}

test("a duplicate with a conflicting tag cannot inherit the first upload", async (t) => {
  const f = await retryBatch(t);
  const items = ["Kitchen", "Patio"].map((tag) => ({ path: "poster-0.png", tag }));
  await writeFile(f.input.manifestPath, JSON.stringify({ items }));
  const first = await f.run();
  assert.equal(first.data.failed[0]?.problem.code, "idempotency_mismatch");
  assert.deepEqual([first.data.accepted, first.data.resumed], [1, 0]);
  const next = await f.run();
  assert.equal(next.data.failed[0]?.problem.code, "idempotency_mismatch");
  assert.deepEqual([next.data.accepted, next.data.resumed], [0, 1]);
  assert.equal(f.puts.length, 1);
});

test("an interrupted legacy replay cannot turn an unchecked context into a confirmed one", async (t) => {
  const f = await retryBatch(t);
  const media = savedMedia();
  const key = deriveBatchIdempotencyKey(media.sha256);
  await writeUploadBatchStateAtomic(f.input.statePath, {
    api_url: API_URL, project_id: PROJECT_ID,
    items: { [media.sha256]: { operation_id: media.operation_id, idempotency_key: key } },
  }, f.input.runtime.fs, 1);
  let session: TransportResponse | undefined;
  f.control.intercept = (req) => {
    if (req.path === "/api/operations/op_1" && !session) return {
      status: 200, headers: {}, body: { id: media.operation_id, kind: "media.upload", state: "queued", created_at: f.input.runtime.now().toISOString() },
    };
    if (req.path === "/api/media/uploads") {
      assert.equal(req.headers?.["idempotency-key"], key);
      return session ?? f.backend.request(req).then((answer) => session = answer);
    }
    if (req.path.endsWith("/commit") && !f.sleeps.length) return refused(503, "dependency_unavailable");
    if (req.path === `/api/media/${media.id}`) return { status: 200, headers: {}, body: { ...media, context: { text: "Old." } } };
  };
  const sleep = f.input.runtime.sleep;
  f.input.runtime.sleep = async (ms) => { await sleep(ms); throw new Error("interrupted"); };
  await assert.rejects(f.run(), /interrupted/);
  const record = (await f.state()).items[media.sha256]!;
  assert.ok(record.transferred);
  assert.equal(record.declaration_sha256, undefined);
  f.input.runtime.sleep = sleep;
  const retry = f.control.intercept;
  let committed = false;
  f.control.intercept = (req) => {
    if (req.path.endsWith("/commit")) committed = true;
    if (committed && req.path === "/api/operations/op_1") return {
      status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", state: "succeeded", result: { media_id: media.id } },
    };
    return retry(req);
  };
  const result = await f.run();
  assert.equal(result.data.failed[0]?.problem.code, "idempotency_mismatch");
  assert.equal(f.puts.length, 1);
  assert.deepEqual((await f.state()).items[media.sha256], record);
});

test("a legacy checkpoint waits for a queued commit and verifies the media without another declaration", async (t) => {
  const f = await retryBatch(t);
  const digest = createHash("sha256").update("bytes-0").digest("hex");
  await writeUploadBatchStateAtomic(f.input.statePath, {
    api_url: API_URL, project_id: PROJECT_ID,
    items: { [digest]: { operation_id: "op_1", idempotency_key: deriveBatchIdempotencyKey(digest) } },
  }, f.input.runtime.fs, 1);
  const op = { id: "op_1", kind: "media.upload", stage: "commit_requested", state: "queued" };
  const replies = [
    refused(429, "rate_limited"),
    { status: 200, headers: {}, body: op },
    refused(503, "dependency_unavailable"),
    { status: 200, headers: {}, body: { ...op, state: "succeeded", result: { media_id: savedMedia().id, revision: 5 } } },
  ];
  f.control.intercept = (req) => {
    if (req.path.startsWith("/api/operations/")) return replies.shift();
    if (req.path === `/api/media/${savedMedia().id}`) return { status: 200, headers: {}, body: savedMedia() };
  };
  const { data, exitCode } = await f.run();
  assert.equal(exitCode, ExitCode.Success);
  const read = "/api/operations/op_1";
  assert.deepEqual(f.calls.map((req) => req.path), [read, read, read, read, `/api/media/${savedMedia().id}`]);
  assert.deepEqual(f.sleeps, [7000, 7000]);
  assert.deepEqual([data.accepted, data.attempts, data.rate_limited, data.transfer_ms, f.puts.length], [1, 3, 1, 5, 0]);
  assert.equal((await f.state()).items[digest]?.media_id, savedMedia().id);
});

test("a refused recovery read never authorizes a new declaration or a list fallback", async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = (req) => {
    if (req.path.endsWith("/commit")) return refused(409, "resource_conflict", "This upload already finished.");
    if (req.path.startsWith("/api/operations/")) return refused(403, "insufficient_access");
  };
  for (let run = 0; run < 2; run++) {
    const result = await f.run();
    assert.equal(result.data.failed[0]?.problem.code, "insufficient_access");
    assert.equal(result.data.accepted, 0);
  }
  assert.deepEqual(f.sleeps, []);
  assert.deepEqual(f.calls.map((req) => req.path), ["/api/media/uploads", "/api/media/uploads/upload_1/commit", "/api/operations/op_1", "/api/operations/op_1"]);
  assert.equal(f.puts.length, 1);
});

test("a terminal commit starts fresh only after recovery retries and finds no ready media", async (t) => {
  const f = await retryBatch(t);
  let lists = 0;
  f.control.intercept = (req) => {
    if (req.path === "/api/media/uploads/upload_1/commit") return refused(409, "resource_conflict", "This upload already finished.");
    if (req.path === "/api/media") {
      if (++lists === 1) return refused(429, "rate_limited");
      return { status: 200, headers: {}, body: lists === 2 ? {} : { items: [] } };
    }
  };
  const { data, exitCode } = await f.run();
  assert.equal(exitCode, ExitCode.Success);
  assert.deepEqual(f.sleeps, [7000, 2000]);
  assert.deepEqual([data.attempts, data.rate_limited, lists, f.puts.length], [4, 1, 3, 2]);
  const keys = f.calls.filter((req) => req.path === "/api/media/uploads").map((req) => req.headers?.["idempotency-key"]);
  assert.deepEqual(keys, [0, 1].map((attempt) => deriveBatchIdempotencyKey(data.items[0]!.sha256, attempt, f.input.context)));
  assert.deepEqual(f.calls.filter((req) => req.path.endsWith("/commit")).map((req) => req.path),
    ["/api/media/uploads/upload_1/commit", "/api/media/uploads/upload_2/commit"]);
  assert.equal((await f.state()).items[data.items[0]!.sha256]?.operation_id, "op_2");
});

for (const state of ["failed", "cancelled"]) test(`a ${state} operation is terminal even when its problem reports 500`, async (t) => {
  const f = await retryBatch(t);
  f.control.intercept = (req) => req.path.startsWith("/api/operations/")
    ? { status: 200, headers: {}, body: { id: "op_1", kind: "media.upload", state, error: { code: "internal_error", status: 500, detail: "Stopped." } } }
    : undefined;
  const { data, exitCode } = await f.run();
  assert.equal(exitCode, ExitCode.Server);
  assert.deepEqual([data.accepted, data.failed.length, data.attempts, f.puts.length, f.calls.length], [0, 1, 1, 1, 3]);
  assert.deepEqual(f.sleeps, []);
});

test("USAGE lists media upload-batch", () => {
  const help = commandHelp(["media", "upload-batch"]);
  assert.match(help.synopsis[0]!, /media upload-batch \[options\] <manifest\.json>/);
  for (const [name, type] of [["--state", "value"], ["--concurrency", "value"], ["--no-transcode", "boolean"], ["--tag", "value"], ["--no-progress", "boolean"]]) {
    const option = help.options.find((item) => item.name === name);
    assert.equal(option?.type, type);
    assert.ok(option?.description);
  }
});

test("backoff honours Retry-After and otherwise uses capped equal jitter", () => {
  assert.equal(computeBackoffMs({ attemptIndex: 0, retryAfterSeconds: 2 }), 2000);
  assert.equal(computeBackoffMs({ attemptIndex: 9, retryAfterSeconds: 0 }), 0);
  assert.equal(computeBackoffMs({ attemptIndex: 0, random: () => 1 }), UPLOAD_BATCH_BACKOFF_START_MS);
  assert.equal(computeBackoffMs({ attemptIndex: 0, random: () => 0 }), UPLOAD_BATCH_BACKOFF_START_MS / 2);
  assert.equal(computeBackoffMs({ attemptIndex: 10, random: () => 1 }), UPLOAD_BATCH_BACKOFF_CAP_MS);
  assert.equal(UPLOAD_BATCH_MAX_ATTEMPTS, 8);
});

test("idempotency key is deterministic from the content hash", () => {
  const digest = "a".repeat(64);
  assert.equal(deriveBatchIdempotencyKey(digest), deriveBatchIdempotencyKey(digest));
  assert.equal(deriveBatchIdempotencyKey(digest), deriveBatchIdempotencyKey(digest, 0));
  const legacy = createHash("sha256").update("screenrig.media.upload-batch.v1\0").update(digest).digest("base64url");
  assert.equal(deriveBatchIdempotencyKey(digest, 0, undefined), legacy);
  assert.notEqual(deriveBatchIdempotencyKey(digest, 0, "A"), legacy);
  assert.notEqual(deriveBatchIdempotencyKey(digest, 0, "A"), deriveBatchIdempotencyKey(digest, 0, "B"));
  assert.equal(deriveBatchIdempotencyKey(digest, 0, "A"), deriveBatchIdempotencyKey(digest, 0, "A"));
  assert.notEqual(deriveBatchIdempotencyKey(digest), deriveBatchIdempotencyKey("b".repeat(64)));
  assert.notEqual(deriveBatchIdempotencyKey(digest, 0), deriveBatchIdempotencyKey(digest, 1));
  assert.match(deriveBatchIdempotencyKey(digest), /^[A-Za-z0-9._~-]{8,200}$/);
});

test("manifest parser resolves paths relative to the manifest and bounds the item count", async () => {
  const dir = await testTemp("batch-manifest-");
  try {
    const items = parseUploadBatchManifest({ items: [{ path: "./still.png", tag: "lobby" }] }, dir);
    assert.equal(items[0]?.path, path.join(dir, "still.png"));
    assert.equal(items[0]?.displayPath, "./still.png");
    assert.equal(items[0]?.tag, "lobby");
    assert.throws(() => parseUploadBatchManifest({ items: [] }, dir), /1 to 1000/);
    assert.throws(() => parseUploadBatchManifest({ items: [{ path: "./a.png", extra: true }] }, dir), /unsupported field/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("120 accepted then a 429 with Retry-After is honoured and the item succeeds", async () => {
  const configDir = await testTemp("batch-429-cfg-");
  const cwdDir = await testTemp("batch-429-cwd-");
  const fsLike = await enrolled(configDir);
  const files: string[] = [];
  for (let i = 0; i < 121; i += 1) {
    files.push(await writePng(cwdDir, `img-${i}.png`, `pixel-${i}`));
  }
  const manifest = await writeManifest(cwdDir, files);
  const statePath = path.join(cwdDir, "upload-state.json");
  const backend = batchTransport({ rateLimitAt: 121, retryAfter: "1" });
  const sleeps: number[] = [];
  try {
    const result = await withRuntime(
      [
        "--json",
        "media",
        "upload-batch",
        "--context",
        "Test context.",
        manifest,
        "--state",
        statePath,
        "--no-transcode",
        "--no-progress",
        "--concurrency",
        "1",
      ],
      backend.transport,
      {
        configDir,
        cwdDir,
        fs: fsLike,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const envelope = JSON.parse(result.stdout) as {
      ok: true;
      data: {
        accepted: number;
        resumed: number;
        failed: unknown[];
        attempts: number;
        rate_limited: number;
        wait_ms: number;
      };
    };
    assert.equal(envelope.data.accepted, 121);
    assert.equal(envelope.data.resumed, 0);
    assert.equal(envelope.data.failed.length, 0);
    assert.equal(envelope.data.rate_limited, 1);
    assert.equal(envelope.data.attempts, 122);
    assert.equal(envelope.data.wait_ms, 1000);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(backend.declareCount(), 122);
    assert.equal(result.stderr.trim(), "");
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      api_url: string;
      project_id: string;
      items: Record<string, { media_id: string }>;
    };
    assert.equal(state.api_url, API_URL);
    assert.equal(state.project_id, PROJECT_ID);
    assert.equal(Object.keys(state.items).length, 121);
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("a second run skips accepted hashes and reports resumed", async () => {
  const configDir = await testTemp("batch-resume-cfg-");
  const cwdDir = await testTemp("batch-resume-cwd-");
  const fsLike = await enrolled(configDir);
  const files: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    files.push(await writePng(cwdDir, `still-${i}.png`, `still-bytes-${i}`));
  }
  const manifest = await writeManifest(cwdDir, files);
  const statePath = path.join(cwdDir, "upload-state.json");
  const first = batchTransport({ failAfter: 2 });
  try {
    const interrupted = await withRuntime(
      [
        "--json",
        "media",
        "upload-batch",
        "--context",
        "Test context.",
        manifest,
        "--state",
        statePath,
        "--no-transcode",
        "--no-progress",
        "--concurrency",
        "1",
      ],
      first.transport,
      { configDir, cwdDir, fs: fsLike },
    );
    assert.equal(interrupted.code, ExitCode.Client, interrupted.stdout);
    const firstEnvelope = JSON.parse(interrupted.stdout) as {
      data: { accepted: number; resumed: number; failed: unknown[] };
    };
    assert.equal(firstEnvelope.data.accepted, 2);
    assert.equal(firstEnvelope.data.failed.length, 3);

    const second = batchTransport();
    const resumed = await withRuntime(
      [
        "--json",
        "media",
        "upload-batch",
        "--context",
        "Test context.",
        manifest,
        "--state",
        statePath,
        "--no-transcode",
        "--no-progress",
        "--concurrency",
        "1",
      ],
      second.transport,
      { configDir, cwdDir, fs: fsLike },
    );
    assert.equal(resumed.code, ExitCode.Success, resumed.stdout);
    const envelope = JSON.parse(resumed.stdout) as {
      data: {
        accepted: number;
        resumed: number;
        failed: unknown[];
        attempts: number;
        items: Array<{ path: string; source_filename: string; sha256: string; outcome: string; media_id?: string }>;
      };
    };
    assert.equal(envelope.data.resumed, 2);
    assert.equal(envelope.data.accepted, 3);
    assert.equal(envelope.data.failed.length, 0);
    assert.equal(second.declareCount(), 3);
    // Counts alone force a second `media list --tag` call to learn what the
    // batch created, and an untagged batch has no way back to its ids at all.
    assert.equal(envelope.data.items.length, 5);
    assert.deepEqual(
      envelope.data.items.map((item) => item.source_filename),
      ["still-0.png", "still-1.png", "still-2.png", "still-3.png", "still-4.png"],
      "items follow manifest order, not completion order",
    );
    for (const item of envelope.data.items) {
      assert.ok(item.media_id?.startsWith("med_"), JSON.stringify(item));
      assert.match(item.sha256, /^[a-f0-9]{64}$/);
    }
    assert.deepEqual(
      envelope.data.items.filter((item) => item.outcome === "resumed").map((item) => item.source_filename),
      ["still-0.png", "still-1.png"],
      "the two items already accepted in the interrupted run come back as resumed, with their ids",
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("attempts, wait_ms, and transfer_ms track retries separately", async () => {
  const configDir = await testTemp("batch-project-cfg-");
  const cwdDir = await testTemp("batch-project-cwd-");
  const fsLike = await enrolled(configDir);
  await writePng(cwdDir, "one.png", "one-bytes");
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "one.png")]);
  const statePath = path.join(cwdDir, "upload-state.json");
  const transport = new FakeTransport();
  const operations = new Map<string, Operation>();
  let declares = 0;
  transport.on("POST", "/api/media/uploads", (req): TransportResponse => {
    declares += 1;
    if (declares === 1) {
      return {
        status: 503,
        headers: { "content-type": "application/problem+json" },
        body: { status: 503, code: "internal_error", title: "Unavailable", detail: "try again" },
      };
    }
    const declaration = req.body as MediaUploadDeclaration;
    const operation: Operation = {
      id: "op_1",
      kind: "media.upload",
      state: "queued",
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:00.000Z",
    };
    operations.set("op_1", {
      ...operation,
      state: "succeeded",
      result: { media_id: "med_AAAAAAAAAAAAAAAAAAAAAAAA", revision: 1 },
    });
    return {
      status: 201,
      headers: { "cache-control": "private, no-store" },
      body: {
        id: "upload_1",
        operation,
        upload_url: "https://storage.example.invalid/signed/object",
        method: "PUT",
        headers: { "content-type": declaration.content_type },
        expires_at: "2099-08-14T17:05:00.000Z",
      },
    };
  });
  transport.on("POST", /^\/api\/media\/uploads\/[^/]+\/commit$/, () => ({
    status: 202,
    headers: {},
    body: operations.get("op_1"),
  }));
  transport.on("GET", /^\/api\/operations\/[^/]+$/, () => ({
    status: 200,
    headers: {},
    body: operations.get("op_1"),
  }));
  const sleeps: number[] = [];
  let nowMs = Date.parse("2026-08-14T17:00:00.000Z");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  try {
    const result = await runMediaUploadBatch({
      runtime: {
        argv: [],
        settings: fsLike.settings,
        stdout,
        stderr,
        now: () => {
          nowMs += 13;
          return new Date(nowMs);
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        homedir: fsLike.homedir,
        cwd: () => cwdDir,
        fs: fsLike,
        signedRawPut: async () => ({ status: 200 }),
      },
      client: new ApiClient({ transport, token: TOKEN }),
      manifestPath: manifest,
      statePath,
      apiUrl: API_URL,
      projectId: PROJECT_ID,
      concurrency: 1,
      transcodeOptions: DEFAULT_TRANSCODE,
      noTranscode: true,
      reporter: silentProgressReporter(),
      json: true,
      noProgress: true,
      random: () => 1,
    });
    assert.equal(result.exitCode, ExitCode.Success);
    assert.equal(result.data.accepted, 1);
    assert.equal(result.data.attempts, 2);
    assert.equal(result.data.rate_limited, 0);
    assert.equal(result.data.wait_ms, UPLOAD_BATCH_BACKOFF_START_MS);
    assert.deepEqual(sleeps, [UPLOAD_BATCH_BACKOFF_START_MS]);
    assert.ok(result.data.transfer_ms > 0, "transfer_ms must count request time, not backoff");
    assert.notEqual(result.data.transfer_ms, result.data.wait_ms);
  } finally {
    stdout.end();
    stderr.end();
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("state file is 0600 and replaced atomically", async () => {
  const configDir = await testTemp("batch-mode-cfg-");
  const cwdDir = await testTemp("batch-mode-cwd-");
  const statePath = path.join(cwdDir, "upload-state.json");
  const stateRenames: string[] = [];
  const fsLike: ConfigFs = {
    mkdir,
    open,
    chmod,
    stat,
    rm,
    homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir },
    rename: async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(statePath)) {
        assert.match(String(from), /\.tmp$/);
        stateRenames.push(String(from));
      }
      return rename(from, to);
    },
  };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: API_URL, token: TOKEN, project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", project_id: PROJECT_ID },
    fsLike,
  );
  await writePng(cwdDir, "still.png", "mode-bytes");
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  const backend = batchTransport();
  try {
    const result = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--state", statePath, "--no-transcode", "--no-progress", "--concurrency", "1"],
      backend.transport,
      { configDir, cwdDir, fs: fsLike },
    );
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const info = await stat(statePath);
    assert.equal(info.mode & 0o777, 0o600);
    assert.ok(stateRenames.length >= 1, "state must be written via rename from a temp file");
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

async function seedHistory(input: RunMediaUploadBatchInput, prior?: UploadBatchState): Promise<UploadBatchState> {
  const state: UploadBatchState = prior ?? { api_url: API_URL, project_id: PROJECT_ID, items: {} };
  for (let index = 0; index < 512; index++) {
    state.items[createHash("sha256").update(`old-${index}`).digest("hex")] = {
      media_id: `med_old_${index}`, revision: 3, completed_at: "2026-08-01T00:00:00.000Z",
      ...(index ? { request_hash: "R".repeat(43) } : {}),
    };
  }
  state.items["a".repeat(64)] = { operation_id: "op_pending", idempotency_key: "saved" };
  await writeUploadBatchStateAtomic(input.statePath, state, input.runtime.fs, 1);
  return state;
}

test("overlapping reruns cannot consolidate another writer's receipt history", async (t) => {
  const f = await retryBatch(t);
  const prior = await seedHistory(f.input);
  const dir = path.dirname(f.input.statePath);
  await chmod(dir, 0o750);
  const mode = (await stat(dir)).mode;
  const put = f.input.runtime.signedRawPut!;
  const active = barrier();
  const finish = barrier();
  f.input.runtime.signedRawPut = async input => {
    active.resolve();
    await finish.promise;
    return put(input);
  };
  const first = f.run();
  try {
    await active.promise;
    const before = await readFile(f.input.statePath, "utf8");
    const calls = f.calls.length;
    f.control.intercept = () => refused(403, "insufficient_access");
    await assert.rejects(f.run(), /already using this upload-batch state file/);
    assert.equal(f.calls.length, calls);
    assert.equal(await readFile(f.input.statePath, "utf8"), before);
    // An older reader must reject an incomplete checkpoint, not treat the
    // active items as the entire state and forget archived receipts.
    assert.throws(() => parseUploadBatchState(JSON.parse(before)));
    assert.equal((await stat(dir)).mode, mode);
  } finally {
    delete f.control.intercept;
    finish.resolve();
    await first;
  }
  assert.equal((await f.run()).data.resumed, 1);
  assert.equal(Object.keys((await f.state()).items).length, Object.keys(prior.items).length + 1);
  assert.equal(f.puts.length, 1);
});

test("receipt history stays private and changing the manifest back resumes the original IDs without rewriting it", async (t) => {
  const f = await retryBatch(t, 12);
  f.input.concurrency = 1;
  const dir = path.dirname(f.input.statePath);
  const original = (await f.run()).data.items;
  const prior = await seedHistory(f.input, await f.state());
  const priorBytes = (await stat(f.input.statePath)).size;
  let bytes = 0;
  const fs = f.input.runtime.fs;
  fs.rename = async (from, to) => {
    const info = await stat(from);
    assert.equal(info.mode & 0o777, 0o600);
    bytes += info.size;
    await rename(from, to);
  };
  const replace = async (prefix: string) => {
    for (let i = 0; i < 12; i++) await writePng(dir, `poster-${i}.png`, `${prefix}-${i}`);
  };
  await replace("replacement");
  const replacement = (await f.run()).data.items;
  assert.equal(replacement.length, 12);
  assert.notEqual(original[0]!.media_id, replacement[0]!.media_id);
  assert.ok(bytes < priorBytes * 3, `wrote ${bytes} bytes for ${priorBytes} prior bytes`);
  const stored = await f.state();
  assert.equal(Object.keys(stored.items).length, Object.keys(prior.items).length + 12);
  for (const [key, record] of Object.entries(prior.items)) assert.deepEqual(stored.items[key], record);
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith(".screenrig-upload-")), []);
  const calls = f.calls.length;
  bytes = 0;
  for (const [prefix, expected] of [["bytes", original], ["replacement", replacement]] as const) {
    await replace(prefix);
    const { data } = await f.run();
    assert.deepEqual(data.items, expected.map(item => ({ ...item, outcome: "resumed" })));
    assert.deepEqual([data.resumed, data.attempts, f.calls.length, bytes], [12, 0, calls, 0]);
  }
  await chmod(f.input.statePath, 0o644);
  assert.equal((await f.run()).data.resumed, 12);
  assert.equal((await stat(f.input.statePath)).mode & 0o777, 0o600);
  assert.equal(f.calls.length, calls);
});

for (const interruption of ["completion", "consolidation", "altered history", "missing history"] as const) {
  test(`receipt history survives an interrupted checkpoint and fails closed on damage (${interruption})`, async (t) => {
    const f = await retryBatch(t);
    const prior = await seedHistory(f.input);
    const dir = path.dirname(f.input.statePath);
    const fs = f.input.runtime.fs;
    const digest = createHash("sha256").update("bytes-0").digest("hex");
    const put = f.input.runtime.signedRawPut!;
    f.input.runtime.signedRawPut = async input => {
      const snapshot = JSON.parse(await readFile(f.input.statePath, "utf8")).checkpoint;
      assert.equal(snapshot.items[digest]?.operation_id, "op_1");
      assert.ok(snapshot.items[digest]?.pending_hash);
      return put(input);
    };
    fs.rename = async (from, to) => {
      if (to === f.input.statePath) {
        const next = JSON.parse(await readFile(from, "utf8"));
        if ((next.checkpoint ?? next).items[digest]?.media_id && (interruption === "completion" || !next.history)) throw new Error("interrupted");
      }
      await rename(from, to);
    };
    await assert.rejects(f.run(), /Cannot write media upload-batch state file/);
    fs.rename = rename;
    assert.equal(f.puts.length, 1);
    const list = (await readdir(dir)).filter(name => name.startsWith(".screenrig-upload-"));
    assert.equal(list.length, 1);
    const file = path.join(dir, list[0]!);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const body = await readFile(file, "utf8");
    assert.deepEqual(JSON.parse(body).items, prior.items);
    const calls = f.calls.length;
    if (interruption === "missing history" || interruption === "altered history") {
      if (interruption === "missing history") await rm(file);
      else await writeFile(file, body.replace("med_old_1", "med_wrong"));
      await assert.rejects(f.run(), /receipt history/);
      assert.equal(f.calls.length, calls);
      await writeFile(file, body, { mode: 0o600 });
    }
    const { data } = await f.run();
    assert.equal(data.items[0]?.outcome, interruption === "completion" ? "accepted" : "resumed");
    assert.deepEqual(f.calls.slice(calls).map(r => r.path), interruption === "completion" ? ["/api/operations/op_1"] : []);
    assert.equal(f.puts.length, 1);
    assert.equal(Object.keys((await f.state()).items).length, Object.keys(prior.items).length + 1);
    assert.deepEqual((await readdir(dir)).filter(name => name.startsWith(".screenrig-upload-")), []);
  });
}

test("receipt history rolls completed groups without losing concurrent declarations", async (t) => {
  const f = await retryBatch(t, 270);
  f.input.concurrency = 8;
  let groups = 0;
  f.input.runtime.fs.rename = async (from, to) => {
    if (to !== f.input.statePath) groups++;
    await rename(from, to);
  };
  const { data } = await f.run();
  assert.deepEqual([data.accepted, f.puts.length, groups], [270, 270, 2]);
  const calls = f.calls.length;
  const again = await f.run();
  assert.deepEqual(again.data.items, data.items.map(item => ({ ...item, outcome: "resumed" })));
  assert.equal(f.calls.length, calls);
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => { resolve = ready; });
  return { promise, resolve };
}

test("concurrent declarations and completions wait for the snapshot containing their own update", async (t) => {
  const f = await retryBatch(t, 8);
  const firstRename = barrier();
  const restDeclared = barrier();
  let declares = 0;
  f.control.intercept = (req) => {
    if (req.path !== "/api/media/uploads") return;
    const index = ++declares;
    return f.backend.request(req).then(async (answer) => {
      if (index > 1) await firstRename.promise;
      if (index === 8) restDeclared.resolve();
      return answer;
    });
  };
  const snapshots: UploadBatchState[] = [];
  const fs = f.input.runtime.fs;
  let writing = false;
  fs.rename = async (from, to) => {
    assert.equal(writing, false);
    writing = true;
    if (snapshots.length === 1) {
      // The other seven updates arrive after serialization, during rename.
      firstRename.resolve();
      await restDeclared.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await rename(from, to);
  };
  fs.open = async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (name === path.dirname(f.input.statePath)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        snapshots.push(await f.state());
        writing = false;
      };
    }
    return handle;
  };
  const beforePut: (string | undefined)[] = [];
  f.input.runtime.signedRawPut = async ({ body }) => {
    const digest = createHash("sha256").update(body as Uint8Array).digest("hex");
    beforePut.push(snapshots.at(-1)?.items[digest]?.operation_id);
    return { status: 200 };
  };
  const premature: number[] = [];
  f.input.noProgress = false;
  f.input.runtime.stderr.on("data", (chunk) => {
    const { accepted } = JSON.parse(String(chunk));
    const completed = Object.values(snapshots.at(-1)!.items).filter((record) => record.completed_at).length;
    if (accepted > completed) premature.push(accepted);
  });
  const result = await f.run();
  assert.equal(result.data.accepted, 8);
  assert.deepEqual(beforePut.sort(), Array.from({ length: 8 }, (_, i) => `op_${i + 1}`));
  assert.deepEqual(premature, []);
  assert.equal(Object.keys(snapshots[1]!.items).length, 1);
  assert.equal(Object.keys(snapshots[2]!.items).length, 8);
  assert.ok(snapshots.length < 17, "workers queued behind one rename share a snapshot");
  assert.equal(Object.values(snapshots.at(-1)!.items).filter((record) => record.media_id).length, 8);
  assert.equal((await f.run()).data.resumed, 8);
  assert.equal(beforePut.length, 8);
});

test("a refused state rename never releases a PUT or reports an unsaved completion", async (t) => {
  for (const failAt of [2, 3]) {
    const f = await retryBatch(t, 2);
    const both = barrier();
    let declared = 0, renames = 0;
    f.control.intercept = (req) => {
      if (req.path !== "/api/media/uploads") return;
      if (++declared === 2) both.resolve();
      return both.promise.then(() => f.backend.request(req));
    };
    f.input.runtime.fs.rename = async (from, to) => {
      if (++renames === failAt) throw new Error("rename failed");
      return rename(from, to);
    };
    if (failAt === 2) {
      const result = await f.run();
      assert.deepEqual([result.data.accepted, result.data.failed.length, f.puts.length], [0, 2, 0]);
      assert.deepEqual((await f.state()).items, {});
    } else {
      await assert.rejects(f.run(), /Cannot write media upload-batch state file/);
      assert.equal(f.puts.length, 2);
      const saved = Object.values((await f.state()).items);
      assert.equal(saved.length, 2);
      assert.ok(saved.every((item) => item.operation_id && !item.media_id));
      const resumed = await f.run();
      assert.deepEqual([resumed.data.accepted, resumed.data.attempts, f.puts.length], [2, 0, 2]);
    }
  }
});

test("state file refuses an api_url or project mismatch", async () => {
  const dir = await testTemp("batch-mismatch-");
  const fsLike = realFs(dir);
  const statePath = path.join(dir, "state.json");
  try {
    await writeUploadBatchStateAtomic(
      statePath,
      { api_url: API_URL, project_id: PROJECT_ID, items: {} },
      fsLike,
      Date.parse("2026-08-14T17:00:00.000Z"),
    );
    await writePng(dir, "still.png", "x");
    const manifest = await writeManifest(dir, [path.join(dir, "still.png")]);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    await assert.rejects(
      () =>
        runMediaUploadBatch({
          runtime: {
            argv: [],
            settings: fsLike.settings,
            stdout,
            stderr,
            now: () => new Date("2026-08-14T17:00:00.000Z"),
            sleep: async () => undefined,
            homedir: fsLike.homedir,
            cwd: () => dir,
            fs: fsLike,
            signedRawPut: async () => ({ status: 200 }),
          },
          client: new ApiClient({ transport: new FakeTransport(), token: TOKEN }),
          manifestPath: manifest,
          statePath,
          apiUrl: API_URL,
          projectId: "prj_OTHERPROJECTAAAAAAAAAAAAAA",
          concurrency: 1,
          transcodeOptions: DEFAULT_TRANSCODE,
          noTranscode: true,
          reporter: silentProgressReporter(),
          json: true,
          noProgress: true,
        }),
      /different project or API URL/,
    );
    stdout.end();
    stderr.end();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("operation log emits batch and per-item local pairs without signed material", async () => {
  const configDir = await testTemp("batch-log-cfg-");
  const cwdDir = await testTemp("batch-log-cwd-");
  const fsLike = await enrolled(configDir);
  await writePng(cwdDir, "still.png", "log-bytes");
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  const statePath = path.join(cwdDir, "upload-state.json");
  const { logger, events } = createMemoryLogger({ command: ["media", "upload-batch"] });
  const backend = batchTransport();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  try {
    const result = await runMediaUploadBatch({
      runtime: {
        argv: [],
        settings: fsLike.settings,
        stdout,
        stderr,
        now: () => new Date("2026-08-14T17:00:00.000Z"),
        sleep: async () => undefined,
        homedir: fsLike.homedir,
        cwd: () => cwdDir,
        fs: fsLike,
        logger,
        signedRawPut: async () => ({ status: 200 }),
      },
      client: new ApiClient({ transport: backend.transport, token: TOKEN, logger }),
      manifestPath: manifest,
      statePath,
      apiUrl: API_URL,
      projectId: PROJECT_ID,
      concurrency: 1,
      transcodeOptions: DEFAULT_TRANSCODE,
      noTranscode: true,
      reporter: silentProgressReporter(),
      json: true,
      noProgress: true,
    });
    assert.equal(result.exitCode, ExitCode.Success);
    const tags = events.map((event) => event.tag);
    assert.ok(tags.includes("media_upload_batch"));
    assert.ok(tags.includes("media_upload_batch_item"));
    const itemEvents = events.filter((event) => event.tag === "media_upload_batch_item");
    assert.deepEqual(
      itemEvents.map((event) => event.phase),
      ["start", "finish"],
    );
    assert.equal(events.some((event) => event.phase === "progress"), false);
    const itemFinish = events.find((event) => event.tag === "media_upload_batch_item" && event.phase === "finish");
    assert.ok(itemFinish?.id?.startsWith("med_"));
    const serialized = JSON.stringify(events);
    assert.doesNotMatch(serialized, /storage\.example\.invalid|signature=|eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokid|Bearer /i);
    const key = backend.declareKeys()[0];
    assert.equal(key, deriveBatchIdempotencyKey(createHash("sha256").update("log-bytes").digest("hex")));
  } finally {
    stdout.end();
    stderr.end();
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

// One row per page puts the matching media on the second page of the list.
for (const pageSize of [undefined, 1]) test(`409 resource_conflict on a terminal operation recovers the media id from the list${pageSize === undefined ? "" : " across pages"}`, async () => {
  const configDir = await testTemp("batch-409-recover-cfg-");
  const cwdDir = await testTemp("batch-409-recover-cwd-");
  const fsLike = await enrolled(configDir);
  const bytes = Buffer.from("recover-bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(cwdDir, "still.png"), bytes);
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  const statePath = path.join(cwdDir, "upload-state.json");
  const transport = new FakeTransport();
  const declareKeys: string[] = [];
  transport.on("POST", "/api/media/uploads", (req): TransportResponse => {
    declareKeys.push(req.headers?.["idempotency-key"] ?? "");
    return {
      status: 409,
      headers: { "content-type": "application/problem+json" },
      body: {
        status: 409,
        code: "resource_conflict",
        title: "Resource state conflicts with the request",
        detail: "operation is terminal",
      },
    };
  });
  const recovered = {
    id: "med_RECOVEREDAAAAAAAAAAAAAAAA",
    filename: "still.png",
    primitive: "image",
    content_type: "image/png",
    operation_id: "op_RECOVERED",
    sha256: digest,
    bytes: bytes.length,
    width: 1,
    height: 1,
    revision: 3,
    state: "ready",
    created_at: "2026-08-14T17:00:00.000Z",
    updated_at: "2026-08-14T17:00:01.000Z",
  };
  const listed = [{ ...recovered, id: "med_OTHERAAAAAAAAAAAAAAAAAAAA", sha256: "0".repeat(64) }, recovered];
  transport.on("GET", "/api/media", (req) => pageSize === undefined
    ? { status: 200, headers: {}, body: { items: listed } }
    : listPage(req, listed, pageSize));
  transport.on("GET", `/api/media/${recovered.id}`, () => ({
    status: 200, headers: {}, body: { ...recovered, context: { text: "Test context." } },
  }));
  try {
    const result = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--state", statePath, "--no-transcode", "--no-progress", "--concurrency", "1"],
      transport,
      { configDir, cwdDir, fs: fsLike },
    );
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const envelope = JSON.parse(result.stdout) as { data: { accepted: number; failed: unknown[] } };
    assert.equal(envelope.data.accepted, 1);
    assert.equal(envelope.data.failed.length, 0);
    assert.equal(declareKeys.length, 1);
    assert.equal(declareKeys[0], deriveBatchIdempotencyKey(digest, 0, "Test context."));
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      items: Record<string, { media_id: string; revision?: number }>;
    };
    assert.equal(state.items[digest]?.media_id, "med_RECOVEREDAAAAAAAAAAAAAAAA");
    assert.equal(state.items[digest]?.revision, 3);
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

// Older servers said "operation is terminal"; current ones say the upload already finished.
for (const finished of [
  "operation is terminal",
  "This upload already finished, so it takes no more bytes or commits; start a new upload to send the file again.",
]) test(`409 resource_conflict "${finished.slice(0, 32)}" re-declares with a fresh key when no media exists`, async () => {
  const configDir = await testTemp("batch-409-rekey-cfg-");
  const cwdDir = await testTemp("batch-409-rekey-cwd-");
  const fsLike = await enrolled(configDir);
  const bytes = Buffer.from("rekey-bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(cwdDir, "still.png"), bytes);
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  const statePath = path.join(cwdDir, "upload-state.json");
  const transport = new FakeTransport();
  const declareKeys: string[] = [];
  const operations = new Map<string, Operation>();
  transport.on("POST", "/api/media/uploads", (req): TransportResponse => {
    const key = req.headers?.["idempotency-key"] ?? "";
    declareKeys.push(key);
    if (declareKeys.length === 1) {
      return {
        status: 409,
        headers: { "content-type": "application/problem+json" },
        body: {
          status: 409,
          code: "resource_conflict",
          title: "Resource state conflicts with the request",
          detail: finished,
        },
      };
    }
    const declaration = req.body as MediaUploadDeclaration;
    const operation: Operation = {
      id: "op_rekey",
      kind: "media.upload",
      state: "queued",
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:00.000Z",
    };
    operations.set(operation.id, {
      ...operation,
      state: "succeeded",
      result: { media_id: "med_REKEYEDAAAAAAAAAAAAAAAAAA", revision: 1 },
    });
    return {
      status: 201,
      headers: { "cache-control": "private, no-store" },
      body: {
        id: "upload_rekey",
        operation,
        upload_url: "https://storage.example.invalid/signed/object",
        method: "PUT",
        headers: { "content-type": declaration.content_type },
        expires_at: "2099-08-14T17:05:00.000Z",
      },
    };
  });
  transport.on("GET", "/api/media", () => ({ status: 200, headers: {}, body: { items: [] } }));
  transport.on("POST", /^\/api\/media\/uploads\/[^/]+\/commit$/, () => ({
    status: 202,
    headers: {},
    body: operations.get("op_rekey"),
  }));
  transport.on("GET", /^\/api\/operations\/[^/]+$/, () => ({
    status: 200,
    headers: {},
    body: operations.get("op_rekey"),
  }));
  try {
    const result = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--state", statePath, "--no-transcode", "--no-progress", "--concurrency", "1"],
      transport,
      { configDir, cwdDir, fs: fsLike, signedRawPut: async () => ({ status: 200 }) },
    );
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const envelope = JSON.parse(result.stdout) as { data: { accepted: number; failed: unknown[]; attempts: number } };
    assert.equal(envelope.data.accepted, 1);
    assert.equal(envelope.data.failed.length, 0);
    assert.equal(declareKeys.length, 2);
    assert.equal(declareKeys[0], deriveBatchIdempotencyKey(digest, 0, "Test context."));
    assert.equal(declareKeys[1], deriveBatchIdempotencyKey(digest, 1, "Test context."));
    assert.notEqual(declareKeys[0], declareKeys[1]);
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      items: Record<string, { media_id: string; attempt?: number; idempotency_key?: string }>;
    };
    assert.equal(state.items[digest]?.media_id, "med_REKEYEDAAAAAAAAAAAAAAAAAA");
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("declare records the operation id in state before the signed PUT", async () => {
  const configDir = await testTemp("batch-op-before-put-cfg-");
  const cwdDir = await testTemp("batch-op-before-put-cwd-");
  const fsLike = await enrolled(configDir);
  const bytes = Buffer.from("inflight-bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(path.join(cwdDir, "still.png"), bytes);
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  const statePath = path.join(cwdDir, "upload-state.json");
  const backend = batchTransport();
  try {
    const result = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--state", statePath, "--no-transcode", "--no-progress", "--concurrency", "1"],
      backend.transport,
      {
        configDir,
        cwdDir,
        fs: fsLike,
        signedRawPut: async () => {
          throw new Error("signed put interrupted");
        },
      },
    );
    assert.notEqual(result.code, ExitCode.Success);
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      items: Record<string, { media_id?: string; operation_id?: string; idempotency_key?: string }>;
    };
    assert.equal(state.items[digest]?.media_id, undefined);
    assert.match(state.items[digest]?.operation_id ?? "", /^op_/);
    assert.equal(state.items[digest]?.idempotency_key, deriveBatchIdempotencyKey(digest, 0, "Test context."));
    // The state file resumes this upload, so a failed transfer never cancels it.
    assert.equal(backend.transport.calls.some((call) => call.path.endsWith("/cancel")), false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("media upload-batch accepts automatic state and rejects a bad concurrency", async () => {
  const configDir = await testTemp("batch-usage-cfg-");
  const cwdDir = await testTemp("batch-usage-cwd-");
  const fsLike = await enrolled(configDir);
  await writePng(cwdDir, "still.png", "x");
  const manifest = await writeManifest(cwdDir, [path.join(cwdDir, "still.png")]);
  try {
    const missing = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--no-transcode"],
      new FakeTransport(),
      { configDir, cwdDir, fs: fsLike },
    );
    assert.notEqual(missing.code, ExitCode.Usage);
    assert.doesNotMatch(missing.stdout, /requires --state/);
    const bad = await withRuntime(
      ["--json", "media", "upload-batch", "--context", "Test context.", manifest, "--state", "s.json", "--concurrency", "9", "--no-transcode"],
      new FakeTransport(),
      { configDir, cwdDir, fs: fsLike },
    );
    assert.equal(bad.code, ExitCode.Usage);
    assert.match(bad.stdout, /concurrency must be a whole number from 1 to 8/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("batch uploads resume from automatic private state without --state", async () => {
  const configDir = await testTemp("batch-auto-cfg-");
  const cwdDir = await testTemp("batch-auto-cwd-");
  const fsLike = await enrolled(configDir);
  try {
    const file = await writePng(cwdDir, "one.png", "one-bytes");
    const manifest = await writeManifest(cwdDir, [file]);
    const argv = ["media", "upload-batch", "--context", "Test context.", manifest, "--no-transcode", "--no-progress"];
    const first = batchTransport();
    const result = await withRuntime(argv, first.transport, {configDir,cwdDir,fs:fsLike});
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal(first.declareCount(), 1);
    const second = batchTransport();
    const resumed = await withRuntime(argv, second.transport, {configDir,cwdDir,fs:fsLike});
    assert.equal(resumed.code, ExitCode.Success, resumed.stdout);
    assert.equal(JSON.parse(resumed.stdout).data.resumed, 1);
    assert.equal(second.declareCount(), 0);
  } finally {
    await rm(configDir,{recursive:true,force:true});
    await rm(cwdDir,{recursive:true,force:true});
  }
});

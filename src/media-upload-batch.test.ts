import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
    input, control, puts, sleeps, calls: transport.calls, backend: backend.transport,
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

for (const shape of ["completed", "pending", "list"]) {
  for (const match of ["yes", "context", "folder", "denied", "missing context"]) {
    test(`unbound ${shape} recovery verifies the actual media once (${match})`, async (t) => {
      const f = await retryBatch(t);
      const media = savedMedia();
      const record = shape === "completed" ? { media_id: media.id, completed_at: "2026-08-14T17:00:00Z" }
        : { operation_id: media.operation_id, idempotency_key: deriveBatchIdempotencyKey(media.sha256) };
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
        assert.equal(data.items[0]?.outcome, shape === "completed" ? "resumed" : "accepted");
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

test("a legacy checkpoint re-declares a queued commit and honors refused operation reads first", async (t) => {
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
    if (req.path === "/api/media/uploads") return f.backend.request(req).then((answer) => ({
      ...answer, body: { ...answer.body as object, operation: op },
    }));
    if (req.path.startsWith("/api/operations/")) return replies.shift();
    if (req.path === `/api/media/${savedMedia().id}`) return { status: 200, headers: {}, body: savedMedia() };
  };
  const { data, exitCode } = await f.run();
  assert.equal(exitCode, ExitCode.Success);
  const read = "/api/operations/op_1";
  assert.deepEqual(f.calls.map((req) => req.path), [read, read, "/api/media/uploads", "/api/media/uploads/upload_1/commit", read, read, `/api/media/${savedMedia().id}`]);
  assert.equal(f.calls[2]?.headers?.["idempotency-key"], deriveBatchIdempotencyKey(digest));
  assert.deepEqual(f.sleeps, [7000, 7000]);
  assert.deepEqual([data.accepted, data.attempts, data.rate_limited, data.transfer_ms, f.puts.length], [1, 3, 1, 7, 0]);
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

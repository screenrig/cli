import { isResourceID } from "./generated/resource-ids.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Project } from "./adapters/protocol.js";
import type { ApiClient } from "./client.js";
import { withDirectoryLock, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { loggerOf } from "./log/logger.js";
import {
  assertMediaSourceUnchanged,
  cleanupPreparedMediaFile,
  createMediaSubmission,
  hashLocalMediaFile,
  mediaCommitRequested,
  prepareMediaFileForUpload,
  StoragePutError,
  SUPPORTED_MEDIA_CONTENT_TYPES,
  type HashedMediaFile,
  type MediaFileUploadInput,
  type PreparedMediaFile,
  waitForMediaOperation,
} from "./media-upload.js";
import {
  acceptedFromOperation, assertReplayableUpload, checkpointMismatch, isTerminalOperationConflict, readUploadOperation,
  unsafeUploadReplay, UPLOAD_REPLAY_WINDOW_MS, uploadReplayDeadline, UploadRecovery, type RecoverUpload,
} from "./media-upload-recovery.js";
import { silentProgressReporter, type ProgressReporter } from "./media/progress.js";
import type { TranscodeOptions } from "./media/transcode.js";
import { projectVideoBytes } from "./media/video-limit.js";
import { CliError, usageError, withDefaultHint } from "./problems.js";
import type { ProblemNext } from "./envelope.js";
import type { CliRuntime } from "./runtime.js";

export const UPLOAD_BATCH_MIN_ITEMS = 1;
export const UPLOAD_BATCH_MAX_ITEMS = 1000;
export const UPLOAD_BATCH_MAX_ATTEMPTS = 8;
export const UPLOAD_BATCH_BACKOFF_START_MS = 1000;
export const UPLOAD_BATCH_BACKOFF_CAP_MS = 30_000;
export const UPLOAD_BATCH_DEFAULT_CONCURRENCY = 4;
export const UPLOAD_BATCH_MIN_CONCURRENCY = 1;
export const UPLOAD_BATCH_MAX_CONCURRENCY = 8;

const MEDIA_TAG_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const IDEMPOTENCY_NAMESPACE = "screenrig.media.upload-batch.v1\0";

export interface UploadBatchManifestItem {
  /** Absolute path used to read bytes. */
  path: string;
  /** Path as written in the manifest, for reports. */
  displayPath: string;
  tag?: string;
  content_type?: string;
}

export interface UploadBatchStateRecord {
  media_id?: string;
  revision?: number;
  completed_at?: string;
  operation_id?: string;
  idempotency_key?: string;
  attempt?: number;
  /** SHA-256 in base64url binds the completed result without storing context. */
  request_hash?: string;
  /** The prepared request bound to this pending operation and key before PUT. */
  declaration_sha256?: string;
  /** Binds the original inputs to that declaration before it can be resumed without preparation. */
  pending_hash?: string;
  /** A confirmed transfer, bound to its declaration and upload. */
  transferred?: string;
}

export interface UploadBatchState {
  api_url: string;
  project_id: string;
  items: Record<string, UploadBatchStateRecord>;
}

export interface UploadBatchFailedItem {
  path: string;
  sha256?: string;
  problem: {
    code: string;
    status: number;
    title: string;
    detail: string;
    hint?: string;
    request_id?: string;
    retry_after_seconds?: number;
    next?: ProblemNext;
  };
}

/**
 * One row per item that reached the project, in manifest order. Counts alone
 * force a second `media list --tag` call to learn what a batch created, and a
 * batch without a tag has no way back to its ids at all.
 */
export interface UploadBatchItem {
  path: string;
  source_filename: string;
  sha256: string;
  outcome: "accepted" | "resumed";
  media_id: string;
  revision?: number;
}

export interface UploadBatchEnvelopeData {
  attempts: number;
  rate_limited: number;
  wait_ms: number;
  transfer_ms: number;
  accepted: number;
  resumed: number;
  items: UploadBatchItem[];
  failed: UploadBatchFailedItem[];
}

export interface MediaUploadBatchResult {
  data: UploadBatchEnvelopeData;
  warnings: { code: string; message: string }[];
  exitCode: ExitCode;
  human: string;
}

export interface RunMediaUploadBatchInput {
  runtime: CliRuntime;
  client: ApiClient;
  manifestPath: string;
  statePath: string;
  apiUrl: string;
  projectId?: string;
  concurrency: number;
  defaultTag?: string;
  /** The media folder every item is declared into (folder_id at declare). */
  folderId?: string;
  /** The context of every new media of the batch, sent on each declaration. */
  context?: string;
  transcodeOptions: TranscodeOptions;
  noTranscode: boolean;
  reporter: ProgressReporter;
  json: boolean;
  noProgress: boolean;
  timeoutMs?: number;
  pollMs?: number;
  random?: () => number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function deriveBatchIdempotencyKey(contentSha256: string, attempt = 0, context?: string): string {
  const hash = createHash("sha256").update(IDEMPOTENCY_NAMESPACE).update(contentSha256);
  // A replay checks the file declaration but does not compare object context.
  // Keep the original key for context-free callers and all saved declarations.
  if (context !== undefined) hash.update("\0context\0").update(JSON.stringify(context));
  if (attempt > 0) {
    hash.update("\0").update(String(attempt));
  }
  return hash.digest("base64url");
}

export function computeBackoffMs(options: {
  attemptIndex: number;
  retryAfterSeconds?: number;
  random?: () => number;
}): number {
  if (options.retryAfterSeconds !== undefined) {
    return Math.max(0, Math.ceil(options.retryAfterSeconds * 1000));
  }
  const exp = Math.min(
    UPLOAD_BATCH_BACKOFF_CAP_MS,
    UPLOAD_BATCH_BACKOFF_START_MS * 2 ** Math.max(0, options.attemptIndex),
  );
  const unit = options.random?.() ?? Math.random();
  const clamped = Number.isFinite(unit) ? Math.min(1, Math.max(0, unit)) : 0;
  // Equal jitter: at least half the exponential delay, never a fixed 30 s.
  return Math.floor(exp * (0.5 + 0.5 * clamped));
}

/** Storage already retries buffered PUTs. Allow one fresh session per file,
 * independently of the remaining attempts for API reads and writes. */
export function uploadRetryPolicy() {
  let renewed = false;
  return (error: unknown): error is CliError => {
    if (error instanceof StoragePutError) {
      if (!error.renewable || renewed) return false;
      renewed = true;
      return true;
    }
    // A failed or cancelled operation can itself report a 5xx. Repeating
    // its successful status read cannot change that terminal result.
    if (!(error instanceof CliError) || error.exitCode === ExitCode.OperationFailed) return false;
    return error.problem.retryable !== false && (error.problem.status === 429 || error.problem.status >= 500);
  };
}

async function backoff(input: RunMediaUploadBatchInput, data: UploadBatchEnvelopeData, attemptIndex: number, error: CliError) {
  const waitMs = computeBackoffMs({ attemptIndex, retryAfterSeconds: error.problem.retry_after_seconds, random: input.random });
  data.wait_ms += waitMs;
  if (waitMs > 0) await input.runtime.sleep(waitMs);
}

/** Share the entire plan lookup, including waits and a final refusal, for this
 * batch only. A later invocation may try again with the same client. */
function batchVideoLimit(input: RunMediaUploadBatchInput, data: UploadBatchEnvelopeData) {
  let limit: Promise<number> | undefined;
  return () => limit ??= read();

  async function read() {
    const shouldRetry = uploadRetryPolicy();
    for (let loop = 0; ; loop += 1) {
      try {
        return await projectVideoBytes(input.client);
      } catch (error) {
        if (error instanceof CliError && error.problem.status === 429) data.rate_limited += 1;
        if (!shouldRetry(error) || loop + 1 >= UPLOAD_BATCH_MAX_ATTEMPTS) throw error;
        await backoff(input, data, loop, error);
      }
    }
  }
}

function compactProblem(error: CliError): UploadBatchFailedItem["problem"] {
  const problem = withDefaultHint(error.problem);
  return {
    code: problem.code,
    status: problem.status,
    title: problem.title,
    detail: problem.detail,
    ...(problem.hint ? { hint: problem.hint } : {}),
    ...(problem.request_id ? { request_id: problem.request_id } : {}),
    ...(problem.next ? { next: problem.next } : {}),
    ...(typeof error.problem.retry_after_seconds === "number"
      ? { retry_after_seconds: error.problem.retry_after_seconds }
      : {}),
  };
}

function toCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }
  return usageError(error instanceof Error ? error.message : "Media upload-batch item failed.");
}

export function parseUploadBatchManifest(input: unknown, manifestDir: string): UploadBatchManifestItem[] {
  const rec = asRecord(input);
  if (!rec || !Array.isArray(rec.items) || Object.keys(rec).some((key) => key !== "items")) {
    throw usageError('media upload-batch manifest must be { "items": [ { "path": "./a.png" } ] }.');
  }
  if (rec.items.length < UPLOAD_BATCH_MIN_ITEMS || rec.items.length > UPLOAD_BATCH_MAX_ITEMS) {
    throw usageError(`media upload-batch manifest must contain ${UPLOAD_BATCH_MIN_ITEMS} to ${UPLOAD_BATCH_MAX_ITEMS} items.`);
  }
  const items: UploadBatchManifestItem[] = [];
  for (const [index, raw] of rec.items.entries()) {
    const item = asRecord(raw);
    if (!item || typeof item.path !== "string" || item.path.trim().length === 0) {
      throw usageError(`media upload-batch item ${index + 1} requires a non-empty path.`);
    }
    for (const key of Object.keys(item)) {
      if (key !== "path" && key !== "tag" && key !== "content_type") {
        throw usageError(`media upload-batch item ${index + 1} has an unsupported field.`);
      }
    }
    let tag: string | undefined;
    if (item.tag !== undefined) {
      if (typeof item.tag !== "string" || !MEDIA_TAG_PATTERN.test(item.tag)) {
        throw usageError(`media upload-batch item ${index + 1} tag must be 1 to 32 letters or digits.`);
      }
      tag = item.tag;
    }
    let contentType: string | undefined;
    if (item.content_type !== undefined) {
      if (typeof item.content_type !== "string" || !(SUPPORTED_MEDIA_CONTENT_TYPES as readonly string[]).includes(item.content_type)) {
        throw usageError(`media upload-batch item ${index + 1} content_type is not a supported media type.`);
      }
      contentType = item.content_type;
    }
    const resolved = path.resolve(manifestDir, item.path);
    items.push({
      path: resolved,
      displayPath: item.path,
      ...(tag ? { tag } : {}),
      ...(contentType ? { content_type: contentType } : {}),
    });
  }
  return items;
}

function parseStateRecord(value: unknown): UploadBatchStateRecord | undefined {
  const rec = asRecord(value);
  if (!rec) {
    return undefined;
  }
  const record: UploadBatchStateRecord = {};
  if (typeof rec.media_id === "string" && rec.media_id.length > 0) {
    record.media_id = rec.media_id;
  }
  if (typeof rec.completed_at === "string" && rec.completed_at.length > 0) {
    record.completed_at = rec.completed_at;
  }
  if (typeof rec.revision === "number" && Number.isInteger(rec.revision)) {
    record.revision = rec.revision;
  }
  if (typeof rec.operation_id === "string" && rec.operation_id.length > 0) {
    record.operation_id = rec.operation_id;
  }
  if (typeof rec.idempotency_key === "string" && rec.idempotency_key.length > 0) {
    record.idempotency_key = rec.idempotency_key;
  }
  if (typeof rec.attempt === "number" && Number.isInteger(rec.attempt) && rec.attempt >= 0) {
    record.attempt = rec.attempt;
  }
  if (rec.declaration_sha256 !== undefined) {
    if (!record.idempotency_key || typeof rec.declaration_sha256 !== "string" || !SHA256_PATTERN.test(rec.declaration_sha256)) return undefined;
    record.declaration_sha256 = rec.declaration_sha256;
  }
  if (rec.pending_hash !== undefined) {
    if (record.media_id || !record.operation_id || !record.declaration_sha256 ||
        typeof rec.pending_hash !== "string" || !/^[\w-]{43}$/.test(rec.pending_hash)) return undefined;
    record.pending_hash = rec.pending_hash;
  }
  if (rec.transferred !== undefined) {
    if (!record.operation_id || !record.idempotency_key || typeof rec.transferred !== "string" || !SHA256_PATTERN.test(rec.transferred)) return undefined;
    record.transferred = rec.transferred;
  }
  if (record.media_id) {
    if (!record.completed_at || !isResourceID(record.media_id, "media")) return undefined;
    if (rec.request_hash !== undefined) {
      if (typeof rec.request_hash !== "string" || !/^[\w-]{43}$/.test(rec.request_hash)) return undefined;
      record.request_hash = rec.request_hash;
    }
    return record;
  }
  if (record.operation_id || record.idempotency_key) {
    return record;
  }
  return undefined;
}

export function parseUploadBatchState(input: unknown): UploadBatchState {
  const rec = asRecord(input);
  if (!rec || typeof rec.api_url !== "string" || rec.api_url.length === 0) {
    throw usageError("media upload-batch state file is missing api_url.");
  }
  if (typeof rec.project_id !== "string" || rec.project_id.length === 0) {
    throw usageError("media upload-batch state file is missing project_id.");
  }
  const itemsRec = asRecord(rec.items);
  if (!itemsRec) {
    throw usageError("media upload-batch state file must map content SHA-256 digests under items.");
  }
  const items: Record<string, UploadBatchStateRecord> = {};
  for (const [digest, raw] of Object.entries(itemsRec)) {
    if (!SHA256_PATTERN.test(digest)) {
      throw usageError("media upload-batch state file has a key that is not a SHA-256 digest.");
    }
    const record = parseStateRecord(raw);
    if (!record) {
      throw usageError("media upload-batch state file has an incomplete item record.");
    }
    items[digest] = record;
  }
  return { api_url: rec.api_url.replace(/\/+$/, ""), project_id: rec.project_id, items };
}

function emptyState(apiUrl: string, projectId: string): UploadBatchState {
  return { api_url: apiUrl.replace(/\/+$/, ""), project_id: projectId, items: {} };
}

// While a large batch is running, checkpoints can reference immutable groups
// of receipts in the same directory. Bind each name to this state file and
// its exact contents. Never accept a path from a checkpoint.
function historyDigest(statePath: string, body: string): string {
  return createHash("sha256").update(path.basename(statePath)).update("\0").update(body).digest("hex");
}

function historyPath(statePath: string, digest: string): string {
  return path.join(path.dirname(statePath), `.screenrig-upload-${digest}.json`);
}

interface StoredState {
  state: UploadBatchState;
  history: string[];
  privateMode: boolean;
}

async function readStateFile(statePath: string, fsLike: ConfigFs, digest?: string): Promise<StoredState | undefined> {
  let handle;
  try {
    handle = await fsLike.open(digest ? historyPath(statePath, digest) : statePath, "r");
  } catch (error) {
    if (!digest && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw usageError(digest ? "Cannot read media upload-batch receipt history." : "Cannot read media upload-batch state file.");
  }
  try {
    const body = await handle.readFile("utf8");
    if (digest && historyDigest(statePath, body) !== digest) {
      throw usageError("Media upload-batch receipt history does not match its checkpoint.");
    }
    if (!digest && body.trim().length === 0) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw usageError("media upload-batch state file is not valid JSON.");
    }
    const envelope = asRecord(parsed);
    const history = envelope?.history;
    if (history !== undefined && (digest || !Array.isArray(history) || history.length === 0 ||
        history.some(hash => typeof hash !== "string" || !SHA256_PATTERN.test(hash)) ||
        new Set(history).size !== history.length)) {
      throw usageError("Invalid media upload-batch receipt history.");
    }
    const state = parseUploadBatchState(history === undefined ? parsed : envelope?.checkpoint);
    return { state, history: history ?? [], privateMode: ((await handle.stat()).mode & 0o777) === 0o600 };
  } finally {
    await handle.close();
  }
}

async function fsyncDir(dir: string, fsLike: ConfigFs): Promise<void> {
  const handle = await fsLike.open(dir, "r");
  try {
    await handle.sync();
  } catch {
    // Directory fsync is best-effort on filesystems that reject it.
  } finally {
    await handle.close();
  }
}

export async function writeUploadBatchStateAtomic(
  statePath: string,
  state: UploadBatchState | { checkpoint: UploadBatchState; history: string[] },
  fsLike: ConfigFs,
  nowMs: number,
  onSnapshot?: () => void,
): Promise<void> {
  await writeSnapshot(statePath, () => {
    onSnapshot?.();
    return `${JSON.stringify(state)}\n`;
  }, fsLike, nowMs);
}

async function writeSnapshot(
  statePath: string,
  snapshot: () => string,
  fsLike: ConfigFs,
  nowMs: number,
): Promise<void> {
  const dir = path.dirname(statePath);
  const tmp = `${statePath}.${process.pid}.${nowMs}.tmp`;
  try {
    await fsLike.mkdir(dir, { recursive: true });
    const handle = await fsLike.open(tmp, "w", 0o600);
    try {
      // All updates through open can share the write. Take the snapshot
      // synchronously before yielding to another worker.
      await handle.writeFile(snapshot(), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsLike.chmod(tmp, 0o600);
    await fsLike.rename(tmp, statePath);
    await fsLike.chmod(statePath, 0o600);
    await fsyncDir(dir, fsLike);
  } catch (error) {
    await fsLike.rm(tmp, { force: true }).catch(() => undefined);
    if (error instanceof CliError) {
      throw error;
    }
    throw usageError("Cannot write media upload-batch state file.");
  }
}

type SaveItem = (sha256: string, record: UploadBatchStateRecord) => Promise<void>;

async function consolidate(input: RunMediaUploadBatchInput, state: UploadBatchState, history: string[]): Promise<void> {
  await writeUploadBatchStateAtomic(input.statePath, state, input.runtime.fs, input.runtime.now().getTime());
  // Only the new, durable, self-contained file makes the older groups redundant.
  for (const hash of history) {
    await input.runtime.fs.rm(historyPath(input.statePath, hash), { force: true });
  }
}

async function loadState(input: RunMediaUploadBatchInput, projectId: string): Promise<UploadBatchState> {
  const existing = await readStateFile(input.statePath, input.runtime.fs);
  const apiUrl = input.apiUrl.replace(/\/+$/, "");
  const state = existing?.state ?? emptyState(apiUrl, projectId);
  if (state.api_url !== apiUrl || state.project_id !== projectId) {
    throw usageError(
      "media upload-batch state file belongs to a different project or API URL. Use a separate --state file; do not share one across projects.",
    );
  }
  const history = existing?.history ?? [];
  for (const hash of history) {
    const group = await readStateFile(input.statePath, input.runtime.fs, hash);
    if (!group || group.state.api_url !== apiUrl || group.state.project_id !== projectId ||
        Object.keys(group.state.items).some(key => key in state.items)) {
      throw usageError("Media upload-batch receipt history conflicts with its checkpoint.");
    }
    Object.assign(state.items, group.state.items);
  }
  if (!existing?.privateMode || history.length) await consolidate(input, state, history);
  return state;
}

/**
 * Workers waiting behind a write share the next snapshot. A worker only
 * proceeds once the snapshot containing its update is durable, including
 * when another worker finishes during the rename or directory sync.
 */
function batchWriter(input: RunMediaUploadBatchInput, state: UploadBatchState, pending: Map<string, PendingItem>) {
  const checkpoint: UploadBatchState = { ...state, items: {} };
  const history: string[] = [];
  const settled = new Set<string>();
  if (pending.size) {
    for (const [key, record] of Object.entries(state.items)) {
      checkpoint.items[key] = record;
      if (!pending.has(key)) settled.add(key);
    }
  }
  let tail = Promise.resolve();
  let queued: Promise<void> | undefined;
  const flush = async () => {
    // Active declarations stay in the checkpoint until their owner completes.
    // Bound repeated serialization even for a thousand new successes. A group
    // is durable before the first checkpoint that references it.
    if (settled.size >= 128) {
      const items: UploadBatchState["items"] = {};
      for (const key of settled) items[key] = state.items[key]!;
      const body = `${JSON.stringify({ ...state, items })}\n`;
      const hash = historyDigest(input.statePath, body);
      await writeSnapshot(historyPath(input.statePath, hash), () => body, input.runtime.fs, input.runtime.now().getTime());
      history.push(hash);
      // Other workers can settle while the group is being written.
      for (const key of Object.keys(items)) {
        delete checkpoint.items[key];
        settled.delete(key);
      }
    }
    // A partial checkpoint must not look like a complete state file to a
    // client that doesn't know how to restore the archived receipts.
    await writeUploadBatchStateAtomic(input.statePath, history.length ? { checkpoint, history } : checkpoint,
      input.runtime.fs, input.runtime.now().getTime(), () => { queued = undefined; });
  };
  const save: SaveItem = (sha256, record) => {
    state.items[sha256] = record;
    checkpoint.items[sha256] = record;
    if (record.media_id) settled.add(sha256);
    if (!queued) {
      const write = tail.then(flush);
      queued = write;
      // Reject every worker in the failed write, but let later writes run.
      // An open failure happens before the snapshot callback.
      tail = write.catch(() => { if (queued === write) queued = undefined; });
    }
    return queued;
  };
  return {
    save,
    async finish() {
      if (history.length) await consolidate(input, state, history);
    },
  };
}

async function resolveProjectId(client: ApiClient, configured?: string): Promise<string> {
  if (typeof configured === "string" && configured.length > 0) {
    return configured;
  }
  const response = await client.call({ method: "GET", path: "/api/project" });
  const id = (response.body as Project | undefined)?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw usageError("Cannot bind the upload-batch state file because the project id is unavailable.");
  }
  return id;
}

async function mapPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let next = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) {
        return;
      }
      await worker(items[index]!);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  try {
    await Promise.all(workers);
  } catch (error) {
    // No worker may still be writing the state file when a caller restarts.
    next = items.length;
    await Promise.allSettled(workers);
    throw error;
  }
}

function writeBatchProgress(
  input: RunMediaUploadBatchInput,
  data: UploadBatchEnvelopeData,
  total: number,
): void {
  if (input.noProgress) {
    return;
  }
  if (input.json) {
    input.runtime.stderr.write(
      `${JSON.stringify({
        event: "upload_batch_progress",
        accepted: data.accepted,
        resumed: data.resumed,
        failed: data.failed.length,
        total,
        attempts: data.attempts,
        rate_limited: data.rate_limited,
      })}\n`,
    );
    return;
  }
  input.runtime.stderr.write(
    `screenrig: media upload-batch accepted ${data.accepted}/${total} resumed ${data.resumed} failed ${data.failed.length}\n`,
  );
}

function humanReport(data: UploadBatchEnvelopeData): string {
  const lines = [
    "Media upload-batch",
    `accepted: ${data.accepted}`,
    `resumed: ${data.resumed}`,
    `failed: ${data.failed.length}`,
    `attempts: ${data.attempts}`,
    `rate_limited: ${data.rate_limited}`,
    `wait_ms: ${data.wait_ms}`,
    `transfer_ms: ${data.transfer_ms}`,
  ];
  for (const item of data.items) {
    lines.push(`item: ${item.source_filename} ${item.media_id} ${item.outcome}`);
  }
  for (const item of data.failed) {
    lines.push(`failed_item: ${path.basename(item.path)} ${item.problem.code}/${item.problem.status}`);
  }
  return lines.join("\n");
}

function exitCodeForFailures(failed: UploadBatchFailedItem[]): ExitCode {
  if (failed.length === 0) {
    return ExitCode.Success;
  }
  const last = failed[failed.length - 1];
  if (!last) {
    return ExitCode.Unexpected;
  }
  if (last.problem.status === 429) {
    return ExitCode.RateLimited;
  }
  if (last.problem.status >= 500) {
    return ExitCode.Server;
  }
  if (last.problem.code === "usage_error") {
    return ExitCode.Usage;
  }
  return ExitCode.Client;
}

interface PendingItem extends HashedMediaFile {
  index: number;
  duplicates: number[];
  sourcePath: string;
  displayPath: string;
  tag?: string;
  content_type?: string;
  operationId?: string;
  idempotencyKey?: string;
  attempt?: number;
  declarationSha256?: string;
  pendingHash?: string;
  transferred?: string;
  completedId?: string;
}

// The choices that affect preparation, in the order used by existing receipts.
function requestInputs(input: RunMediaUploadBatchInput, item: PendingItem) {
  const { codec, maxFps, webpQuality, maxEdge, preset, noAudio } = input.transcodeOptions;
  return [
    item.sha256, path.basename(item.sourcePath), item.tag, item.content_type, input.folderId, input.context,
    input.noTranscode ? null : [codec, maxFps, webpQuality, maxEdge, preset, !!noAudio],
  ];
}

function completedRequest(input: RunMediaUploadBatchInput, item: PendingItem, mediaId: string, operationId?: string, revision?: number): string {
  return createHash("sha256").update(JSON.stringify([...requestInputs(input, item), mediaId, operationId, revision])).digest("base64url");
}

export async function runMediaUploadBatch(input: RunMediaUploadBatchInput): Promise<MediaUploadBatchResult> {
  const logger = loggerOf(input.runtime);
  return logger.withLocal({ op: "media.upload.batch", message: "media upload-batch" }, async () => {
    const manifestText = await readManifestFile(input.manifestPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestText);
    } catch {
      throw usageError("Cannot parse media upload-batch manifest JSON.");
    }
    const manifestDir = path.dirname(input.manifestPath);
    const manifestItems = parseUploadBatchManifest(parsed, manifestDir);
    const projectId = await resolveProjectId(input.client, input.projectId);
    // Loading can consolidate history and unlink its old groups. Hold the
    // same lock through the last write, including while workers back off.
    await input.runtime.fs.mkdir(path.dirname(input.statePath), { recursive: true, mode: 0o700 });
    return withDirectoryLock(`${input.statePath}.lock`, input.runtime.fs,
      { sleep: input.runtime.sleep, now: () => input.runtime.now().getTime(), maxWaitMs: 0 },
      () => usageError("Another process is already using this upload-batch state file. Retry after it finishes."),
      () => upload(manifestItems, projectId));
  });

  async function upload(manifestItems: UploadBatchManifestItem[], projectId: string): Promise<MediaUploadBatchResult> {
    const boundInput = { ...input, projectId };
    const recovery = new UploadRecovery(input.client, projectId);
    const state = await loadState(input, projectId);

    const data: UploadBatchEnvelopeData = {
      attempts: 0,
      rate_limited: 0,
      wait_ms: 0,
      transfer_ms: 0,
      accepted: 0,
      resumed: 0,
      items: [],
      failed: [],
    };
    // Manifest order, filled as outcomes land so concurrency does not shuffle it.
    const ordered: UploadBatchItem[] = [];
    const pending = new Map<string, PendingItem>();
    const total = manifestItems.length;
    const warnings: { code: string; message: string }[] = [];

    const resume = async (index: number, sha256: string, mediaId: string, revision?: number) => {
      const item = manifestItems[index]!;
      data.resumed += 1;
      ordered[index] = {
        path: item.displayPath, source_filename: path.basename(item.path), sha256,
        outcome: "resumed", media_id: mediaId, ...(revision !== undefined ? { revision } : {}),
      };
      await logger.withLocal(
        { op: "media.upload.batch.item", message: path.basename(item.path), quiet: true, id: mediaId },
        async (span) => { span.finish({ id: mediaId, params: { outcome: "resumed" } }); },
      );
    };
    for (const [index, item] of manifestItems.entries()) {
      let hashed: HashedMediaFile;
      try {
        hashed = await hashLocalMediaFile(item.path);
      } catch (error) {
        const problem = toCliError(error);
        data.failed.push({ path: item.displayPath, problem: compactProblem(problem) });
        await logger.withLocal(
          { op: "media.upload.batch.item", message: path.basename(item.path), quiet: true },
          async (span) => {
            span.error(problem);
          },
        );
        continue;
      }
      const { sha256 } = hashed;
      const record = state.items[sha256];
      const first = pending.get(sha256);
      if (first) {
        // A duplicate inherits the outcome only after the first upload finishes.
        if (first.tag !== (item.tag ?? input.defaultTag) || first.content_type !== item.content_type ||
            path.extname(first.sourcePath).toLowerCase() !== path.extname(item.path).toLowerCase()) {
          data.failed.push({ path: item.displayPath, sha256, problem: compactProblem(checkpointMismatch()) });
        } else {
          first.duplicates.push(index);
        }
        continue;
      }
      pending.set(sha256, {
        index, duplicates: [],
        sourcePath: item.path,
        displayPath: item.displayPath,
        ...hashed,
        tag: item.tag ?? input.defaultTag,
        content_type: item.content_type,
        ...(record?.operation_id ? { operationId: record.operation_id } : {}),
        ...(record?.media_id ? { completedId: record.media_id } : {}),
        ...(record?.idempotency_key ? { idempotencyKey: record.idempotency_key } : {}),
        ...(record?.attempt !== undefined ? { attempt: record.attempt } : {}),
        ...(record?.declaration_sha256 ? { declarationSha256: record.declaration_sha256 } : {}),
        ...(record?.pending_hash ? { pendingHash: record.pending_hash } : {}),
        ...(record?.transferred ? { transferred: record.transferred } : {}),
      });
    }
    // Keep confirmed files out of the worker pool, including their aliases.
    for (const item of pending.values()) {
      const record = state.items[item.sha256];
      if (!record?.media_id || !record.request_hash) continue;
      const matches = record.request_hash === completedRequest(input, item, record.media_id, record.operation_id, record.revision);
      for (const index of [item.index, ...item.duplicates]) {
        if (matches) await resume(index, item.sha256, record.media_id, record.revision);
        else data.failed.push({ path: manifestItems[index]!.displayPath, sha256: item.sha256, problem: compactProblem(checkpointMismatch()) });
      }
      pending.delete(item.sha256);
    }
    writeBatchProgress(input, data, total);

    const { save, finish } = batchWriter(input, state, pending);
    const videoLimit = batchVideoLimit(boundInput, data);
    await mapPool([...pending.values()], input.concurrency, async (item) => {
      await logger.withLocal(
        { op: "media.upload.batch.item", message: path.basename(item.sourcePath), quiet: true },
        async (span) => {
          const outcome = await uploadPendingItem(boundInput, item, data, save, recovery, videoLimit);
          if (outcome.kind === "accepted") {
            await save(item.sha256, {
              media_id: outcome.mediaId,
              request_hash: completedRequest(input, item, outcome.mediaId, outcome.operationId, outcome.revision),
              completed_at: state.items[item.sha256]?.completed_at ?? input.runtime.now().toISOString(),
              ...(outcome.revision !== undefined ? { revision: outcome.revision } : {}),
              ...(outcome.operationId ? { operation_id: outcome.operationId } : {}),
            });
            const result = item.completedId ? "resumed" : "accepted";
            data[result] += 1;
            ordered[item.index] = {
              path: item.displayPath,
              source_filename: path.basename(item.sourcePath),
              sha256: item.sha256,
              outcome: result,
              media_id: outcome.mediaId,
              ...(outcome.revision !== undefined ? { revision: outcome.revision } : {}),
            };
            for (const index of item.duplicates) await resume(index, item.sha256, outcome.mediaId, outcome.revision);
            span.finish({ id: outcome.mediaId, params: { outcome: result } });
            for (const warning of outcome.warnings) {
              warnings.push({ code: warning.code, message: `${path.basename(item.sourcePath)}: ${warning.message}` });
            }
          } else {
            const problem = compactProblem(outcome.error);
            for (const index of [item.index, ...item.duplicates]) {
              data.failed.push({ path: manifestItems[index]!.displayPath, sha256: item.sha256, problem });
            }
            span.error(outcome.error);
          }
          writeBatchProgress(input, data, total);
        },
      );
    });

    await finish();
    data.items = ordered.filter(Boolean);
    return {
      data,
      warnings,
      exitCode: exitCodeForFailures(data.failed),
      human: humanReport(data),
    };
  }
}

async function readManifestFile(manifestPath: string): Promise<string> {
  try {
    return await readFile(manifestPath, "utf8");
  } catch {
    throw usageError("Cannot read media upload-batch manifest.");
  }
}

type ItemOutcome =
  | { kind: "accepted"; mediaId: string; revision?: number; operationId?: string; warnings: { code: string; message: string }[] }
  | { kind: "failed"; error: CliError };

type UploadStep =
  | { kind: "resume"; operationId: string }
  | { kind: "verify"; mediaId: string }
  | { kind: "wait"; operationId: string }
  | { kind: "submit"; submission?: ReturnType<typeof createMediaSubmission> }
  | { kind: "recover"; conflict?: CliError; lookup: RecoverUpload };

async function uploadPendingItem(
  input: RunMediaUploadBatchInput,
  item: PendingItem,
  data: UploadBatchEnvelopeData,
  save: SaveItem,
  recovery: UploadRecovery,
  videoLimit: () => Promise<number>,
): Promise<ItemOutcome> {
  const transcodeWarnings = (messages: string[] | undefined): { code: string; message: string }[] =>
    (messages ?? []).map((message) => ({ code: "transcode_warning", message }));
  const uploadInput: MediaFileUploadInput = {
    runtime: input.runtime,
    client: input.client,
    sourcePath: item.sourcePath,
    explicitContentType: item.content_type,
    tag: item.tag,
    ...(input.folderId ? { folderId: input.folderId } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    transcodeOptions: input.transcodeOptions,
    noTranscode: input.noTranscode,
    reporter: input.noProgress ? silentProgressReporter() : input.reporter,
    noWait: false,
    timeoutMs: input.timeoutMs,
    pollMs: input.pollMs,
    // The state file keeps each item's keys, so a retry resumes its declared upload.
    resumable: true,
    deferRateLimit: true,
  };
  let prepared: PreparedMediaFile | undefined;
  let attempt = item.attempt ?? 0;
  const shouldRetry = uploadRetryPolicy();
  let idempotencyKey = item.idempotencyKey ?? deriveBatchIdempotencyKey(item.sha256, attempt, item.operationId ? undefined : input.context);
  let operationId = item.operationId;
  let transferred = item.transferred;
  let replayBefore: number | undefined;
  const replayExpired = () => replayBefore !== undefined && !(input.runtime.now().getTime() < replayBefore);
  // A released client may have saved a key or operation without the context
  // it sent. A successful replay of that key cannot supply the missing proof.
  let unbound = !item.declarationSha256 && !!(item.operationId || item.idempotencyKey);
  const warnings: { code: string; message: string }[] = [];
  const accepted = (media: { mediaId: string; revision?: number }): ItemOutcome =>
    ({ kind: "accepted", ...media, operationId, warnings });
  // Before PUT, bind the operation to the exact request. A confirmed PUT
  // additionally needs the same upload ID on an authorized declaration replay.
  const fingerprint = (file: PreparedMediaFile, uploadId?: string) => createHash("sha256")
    .update(JSON.stringify([idempotencyKey, operationId, uploadId, file.prepared.declaration, uploadInput.context]))
    .digest("hex");
  const pendingHash = (declaration: string) => createHash("sha256").update(JSON.stringify([
    ...requestInputs(input, item), input.apiUrl.replace(/\/+$/, ""), input.projectId, idempotencyKey, operationId, attempt, declaration,
  ])).digest("base64url");
  const checkpoint = (file: PreparedMediaFile) => {
    const declaration = unbound ? undefined : fingerprint(file);
    return save(item.sha256, {
      idempotency_key: idempotencyKey, attempt,
      ...(operationId ? { operation_id: operationId } : {}),
      ...(declaration ? { declaration_sha256: declaration } : {}),
      ...(declaration && operationId ? { pending_hash: pendingHash(declaration) } : {}),
      ...(transferred ? { transferred } : {}),
    });
  };
  const begin = (file: PreparedMediaFile) => createMediaSubmission({
    ...uploadInput,
    idempotencyKey,
    beforeDeclare: () => {
      if (replayExpired()) throw unsafeUploadReplay();
    },
    onDeclared: async (session, operation) => {
      const sameOperation = operationId === session.operationId;
      // Even a timely request can reach the server after its key expired.
      // Do not replace the saved owner or send bytes to a new reservation.
      if (mediaCommitRequested(operation)) {
        if (operationId && !sameOperation) throw checkpointMismatch();
        return;
      }
      if (operationId && !sameOperation && replayExpired()) throw checkpointMismatch();
      replayBefore = uploadReplayDeadline(operation);
      operationId = session.operationId;
      if (transferred && transferred === fingerprint(file, session.id)) return "uploaded";
      if (transferred && sameOperation && unbound) throw checkpointMismatch();
      transferred = undefined;
      await checkpoint(file);
    },
  }, file);
  let step: UploadStep = item.completedId ? { kind: "verify", mediaId: item.completedId }
    : operationId ? { kind: "resume", operationId } : { kind: "submit" };
  const verify = async (mediaId: string) => {
    // A failed verification retries just the read, never the transfer.
    step = { kind: "verify", mediaId };
    return accepted(await recovery.verify(mediaId, { declaration: prepared!.prepared.declaration, operationId, context: input.context }));
  };
  const prepare = async () => {
    if (!input.noTranscode) await assertMediaSourceUnchanged(item.sourcePath, item);
    prepared = await prepareMediaFileForUpload(uploadInput, videoLimit);
    if (prepared.transcode && !prepared.transcode.passthrough) {
      await assertMediaSourceUnchanged(item.sourcePath, item);
    } else if (prepared.prepared.declaration.sha256 !== item.sha256) {
      throw usageError("Media file changed after hashing. Retry the upload.");
    }
    if (item.declarationSha256 && item.declarationSha256 !== fingerprint(prepared)) throw checkpointMismatch();
    warnings.push(...transcodeWarnings(prepared.transcode?.warnings));
    return prepared;
  };
  try {
    // A bound operation can finish even after the project's upload limit
    // changes. Older checkpoints still need the prepared declaration first.
    if (item.pendingHash) {
      if (!item.declarationSha256 || item.pendingHash !== pendingHash(item.declarationSha256)) {
        return { kind: "failed", error: checkpointMismatch() };
      }
    } else {
      try { await prepare(); } catch (error) { return { kind: "failed", error: toCliError(error) }; }
    }
    for (let loop = 0; ; loop += 1) {
      let started = input.runtime.now().getTime();
      let countAttempt = true;
      let failure: CliError;
      try {
        if (step.kind === "resume") {
          const saved = await readUploadOperation(input.client, step.operationId, input.projectId);
          const media = acceptedFromOperation(saved);
          if (saved?.state === "succeeded" && !media) throw checkpointMismatch();
          if (media) {
            if (unbound) return await verify(media.mediaId);
            // A completed upload found at startup took no upload attempt.
            countAttempt = loop !== 0;
            return accepted(media);
          }
          if (saved && mediaCommitRequested(saved)) {
            step = { kind: "wait", operationId: saved.id };
          } else {
            const active = saved && saved.state !== "failed" && saved.state !== "cancelled";
            if (active) {
              assertReplayableUpload(saved, input.runtime.now());
              replayBefore = uploadReplayDeadline(saved);
            }
            if (!prepared) {
              // Exclude preparation from transfer time even on failure. A
              // shared plan refusal has already used its own retry budget.
              const preparing = input.runtime.now().getTime();
              try {
                prepared = await prepare();
              } catch (error) {
                return { kind: "failed", error: toCliError(error) };
              } finally {
                started += Math.max(0, input.runtime.now().getTime() - preparing);
              }
            }
            // A missing or terminal owner must never replay the old key.
            // Verify absence before checkpointing a fresh attempt.
            step = active ? { kind: "submit" } : { kind: "recover", lookup: recovery.resumeMissing({
              declaration: prepared.prepared.declaration, operationId: step.operationId, context: input.context,
            }, { requireAbsence: !!saved }) };
          }
        }
        if (step.kind === "wait") {
          const finished = await waitForMediaOperation(uploadInput, step.operationId);
          if (finished.project_id !== undefined && finished.project_id !== input.projectId) throw checkpointMismatch();
          const media = acceptedFromOperation(finished);
          if (!media) throw usageError("Media upload-batch item completed without a media id.");
          if (unbound) return await verify(media.mediaId);
          return accepted(media);
        }
        if (step.kind === "submit") {
          if (!prepared) throw checkpointMismatch();
          if (!step.submission?.operationId) {
            // Preparation can outlive a queued owner. Read it again to catch
            // a completed commit or a sweep before considering another PUT.
            if (replayExpired()) {
              if (!operationId || loop + 1 >= UPLOAD_BATCH_MAX_ATTEMPTS) throw unsafeUploadReplay();
              step = { kind: "resume", operationId };
              continue;
            }
            // A lost declaration response can leave us without an owner ID.
            replayBefore ??= input.runtime.now().getTime() + UPLOAD_REPLAY_WINDOW_MS;
          }
          const submission: ReturnType<typeof createMediaSubmission> = step.submission ??= begin(prepared);
          try {
            const submitted = await submission.submit();
            if (submitted.operation.id !== submission.operationId) throw checkpointMismatch();
            const media = acceptedFromOperation(submitted.operation);
            if (!media) throw usageError("Media upload-batch item completed without a media id.");
            operationId = submitted.operation.id;
            warnings.push(...submitted.warnings);
            if (!unbound) return accepted(media);
            step = { kind: "verify", mediaId: media.mediaId };
          } catch (error) {
            if (!isTerminalOperationConflict(error)) throw error;
            step = { kind: "recover", conflict: error, lookup: recovery.start(error, {
              declaration: prepared.prepared.declaration, operationId: submission.operationId ?? operationId, context: input.context,
            }) };
          }
        }
        if (step.kind === "verify") return await verify(step.mediaId);
        const recovered = await step.lookup();
        if (recovered) {
          operationId = recovered.operationId ?? operationId;
          return accepted(recovered);
        }
        if (loop + 1 >= UPLOAD_BATCH_MAX_ATTEMPTS) return {
          kind: "failed", error: step.conflict ?? usageError("The saved upload expired. Retry the batch to upload this file again."),
        };
        attempt += 1;
        idempotencyKey = deriveBatchIdempotencyKey(item.sha256, attempt, input.context);
        operationId = undefined;
        replayBefore = undefined;
        transferred = undefined;
        unbound = false;
        await checkpoint(prepared!);
        step = { kind: "submit" };
        continue;
      } catch (error) {
        failure = toCliError(error);
      } finally {
        if (countAttempt) {
          data.attempts += 1;
          data.transfer_ms += Math.max(0, input.runtime.now().getTime() - started);
        }
      }
      if (failure.problem.status === 429) data.rate_limited += 1;
      const retry = shouldRetry(failure);
      // A refused commit ends this run, but a later one can still replay
      // the declaration. Save the same proof before exit as before backoff.
      if (step.kind === "submit" && step.submission?.uploadedId && !transferred &&
          (retry || !step.submission.commitAccepted)) {
        transferred = fingerprint(prepared!, step.submission.uploadedId);
        await checkpoint(prepared!);
      }
      if (!retry || loop + 1 >= UPLOAD_BATCH_MAX_ATTEMPTS) return { kind: "failed", error: failure };
      await backoff(input, data, loop, failure);
      // Only a declaration needs another owner check after a long backoff.
      // A commit or poll uses the same session.
      if (step.kind === "submit" && !step.submission?.operationId && replayExpired()) {
        if (!operationId) return { kind: "failed", error: failure };
        step = { kind: "resume", operationId };
      }
    }
  } finally {
    await cleanupPreparedMediaFile(prepared);
  }
}



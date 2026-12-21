import type { MediaUploadDeclaration, Operation } from "./adapters/protocol.js";
import { LIST_MAX_PAGES, type ApiClient } from "./client.js";
import { ExitCode } from "./exit-codes.js";
import { isResourceID } from "./generated/resource-ids.js";
import { readyMediaId } from "./media-upload.js";
import { CliError, makeProblem, unexpectedResponseError, usageError } from "./problems.js";

type Row = Record<string, unknown>;
function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

export function checkpointMismatch(): CliError {
  return new CliError(makeProblem("idempotency_mismatch", "Upload request changed", 409,
    "The saved upload could not be matched to this file, its settings and its context. Resume with the original request or check the existing media before starting another upload."));
}

/** Other 409s include commits in progress, and a failed operation can itself carry a conflict. */
export function isTerminalOperationConflict(error: unknown): error is CliError {
  return error instanceof CliError && error.exitCode !== ExitCode.OperationFailed &&
    error.problem.code === "resource_conflict" && error.problem.status === 409 &&
    /^(?:operation is terminal|(?:this |the )?upload already finished)(?:[.,;:]|$)/i.test(error.problem.detail);
}

interface MediaResult { mediaId: string; revision?: number }

export function acceptedFromOperation(operation: Operation | undefined): MediaResult | undefined {
  if (operation?.state !== "succeeded") return undefined;
  // Replacements share the upload kind and stage but return a new version.
  if (operation.kind !== "media.upload" || operation.result?.version !== undefined) throw checkpointMismatch();
  const mediaId = readyMediaId(operation);
  if (!isResourceID(mediaId, "media")) return undefined;
  const revision = operation.result?.revision;
  return { mediaId, ...(typeof revision === "number" && Number.isInteger(revision) ? { revision } : {}) };
}

export async function readUploadOperation(client: ApiClient, id: string, projectId?: string): Promise<Operation | undefined> {
  if (!id.trim() || id === "." || id === "..") throw checkpointMismatch();
  try {
    const operation = await client.getOperation(encodeURIComponent(id));
    if (operation?.id !== id || operation.kind !== "media.upload" ||
        !["receiving", "queued", "running", "succeeded", "failed", "cancelled"].includes(operation.state) ||
        (projectId && operation.project_id !== undefined && operation.project_id !== projectId)) {
      throw usageError("Media upload operation did not match the saved upload.");
    }
    return operation;
  } catch (error) {
    // A missing operation permits recovery. A refusal or an interrupted read
    // is not evidence that a new upload is needed.
    if (error instanceof CliError && error.problem.status === 404) return undefined;
    throw error;
  }
}

/** Key expiry and abandonment are independent. While the old reservation
 * is still live, replaying an expired key could reserve storage twice. */
export const UPLOAD_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function uploadReplayDeadline(operation: Operation): number {
  const created = Date.parse(operation.created_at);
  return Number.isFinite(created) ? created + UPLOAD_REPLAY_WINDOW_MS : 0;
}

export function unsafeUploadReplay(): CliError {
  return usageError("The previous upload is still active and cannot be replayed safely. Run the same command again after it finishes or expires.");
}

export function assertReplayableUpload(operation: Operation, now: Date): void {
  if (operation.kind !== "media.upload" || operation.state !== "queued" ||
      (operation.stage !== undefined && operation.stage !== "accepted") ||
      !(now.getTime() < uploadReplayDeadline(operation))) {
    throw unsafeUploadReplay();
  }
}

interface Request {
  declaration: MediaUploadDeclaration;
  operationId?: string;
  context?: string;
  /** A migration declares at the root and may already have moved the new file. */
  destination?: string;
}

interface RecoveredMedia extends MediaResult {
  operationId?: string;
  folderId?: string;
  durationMs?: number;
}

function uploadSource(row: Row): Row | undefined {
  return row.upload_source === undefined ? row : record(row.upload_source);
}

function sameSource(row: Row, declaration: MediaUploadDeclaration): boolean {
  const source = uploadSource(row);
  return source?.sha256 === declaration.sha256 && source.bytes === declaration.bytes &&
    source.content_type === declaration.content_type &&
    (source.source_filename ?? source.filename) === declaration.source_filename;
}

function matches(row: Row, request: Request, projectId: string): boolean {
  const { declaration, operationId, destination } = request;
  return row.state === "ready" && row.library !== true &&
    typeof row.operation_id === "string" && row.operation_id.length > 0 &&
    (row.project_id === undefined || row.project_id === projectId) &&
    (!operationId || row.operation_id === operationId) && sameSource(row, declaration) &&
    (row.folder_id === declaration.folder_id || (destination !== undefined && row.folder_id === destination)) &&
    row.tag === declaration.tag;
}

/** Share successful pages only within this invocation. A failed page leaves
 * its cursor in place, so the next attempt requests just that page. */
class RecoveryPages {
  readonly byDigest = new Map<string, Row[]>();
  readonly owners = new Set<string>();
  private readonly cursors = new Set<string>();
  private after?: string;
  private loading?: Promise<void>;
  private invalid?: CliError;
  private total?: number;
  private received = 0;
  done = false;

  constructor(private readonly client: ApiClient, private readonly uncapped: boolean) {}

  next(): Promise<void> {
    if (this.invalid) return Promise.reject(this.invalid);
    return this.loading ??= this.readPage().finally(() => { this.loading = undefined; });
  }

  private async readPage(): Promise<void> {
    if (!this.uncapped && this.cursors.size >= LIST_MAX_PAGES) {
      throw this.incomplete(`Media recovery still had results after ${LIST_MAX_PAGES} pages.`);
    }
    const response = await this.client.call({
      method: "GET", path: "/api/media", ...(this.after ? { query: { after: this.after } } : {}),
    });
    const body = record(response.body);
    if (!Array.isArray(body?.items)) throw unexpectedResponseError("Media recovery did not receive a list of items.", this.client.requestId);
    const next = body.next_cursor;
    if (next != null && (typeof next !== "string" || !next || this.cursors.has(next))) {
      throw this.incomplete("Media recovery received an invalid or repeated list cursor.");
    }
    if (!this.after && typeof body.total === "number") this.total = body.total;
    if (next == null && this.total !== undefined && this.received + body.items.length < this.total) {
      throw this.incomplete("The media list ended before all its items were returned.");
    }
    // Publish a page only after validating it in full. A partial page can
    // hide another match or make a concurrent worker accept a malformed list.
    const entries: [string, Row][] = [];
    for (const item of body.items) {
      const row = record(item);
      const digest = row && uploadSource(row)?.sha256;
      if (!row || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
        throw this.incomplete("Media recovery received an incomplete upload identity.");
      }
      entries.push([digest, row]);
    }
    for (const [digest, row] of entries) {
      if (typeof row.operation_id === "string") this.owners.add(row.operation_id);
      const rows = this.byDigest.get(digest);
      if (rows) rows.push(row);
      else this.byDigest.set(digest, [row]);
    }
    this.received += entries.length;
    if (next == null) this.done = true;
    else {
      this.cursors.add(next);
      this.after = next;
    }
  }

  private incomplete(detail: string): CliError {
    const error = unexpectedResponseError(detail, this.client.requestId);
    error.problem.retryable = false;
    this.invalid = error;
    return error;
  }
}

export type RecoverUpload = () => Promise<RecoveredMedia | undefined>;

export class UploadRecovery {
  private pages?: RecoveryPages;

  constructor(private readonly client: ApiClient, private readonly projectId: string) {}

  async verify(mediaId: string, request: Request): Promise<RecoveredMedia> {
    const response = await this.client.call({ method: "GET", path: `/api/media/${encodeURIComponent(mediaId)}` });
    const row = record(response.body);
    if (!row || row.id !== mediaId || !matches(row, request, this.projectId) ||
        (request.context !== undefined && record(row.context)?.text !== request.context)) {
      throw checkpointMismatch();
    }
    return {
      mediaId,
      ...(typeof row.operation_id === "string" ? { operationId: row.operation_id } : {}),
      ...(typeof row.revision === "number" && Number.isInteger(row.revision) ? { revision: row.revision } : {}),
      ...(typeof row.folder_id === "string" ? { folderId: row.folder_id } : {}),
      ...(typeof row.duration_ms === "number" ? { durationMs: row.duration_ms } : {}),
    };
  }

  /** Retry only the outstanding read. The problem may identify the owner
   * directly. Never infer it from the message or a similarly named file. */
  start(conflict: CliError, request: Request): RecoverUpload {
    const owner = conflict.problem.operation_id;
    if (owner && request.operationId && owner !== request.operationId) throw checkpointMismatch();
    const expected = { ...request, operationId: owner ?? request.operationId };
    return this.lookup(expected, !!expected.operationId, false);
  }

  /** The saved owner was already read. Its declaration key can expire before
   * the operation or media disappears, so resolve it before declaring again. */
  resumeMissing(request: Request & { operationId: string }, options: { requireAbsence?: boolean } = {}): RecoverUpload {
    if (!request.operationId.trim()) throw checkpointMismatch();
    return this.lookup({ ...request }, false, options.requireAbsence === true);
  }

  private lookup(expected: Request, checkOperation: boolean, requireAbsence: boolean): RecoverUpload {
    const { operationId } = expected;
    let previous = this.pages;
    let fromOperation = false;
    let mediaId: string | undefined;
    return async () => {
      if (checkOperation && operationId) {
        const operation = await readUploadOperation(this.client, operationId, this.projectId);
        mediaId = acceptedFromOperation(operation)?.mediaId;
        if (operation?.state === "succeeded" && !mediaId) throw checkpointMismatch();
        requireAbsence = operation?.state === "failed" || operation?.state === "cancelled";
        fromOperation = !!mediaId;
        checkOperation = false;
      }
      if (fromOperation && mediaId) {
        try {
          return await this.verify(mediaId, expected);
        } catch (error) {
          // A successful operation can outlive its media. Only a fresh,
          // complete search can confirm deletion and permit a new upload.
          if (!(error instanceof CliError) || error.problem.status !== 404) throw error;
          previous = this.pages;
          mediaId = undefined;
          requireAbsence = true;
          fromOperation = false;
        }
      }
      if (!mediaId) {
        const row = await this.find(expected, previous);
        if (!row) return undefined;
        if (requireAbsence) throw checkpointMismatch();
        mediaId = row.id;
        if (typeof row.operation_id === "string") expected.operationId = row.operation_id;
        // A concurrent move after the search invalidates an unbound match,
        // even a move from the migration folder back to the root.
        if (expected.destination !== undefined) {
          expected.declaration = { ...expected.declaration, folder_id: row.folder_id as string | undefined };
          expected.destination = undefined;
        }
      }
      return this.verify(mediaId, expected);
    };
  }

  private async find(request: Request, previous?: RecoveryPages): Promise<(Row & { id: string }) | undefined> {
    for (;;) {
      const pages = this.pages ??= new RecoveryPages(this.client, !!request.destination);
      const rows = pages.byDigest.get(request.declaration.sha256);
      // Tags and folders can change after a lost move reply. They cannot
      // disambiguate two copies of the same original in a legacy migration.
      if (request.destination && !request.operationId && rows && rows.length > 1 &&
          rows.filter(row => sameSource(row, request.declaration)).length > 1) throw checkpointMismatch();
      const candidates = rows?.filter(row => matches(row, request, this.projectId)) ?? [];
      if (candidates.length > 1) throw checkpointMismatch();
      const match = candidates[0];
      // Check later pages for duplicates before adopting an unbound import.
      // A root file needs an actual owner before a migration may move it.
      if (match && (!request.destination || request.operationId || pages.done)) {
        if (request.destination && !request.operationId && match.folder_id !== request.destination) throw checkpointMismatch();
        if (!isResourceID(match.id, "media")) throw checkpointMismatch();
        return { ...match, id: match.id };
      }
      if (!pages.done) {
        await pages.next();
        continue;
      }
      // A page fetched before the conflict can supply a candidate to verify,
      // never proof of absence. Only a complete new walk permits another key.
      if (pages === previous) {
        this.pages = undefined;
        continue;
      }
      if (rows || (request.operationId && pages.owners.has(request.operationId))) throw checkpointMismatch();
      return undefined;
    }
  }
}

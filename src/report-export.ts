import { createHash } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { PlaybackAggregate } from "./adapters/protocol.js";
import type { ApiClient } from "./client.js";
import { flagString } from "./command-input.js";
import type { ParsedArgs } from "./command-input.js";
import { successEnvelope } from "./envelope.js";
import { aggregatePageOf, walkAggregatePages, type AggregatePage } from "./playback-export.js";
import { usageError, unexpectedResponseError } from "./problems.js";
import { openTempFile } from "./temp-file.js";
import {
  REPORT_MAX_ROWS,
  REPORT_TRUNCATED,
  isAuditEntryRecord,
  isReportTable,
  renderReportCsv,
  renderReportXlsx,
  tableFromAudit,
  tableFromJson,
  type AuditHeadRecord,
  type ReportTable,
} from "./report-format.js";

/** The formats a report is written in: json is the envelope, the rest are files. */
export const REPORT_FORMATS = ["json", "csv", "xlsx", "pdf"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

const CONTENT_TYPES: Record<Exclude<ReportFormat, "json">, string> = {
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};

/** --format as given: json when absent. */
export function reportFormat(args: ParsedArgs): ReportFormat {
  const value = flagString(args.flags, "format") ?? "json";
  if (!(REPORT_FORMATS as readonly string[]).includes(value)) throw usageError("--format must be json, csv, xlsx or pdf.");
  return value as ReportFormat;
}

/** The formats written as a file through downloadReportFile (local CSV/XLSX from JSON, edge-rendered PDF). */
export function wantsReportFile(format: ReportFormat, nativeCsv = false): format is Exclude<ReportFormat, "json"> {
  return format !== "json" && !(nativeCsv && format === "csv");
}

export interface ReportFileRequest {
  path: string;
  query?: Record<string, string | undefined>;
  format: Exclude<ReportFormat, "json">;
  /** --output: a file path; - writes the file to stdout. Defaults to ./<stem>.<format>. */
  output: string | undefined;
  stem: string;
  cwd: string;
  /** What the file is, for refusals. */
  what: string;
  now?: Date;
}

/** Where a download goes: the --output path, never a directory, else ./<stem>.<format>. */
export async function reportOutputPath(request: Pick<ReportFileRequest, "output" | "stem" | "format" | "cwd">): Promise<string> {
  const relative = request.output ?? `./${request.stem}.${request.format}`;
  if (relative.endsWith("/") || relative.endsWith("\\")) throw usageError("--output must be a file path, not a directory.");
  const target = path.resolve(request.cwd, relative);
  const existing = await stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw usageError("--output must be a file path, not a directory.");
  });
  if (existing?.isDirectory()) throw usageError("--output must be a file path, not a directory.");
  return target;
}

export interface ReportFile {
  path: string;
  bytes: number;
  sha256: string;
  content_type: string;
  format: string;
  requestId: string | undefined;
  truncated?: boolean;
  notes?: string[];
}

/** A GET answered as a file: where it goes, and the media type it must have. */
export interface FileDownload {
  path: string;
  query?: Record<string, string | undefined>;
  target: string;
  contentType: string;
  what: string;
}

/**
 * GET a file and write it to a private temp file beside the target, then an
 * atomic rename, with its SHA-256. The bytes never reach the envelope or the log.
 */
export async function downloadToFile(client: ApiClient, request: FileDownload): Promise<ReportFile> {
  const response = await client.download({ method: "GET", path: request.path, query: request.query });
  const type = (response.headers["content-type"] ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (type !== request.contentType) {
    await response.body?.cancel?.();
    throw unexpectedResponseError(`The ${request.what} export answered ${type || "without a Content-Type"}, not ${request.contentType}.`, response.headers["x-request-id"]);
  }
  if (!response.body) throw unexpectedResponseError(`The ${request.what} export returned no body.`, response.headers["x-request-id"]);
  const temp = await openTempFile(request.target);
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const result = await temp.handle.write(chunk, offset, chunk.byteLength - offset);
        offset += result.bytesWritten;
      }
      bytes += chunk.byteLength;
      hash.update(chunk);
    }
    await temp.handle.sync();
    await temp.handle.close();
    await rename(temp.path, request.target);
  } catch (error) {
    await temp.handle.close().catch(() => undefined);
    await rm(temp.path, { force: true });
    throw error;
  } finally {
    temp.release();
  }
  return { path: request.target, bytes, sha256: hash.digest("hex"), content_type: request.contentType, format: "", requestId: response.headers["x-request-id"] };
}

const AUDIT_WINDOW_MS = 30 * 86_400_000;

interface LocalExportSpec {
  kind: string;
  title: string;
  cursor?: "cursor" | "before";
  limit?: string;
}

function localExportSpec(pathName: string, query?: Record<string, string | undefined>): LocalExportSpec {
  if (pathName === "/api/alerts") return { kind: "alerts_list", title: "Alerts", cursor: "before", limit: "200" };
  if (pathName === "/api/health/trend") return { kind: "health_trend", title: "Fleet health trend", cursor: "cursor", limit: "500" };
  if (/^\/api\/screens\/[^/]+\/health\/history$/.test(pathName)) return { kind: "health_history", title: "Screen health history", cursor: "cursor", limit: "500" };
  if (pathName === "/api/playback/plays") {
    const cursor = query?.order === "desc" || Boolean(query?.before) ? "before" : "cursor";
    return { kind: "plays", title: "Plays", cursor, limit: "1000" };
  }
  if (pathName === "/api/uptime/daily") return { kind: "uptime_daily", title: "Daily uptime" };
  if (/^\/api\/screens\/[^/]+\/uptime$/.test(pathName)) return { kind: "screen_uptime", title: "Screen uptime" };
  if (pathName === "/api/playback") return { kind: "play_aggregates", title: "Plays by day, screen and media" };
  if (pathName === "/api/playback/totals") return { kind: "play_totals", title: "Play totals" };
  if (pathName === "/api/playback/completeness") return { kind: "play_completeness", title: "Play completeness" };
  if (pathName === "/api/advertising/reports/delivery") return { kind: "ad_delivery", title: "Ad delivery" };
  if (pathName === "/api/advertising/reports/fill") return { kind: "ad_fill", title: "Ad fill" };
  if (pathName === "/api/advertising/reports/spend") return { kind: "ad_spend", title: "Ad spend" };
  if (/^\/api\/advertising\/direct-campaigns\/[^/]+\/report$/.test(pathName)) return { kind: "direct_campaign", title: "Direct campaign delivery" };
  return { kind: "report", title: "Report" };
}

/** Follow the opaque cursor until the last page or a file's row limit. Project copies need every page. */
export async function readReportPages(
  pathName: string,
  read: (cursor?: string) => Promise<{ body: unknown; headers?: Record<string, string> }>,
  { cursor, maxRows = Infinity }: { cursor?: string; maxRows?: number } = {},
) {
  const seen = new Set<string>();
  const items: unknown[] = [];
  let requestId: string | undefined;
  let room = maxRows;
  for (;;) {
    if (cursor) seen.add(cursor);
    const response = await read(cursor);
    requestId = response.headers?.["x-request-id"] ?? requestId;
    const page = response.body as Record<string, unknown> | undefined;
    const key = pathName.endsWith("/health/history") ? (page?.resolution === "hour" ? "hours" : "samples") : "items";
    const records = page?.[key];
    const next = page?.next_cursor;
    if (!Array.isArray(records) || !records.every((row) => row && typeof row === "object" && !Array.isArray(row))) {
      throw unexpectedResponseError(`GET ${pathName} returned an invalid ${key} array. The export could not be completed.`, requestId);
    }
    if (next !== null && (typeof next !== "string" || !next || seen.has(next) || records.length === 0)) {
      throw unexpectedResponseError(`GET ${pathName} returned a missing, invalid or repeated next_cursor. The export could not be completed.`, requestId);
    }
    for (const record of records) {
      if (room === 0) return { items, requestId, truncated: true };
      // The audit list is newest first. Count the changed fields before reversing
      // the retained entries so a wide entry never pushes newer rows out.
      const changes = pathName === "/api/audit" ? record.changes : undefined;
      if (Array.isArray(changes) && changes.length > room) {
        items.push({ ...record, changes: changes.slice(0, room) });
        return { items, requestId, truncated: true };
      }
      items.push(record);
      room -= Array.isArray(changes) && changes.length ? changes.length : 1;
    }
    if (next === null || room === 0) return { items, requestId, truncated: next !== null };
    cursor = next;
  }
}

/** Write rendered bytes atomically beside target with SHA-256 verification. */
export async function writeReportBytes(
  target: string,
  bytes: Uint8Array,
  contentType: string,
  format: string,
  requestId: string | undefined,
): Promise<ReportFile> {
  const temp = await openTempFile(target);
  const hash = createHash("sha256");
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = await temp.handle.write(bytes, offset, bytes.byteLength - offset);
      offset += result.bytesWritten;
    }
    hash.update(bytes);
    await temp.handle.sync();
    await temp.handle.close();
    await rename(temp.path, target);
  } catch (error) {
    await temp.handle.close().catch(() => undefined);
    await rm(temp.path, { force: true });
    throw error;
  } finally {
    temp.release();
  }
  return { path: target, bytes: bytes.byteLength, sha256: hash.digest("hex"), content_type: contentType, format, requestId };
}

async function fetchLocalTable(
  client: ApiClient,
  request: ReportFileRequest,
): Promise<{ table: ReportTable; requestId: string | undefined }> {
  const now = request.now ?? new Date();
  const baseQuery: Record<string, string | undefined> = { ...request.query };
  delete baseQuery.format;

  if (request.path === "/api/audit") {
    const since = baseQuery.since ?? new Date(now.getTime() - AUDIT_WINDOW_MS).toISOString();
    const { items, truncated, requestId } = await readReportPages(request.path, (cursor) => client.call({
      method: "GET", path: request.path, query: { ...baseQuery, since, limit: "200", cursor },
    }), { cursor: baseQuery.cursor, maxRows: REPORT_MAX_ROWS });
    if (!items.every(isAuditEntryRecord)) throw unexpectedResponseError("The audit log export returned an invalid entry.", requestId);
    const headResponse = await client.call({ method: "GET", path: "/api/audit/head" });
    const head = headResponse.body as AuditHeadRecord | undefined;
    const headId = headResponse.headers["x-request-id"] ?? requestId;
    if (!head || typeof head.seq !== "number" || typeof head.hash !== "string"
      || typeof head.floor_seq !== "number" || typeof head.floor_hash !== "string") {
      throw unexpectedResponseError("The audit log export returned an invalid chain head or retention floor.", headId);
    }
    return { table: tableFromAudit(items, head, { since, until: baseQuery.until, now, truncated }), requestId: headId };
  }

  if (request.path === "/api/playback") {
    let requestId: string | undefined;
    const fetchPage = async (cursor?: string): Promise<AggregatePage> => {
      const response = await client.call({
        method: "GET",
        path: "/api/playback",
        query: { screen_id: baseQuery.screen_id, media_id: baseQuery.media_id, day: baseQuery.day, day_from: baseQuery.day_from, day_to: baseQuery.day_to, cursor },
        omitResponseBody: true,
      });
      requestId = response.headers["x-request-id"] ?? requestId;
      return aggregatePageOf(response.body, request.what, requestId);
    };
    const bounds = { day: baseQuery.day, day_from: baseQuery.day_from, day_to: baseQuery.day_to };
    const items: PlaybackAggregate[] = [];
    let truncated = false;
    for await (const batch of walkAggregatePages(await fetchPage(), fetchPage)) {
      const room = REPORT_MAX_ROWS - items.length;
      if (batch.length > room) {
        items.push(...batch.slice(0, room));
        truncated = true;
        break;
      }
      items.push(...batch);
    }
    const table = tableFromJson("play_aggregates", "Plays by day, screen and media", { items }, now);
    if (truncated) table.truncated = true;
    if (bounds.day) {
      table.from = bounds.day;
      table.to = bounds.day;
    } else {
      if (bounds.day_from) table.from = bounds.day_from;
      if (bounds.day_to) table.to = bounds.day_to;
    }
    return { table, requestId };
  }

  if (request.path.startsWith("/api/reports/")) {
    const response = await client.call({ method: "GET", path: request.path, query: baseQuery });
    const table = isReportTable(response.body)
      ? response.body
      : tableFromJson(request.stem, request.what, response.body, now);
    return { table, requestId: response.headers["x-request-id"] };
  }

  const spec = localExportSpec(request.path, baseQuery);
  const cursorKey = spec.cursor;
  if (!cursorKey) {
    const response = await client.call({ method: "GET", path: request.path, query: baseQuery });
    return { table: tableFromJson(spec.kind, spec.title, response.body, now), requestId: response.headers["x-request-id"] };
  }
  const { items, truncated, requestId } = await readReportPages(request.path, (cursor) => client.call({
    method: "GET", path: request.path, query: { ...baseQuery, limit: baseQuery.limit ?? spec.limit, [cursorKey]: cursor },
  }), { cursor: baseQuery[cursorKey], maxRows: REPORT_MAX_ROWS });
  // Infer columns once across the whole report, including fractions first seen on later pages.
  return { table: tableFromJson(spec.kind, spec.title, { items, truncated }, now), requestId };
}

/**
 * Write a report as a file: PDF downloads from the edge (`format=pdf`); CSV and
 * XLSX fetch the JSON rows and render locally in Node.
 */
export async function downloadReportFile(client: ApiClient, request: ReportFileRequest): Promise<ReportFile> {
  const target = await reportOutputPath(request);
  if (request.format === "pdf") {
    const file = await downloadToFile(client, {
      path: request.path, query: { ...request.query, format: "pdf" }, target, contentType: CONTENT_TYPES.pdf, what: request.what,
    });
    return { ...file, format: "pdf" };
  }
  const { table, requestId } = await fetchLocalTable(client, request);
  const bytes = request.format === "xlsx" ? renderReportXlsx(table) : renderReportCsv(table);
  const file = await writeReportBytes(target, bytes, CONTENT_TYPES[request.format], request.format, requestId);
  return { ...file, truncated: table.truncated === true, notes: table.notes };
}

/** The envelope and text of a written report file. */
export function reportFileResult(file: ReportFile, extra: Record<string, unknown> = {}): { envelope: ReturnType<typeof successEnvelope<unknown>>; human: string } {
  const { requestId, ...data } = file;
  const warnings = file.truncated ? [{ code: "report_truncated", message: REPORT_TRUNCATED }] : [];
  return {
    envelope: successEnvelope({ ...data, ...extra }, { request_id: requestId, warnings }),
    human: [`Report written: ${file.path}`, `  format: ${file.format}`, `  bytes: ${file.bytes}`, `  sha256: ${file.sha256}`, ...warnings.map(({ message }) => `warning: ${message}`)].join("\n"),
  };
}

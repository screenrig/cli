import { createHash } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { PlaybackAggregate, PlaybackAggregateList } from "./adapters/protocol.js";
import type { ApiClient } from "./client.js";
import { flagString } from "./command-input.js";
import type { ParsedArgs } from "./command-input.js";
import { successEnvelope } from "./envelope.js";
import { walkAggregatePages } from "./playback-export.js";
import { usageError, unexpectedResponseError } from "./problems.js";
import { openTempFile } from "./temp-file.js";
import {
  REPORT_MAX_ROWS,
  appendReportTable,
  isReportTable,
  renderReportCsv,
  renderReportXlsx,
  tableFromAudit,
  tableFromJson,
  type AuditEntryRecord,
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

const MAX_EXPORT_PAGES = 60;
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

function nextCursorOf(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const value = (body as { next_cursor?: unknown }).next_cursor;
  return typeof value === "string" && value !== "" ? value : undefined;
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
    const entries: AuditEntryRecord[] = [];
    let cursor = baseQuery.cursor;
    let requestId: string | undefined;
    for (let page = 0; page < MAX_EXPORT_PAGES; page++) {
      const response = await client.call({
        method: "GET",
        path: request.path,
        query: { ...baseQuery, since, limit: baseQuery.limit ?? "200", ...(cursor ? { cursor } : {}) },
      });
      requestId = response.headers["x-request-id"] ?? requestId;
      const items = (response.body as { items?: AuditEntryRecord[] } | undefined)?.items ?? [];
      entries.push(...items);
      const next = nextCursorOf(response.body);
      if (!next || entries.length >= REPORT_MAX_ROWS) break;
      cursor = next;
    }
    const headResponse = await client.call({ method: "GET", path: "/api/audit/head" });
    requestId = headResponse.headers["x-request-id"] ?? requestId;
    const head = headResponse.body as AuditHeadRecord | undefined;
    return { table: tableFromAudit(entries, head, { since, until: baseQuery.until, now }), requestId };
  }

  if (request.path === "/api/playback") {
    let requestId: string | undefined;
    const fetchPage = async (dayQuery: { day?: string; day_from?: string; day_to?: string }): Promise<PlaybackAggregate[]> => {
      const response = await client.call({
        method: "GET",
        path: "/api/playback",
        query: { screen_id: baseQuery.screen_id, media_id: baseQuery.media_id, ...dayQuery },
        omitResponseBody: true,
      });
      requestId = response.headers["x-request-id"] ?? requestId;
      const body = response.body;
      if (!body || typeof body !== "object" || !Array.isArray((body as Partial<PlaybackAggregateList>).items)) {
        throw unexpectedResponseError(`The ${request.what} export returned an unexpected JSON response.`, requestId);
      }
      return (body as PlaybackAggregateList).items;
    };
    const bounds = { day: baseQuery.day, day_from: baseQuery.day_from, day_to: baseQuery.day_to };
    const firstItems = await fetchPage(bounds);
    const items: PlaybackAggregate[] = [];
    let truncated = false;
    for await (const batch of walkAggregatePages(bounds, firstItems, fetchPage)) {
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
  const query: Record<string, string | undefined> = { ...baseQuery };
  if (spec.limit && !query.limit) query.limit = spec.limit;
  let table: ReportTable | undefined;
  let requestId: string | undefined;
  for (let page = 0; page < MAX_EXPORT_PAGES; page++) {
    const response = await client.call({ method: "GET", path: request.path, query });
    requestId = response.headers["x-request-id"] ?? requestId;
    const part = tableFromJson(spec.kind, spec.title, response.body, now);
    if (!table) table = part;
    else appendReportTable(table, part);
    const next = nextCursorOf(response.body);
    if (!next || !spec.cursor || table.rows.length >= REPORT_MAX_ROWS) break;
    query[spec.cursor] = next;
    if (page === MAX_EXPORT_PAGES - 1) table.truncated = true;
  }
  return { table: table ?? tableFromJson(spec.kind, spec.title, { items: [] }, now), requestId };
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
  return writeReportBytes(target, bytes, CONTENT_TYPES[request.format], request.format, requestId);
}

/** The envelope and text of a written report file. */
export function reportFileResult(file: ReportFile, extra: Record<string, unknown> = {}): { envelope: ReturnType<typeof successEnvelope<unknown>>; human: string } {
  const data = { path: file.path, bytes: file.bytes, sha256: file.sha256, content_type: file.content_type, format: file.format, ...extra };
  return {
    envelope: successEnvelope(data, { request_id: file.requestId }),
    human: [`Report written: ${file.path}`, `  format: ${file.format}`, `  bytes: ${file.bytes}`, `  sha256: ${file.sha256}`].join("\n"),
  };
}

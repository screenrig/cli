import { createHash } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import type { Writable } from "node:stream";
import type { PlaybackAggregate, PlaybackPlay } from "./adapters/protocol.js";
import { CliError, fileError, networkError, usageError } from "./problems.js";
import { openTempFile } from "./temp-file.js";
import { normalizeInstant } from "./screen-control.js";
import type { TransportByteStream } from "./transport/types.js";

/** GET /api/playback/plays: to - from is at most 31 days (PlaysTo). */
export const PLAYS_MAX_RANGE_MS = 31 * 86_400_000;
/** Server default when from is omitted: 24 hours before to. */
export const PLAYS_DEFAULT_RANGE_MS = 86_400_000;
export const PLAYS_LIMIT_MAX = 1000;
/** GET /api/playback day_from to day_to spans at most 366 days (PlaybackDayFrom). */
export const AGGREGATE_MAX_DAYS = 366;
/** GET /api/playback returns at most 200 aggregate rows per JSON request. */
export const AGGREGATE_PAGE_LIMIT = 200;
/** Default lookback window when walking multi-page aggregates without --day-from. */
export const AGGREGATE_DEFAULT_DAYS = 31;
/** --all follows next_cursor for at most this many pages (each one a request). */
export const PLAYS_ALL_MAX_PAGES = 50;
export const PLAYS_CURSOR_PATTERN = /^pc_[A-Za-z0-9_-]{1,512}$/;
/** The server holds back the newest plays: effective to is at most now - 5 s. */
export const PLAYS_SETTLE_MS = 5_000;

/** Stable CSV columns matching screenRIG's plays export format. */
export const PLAY_CSV_COLUMNS = [
  "screen_id",
  "playlist_id",
  "page_id",
  "primitive_id",
  "media_id",
  "primitive",
  "started_at",
  "received_at",
  "manifest_revision",
  "playlist_revision",
] as const;

/** Stable CSV columns matching screenRIG's daily playback aggregates format. */
export const AGGREGATE_CSV_COLUMNS = [
  "screen_id",
  "media_id",
  "filename",
  "primitive",
  "day",
  "play_count",
  "last_page_id",
  "last_manifest_revision",
  "first_started_at",
  "last_started_at",
] as const;

const RELATIVE = /^(\d{1,4})([dhm])$/;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000 } as const;

export function isoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * `--from`/`--to`: an RFC 3339 instant with seconds and an offset, normalized
 * to UTC, `now`, or a relative age such as 7d, 12h, or 30m before now.
 */
export function playsInstant(value: string, flag: string, now: Date): number {
  const trimmed = value.trim();
  if (trimmed === "now") return now.getTime();
  const relative = RELATIVE.exec(trimmed);
  if (relative) {
    return now.getTime() - Number(relative[1]) * UNIT_MS[relative[2] as keyof typeof UNIT_MS];
  }
  const normalized = normalizeInstant(trimmed);
  if (normalized === undefined) {
    throw usageError(`${flag} takes an RFC 3339 instant with seconds and an offset (2026-09-01T00:00:00Z or 2026-09-01T00:00:00-07:00), now, or an age before now such as 7d, 12h, or 30m.`);
  }
  return Date.parse(normalized);
}

export function playsInstantOption(flag: string): (value: string) => string {
  return (value: string) => {
    playsInstant(value, flag, new Date());
    return value;
  };
}

/**
 * Resolve the received_at window locally so every page of one export uses the
 * same bounds: to defaults to now, from to 24 hours before to.
 */
export function playsRange(from: string | undefined, to: string | undefined, now: Date): { from: string; to: string } {
  const toMs = to === undefined ? now.getTime() : playsInstant(to, "--to", now);
  const fromMs = from === undefined ? toMs - PLAYS_DEFAULT_RANGE_MS : playsInstant(from, "--from", now);
  if (fromMs >= toMs) throw usageError("--from must be before --to.");
  if (toMs - fromMs > PLAYS_MAX_RANGE_MS) {
    throw usageError("--from to --to must span at most 31 days. Export a longer period as several ranges.");
  }
  return { from: isoUtc(fromMs), to: isoUtc(toMs) };
}

export function playsCursor(value: string): string {
  if (!PLAYS_CURSOR_PATTERN.test(value)) throw usageError("--cursor takes the data.next_cursor value of the previous page (pc_…).");
  return value;
}

export function playsLimit(value: string): string {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > PLAYS_LIMIT_MAX) {
    throw usageError(`--limit must be a whole number from 1 to ${PLAYS_LIMIT_MAX}.`);
  }
  return value;
}

/** Split one CSV record (without its line ending) into cells, RFC 4180 quoting. */
export function csvCells(record: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < record.length; index += 1) {
    const char = record[index]!;
    if (quoted) {
      if (char === "\"" && record[index + 1] === "\"") { cell += "\""; index += 1; }
      else if (char === "\"") quoted = false;
      else cell += char;
    } else if (char === "\"") quoted = true;
    else if (char === ",") { cells.push(cell); cell = ""; }
    else cell += char;
  }
  cells.push(cell);
  return cells;
}

/**
 * One CSV record with its CRLF line ending, quoting a cell that holds a comma,
 * quote or line break, and neutralizing spreadsheet formula prefixes on strings.
 */
export function csvRecord(cells: readonly (string | number | boolean | null | undefined)[]): string {
  const text = (cell: string | number | boolean | null | undefined): string => {
    let value = cell === null || cell === undefined ? "" : String(cell);
    if (typeof cell === "string" && /^[=+\-@\t\r]/.test(value)) value = `'${value}`;
    return /[",\r\n]/.test(value) ? `"${value.replaceAll("\"", "\"\"")}"` : value;
  };
  return `${cells.map(text).join(",")}\r\n`;
}

/** One plays CSV record with the fixed PLAY_CSV_COLUMNS layout. */
export function playCsvRecord(play: Partial<PlaybackPlay>): string {
  const playlistRevision = typeof play.playlist_revision === "number" && play.playlist_revision > 0
    ? String(play.playlist_revision)
    : "";
  return csvRecord([
    play.screen_id ?? "",
    play.playlist_id ?? "",
    play.page_id ?? "",
    play.primitive_id ?? "",
    play.media_id ?? "",
    play.primitive ?? "",
    play.started_at ?? "",
    play.received_at ?? "",
    play.manifest_revision ?? "",
    playlistRevision,
  ]);
}

/** One daily aggregate CSV record with the fixed AGGREGATE_CSV_COLUMNS layout. */
export function aggregateCsvRecord(row: Partial<PlaybackAggregate>): string {
  return csvRecord([
    row.screen_id ?? "",
    row.media_id ?? "",
    row.filename ?? "",
    row.primitive ?? "",
    row.day ?? "",
    row.play_count === undefined || row.play_count === null ? "" : String(row.play_count),
    row.last_page_id ?? "",
    row.last_manifest_revision ?? "",
    row.first_started_at ?? "",
    row.last_started_at ?? "",
  ]);
}

/** UTC YYYY-MM-DD calendar day prior to `day`. */
export function previousUtcDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** UTC YYYY-MM-DD calendar day shifted by `days` (negative walks backward). */
export function shiftUtcDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Walk GET /api/playback JSON pages from newest day backward when a page hits
 * the 200-row JSON cap, deduplicating by (day, screen_id, media_id).
 */
export async function* walkAggregatePages(
  bounds: { day?: string; day_from?: string; day_to?: string },
  firstItems: readonly PlaybackAggregate[],
  fetchPage: (query: { day_from?: string; day_to?: string }) => Promise<PlaybackAggregate[]>,
): AsyncGenerator<PlaybackAggregate[]> {
  const seen = new Set<string>();
  const unseen = (rows: readonly PlaybackAggregate[]): PlaybackAggregate[] => {
    const out: PlaybackAggregate[] = [];
    for (const row of rows) {
      const key = `${row.day}|${row.screen_id}|${row.media_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
    return out;
  };
  let items = [...firstItems];
  if (bounds.day !== undefined || items.length < AGGREGATE_PAGE_LIMIT) {
    const fresh = unseen(items);
    if (fresh.length > 0) yield fresh;
    return;
  }
  const newestDay = items[0]?.day;
  const floorDay = bounds.day_from ?? (newestDay ? shiftUtcDay(newestDay, -(AGGREGATE_DEFAULT_DAYS - 1)) : undefined);
  let cursorDayTo = bounds.day_to;
  for (;;) {
    let oldestDay = items[0]?.day ?? "";
    for (const row of items) {
      if (row.day && (!oldestDay || row.day < oldestDay)) oldestDay = row.day;
    }
    if (!oldestDay || (floorDay !== undefined && oldestDay <= floorDay)) {
      const fresh = unseen(floorDay === undefined ? items : items.filter((row) => row.day >= floorDay));
      if (fresh.length > 0) yield fresh;
      return;
    }
    let nextDayTo: string;
    if (cursorDayTo !== undefined && oldestDay === cursorDayTo) {
      // Every row of this page shares cursorDayTo; emit all of them and move to the prior day.
      const fresh = unseen(items);
      if (fresh.length > 0) yield fresh;
      nextDayTo = previousUtcDay(oldestDay);
    } else {
      // oldestDay may have been cut off mid-day by the 200-row cap; refetch from oldestDay downward.
      const fresh = unseen(items.filter((row) => row.day > oldestDay));
      if (fresh.length > 0) yield fresh;
      nextDayTo = oldestDay;
    }
    if (floorDay !== undefined && nextDayTo < floorDay) return;
    cursorDayTo = nextDayTo;
    items = await fetchPage({ ...(floorDay !== undefined ? { day_from: floorDay } : {}), day_to: cursorDayTo });
    if (items.length < AGGREGATE_PAGE_LIMIT) {
      const fresh = unseen(items);
      if (fresh.length > 0) yield fresh;
      return;
    }
  }
}

/** A CSV already in memory as a byte stream, so it goes through the same writers as a streamed export. */
export function csvByteStream(csv: string): TransportByteStream {
  const bytes = new TextEncoder().encode(csv);
  return {
    async *[Symbol.asyncIterator]() {
      if (bytes.byteLength > 0) yield bytes;
    },
  };
}

/**
 * Counts records in a streamed RFC 4180 body and keeps the header and the last
 * complete record. A newline inside a quoted cell does not end a record.
 */
export class CsvRecordCounter {
  records = 0;
  header: string | undefined;
  last: string | undefined;
  /** Bytes seen, and the offset just past the last complete record. */
  bytes = 0;
  completeBytes = 0;
  private current: number[] = [];
  private quoted = false;

  push(chunk: Uint8Array): void {
    for (const byte of chunk) {
      this.bytes += 1;
      if (byte === 0x22) this.quoted = !this.quoted;
      if (byte === 0x0a && !this.quoted) {
        const bytes = this.current.at(-1) === 0x0d ? this.current.slice(0, -1) : this.current;
        const text = Buffer.from(bytes).toString("utf8");
        if (this.records === 0) this.header = text;
        this.last = text;
        this.records += 1;
        this.current = [];
        this.completeBytes = this.bytes;
        continue;
      }
      this.current.push(byte);
    }
  }

  /** True when the body ended on a record boundary (the backend ends every record with CRLF). */
  get complete(): boolean {
    return this.records > 0 && this.completeBytes === this.bytes;
  }

  get rows(): number {
    return Math.max(0, this.records - 1);
  }

  /** Cells of the last complete data row (not the header). */
  lastRow(): string[] | undefined {
    return this.rows > 0 && this.last !== undefined ? csvCells(this.last) : undefined;
  }

  headerCells(): string[] {
    return csvCells(this.header ?? "");
  }
}

export interface CsvFileResult {
  path: string;
  bytes: number;
  rows: number;
  sha256: string;
  header: string[];
  last: string[] | undefined;
}

/**
 * The stream failed after the 200: the server aborts the connection on a
 * mid-stream failure, and a body that stops mid-row is never complete.
 * Carries what was received so the caller can say how to resume.
 */
export class CsvStreamFailure extends CliError {
  constructor(
    readonly failure: CliError,
    readonly rows: number,
    readonly header: string[],
    readonly lastRow: string[] | undefined,
    /** File holding the complete rows received, never the requested path. */
    readonly partialPath?: string,
  ) {
    super(failure.problem, failure.exitCode, failure.warnings);
  }
}

function endedMidRow(what: string, requestId: string | undefined): CliError {
  return networkError(`The ${what} CSV stream ended in the middle of a row.`, requestId);
}

/**
 * `file` when it does not exist, else the first free `stem-2ext`, `stem-3ext`, ...
 * (`plays.csv.partial` → `plays.csv.partial-2`; `plays-rest.csv` → `plays-rest-2.csv`).
 */
export async function unusedPath(file: string, extension = ""): Promise<string> {
  const stem = extension && file.endsWith(extension) ? file.slice(0, -extension.length) : file;
  for (let index = 1; index < 1000; index += 1) {
    const candidate = index === 1 ? file : `${stem}-${index}${extension && file.endsWith(extension) ? extension : ""}`;
    try {
      await stat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw error;
    }
  }
  throw usageError(`Too many earlier exports named ${file}; move them away and rerun.`);
}

/**
 * Stream the CSV body into a 0600 temp file beside the target, then rename it
 * into place only after a clean end on a record boundary. A transport failure
 * never renames onto the target: with `keepPartial` and at least one complete
 * row, the complete rows move to `<target>.partial`; otherwise the temp file is
 * removed. Bytes never reach stdout or the log.
 */
export async function writeCsvFile(
  body: TransportByteStream,
  outputPath: string,
  what: string,
  requestId: string | undefined,
  keepPartial = false,
): Promise<CsvFileResult> {
  const hash = createHash("sha256");
  const counter = new CsvRecordCounter();
  let failure: CliError | undefined;
  let temp: Awaited<ReturnType<typeof openTempFile>> | undefined;
  try {
    try {
      temp = await openTempFile(outputPath);
    } catch (error) {
      throw fileError(`Cannot create a temporary file beside ${outputPath}.`, error);
    }
    const { handle } = temp;
    try {
      try {
        for await (const chunk of body) {
          counter.push(chunk);
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.byteLength) {
            const written = await handle.write(chunk, offset, chunk.byteLength - offset);
            offset += written.bytesWritten;
          }
        }
        if (!counter.complete) failure = endedMidRow(what, requestId);
      } catch (error) {
        if (!(error instanceof CliError)) throw fileError(`Cannot write the ${what} CSV beside ${outputPath}.`, error);
        failure = error;
      }
      if (failure && keepPartial && counter.rows > 0) await handle.truncate(counter.completeBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (failure) {
      if (keepPartial && counter.rows > 0) {
        let partialPath: string | undefined;
        try {
          partialPath = await unusedPath(`${outputPath}.partial`);
          await rename(temp.path, partialPath);
        } catch {
          // Keep reporting the stream failure, not the rescue attempt.
          partialPath = undefined;
        }
        throw new CsvStreamFailure(failure, counter.rows, counter.headerCells(), counter.lastRow(), partialPath);
      }
      throw new CsvStreamFailure(failure, counter.rows, counter.headerCells(), counter.lastRow());
    }
    try {
      await rename(temp.path, outputPath);
    } catch (error) {
      throw fileError(`Cannot move the ${what} CSV into place at ${outputPath}.`, error);
    }
  } catch (error) {
    if (temp) await rm(temp.path, { force: true });
    if (error instanceof CliError) throw error;
    throw fileError(`Cannot write the ${what} CSV to ${outputPath}.`, error);
  } finally {
    temp?.release();
    await body.cancel?.();
  }
  return {
    path: outputPath,
    bytes: counter.bytes,
    rows: counter.rows,
    sha256: hash.digest("hex"),
    header: counter.headerCells(),
    last: counter.lastRow(),
  };
}

function writeChunk(stream: Writable, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: unknown) => reject(error);
    stream.once("error", onError);
    stream.write(chunk, (error?: Error | null) => {
      stream.removeListener("error", onError);
      if (error) reject(error);
      else resolve();
    });
  });
}

/** `--output -`: the CSV bytes are the whole of stdout. */
export async function writeCsvStdout(body: TransportByteStream, stdout: Writable, what: string, requestId: string | undefined): Promise<void> {
  const counter = new CsvRecordCounter();
  let failure: CliError | undefined;
  try {
    for await (const chunk of body) {
      counter.push(chunk);
      await writeChunk(stdout, chunk);
    }
    if (!counter.complete) failure = endedMidRow(what, requestId);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    failure = error;
  } finally {
    await body.cancel?.();
  }
  if (failure) throw new CsvStreamFailure(failure, counter.rows, counter.headerCells(), counter.lastRow());
}

/**
 * The tightest playback-export budget from a RateLimit response header
 * (`"playback-export-project";r=29;t=60, ...`): remaining requests and the
 * reset delay in seconds. Undefined when the response disclosed none.
 */
export function playbackExportBudget(header: string | undefined): { remaining: number; resetSeconds: number } | undefined {
  if (!header) return undefined;
  let budget: { remaining: number; resetSeconds: number } | undefined;
  for (const member of header.split(",")) {
    const match = /^\s*"?(playback-export-[a-z]+)"?((?:;[a-z]+=\d+)*)\s*$/.exec(member);
    if (!match) continue;
    const remaining = /;r=(\d+)/.exec(match[2]!)?.[1];
    const reset = /;t=(\d+)/.exec(match[2]!)?.[1];
    if (remaining === undefined) continue;
    const next = { remaining: Number(remaining), resetSeconds: reset === undefined ? 0 : Number(reset) };
    if (!budget || next.remaining < budget.remaining) budget = next;
  }
  return budget;
}

// Command handlers for the playback commands, loaded on demand.
import { isResourceID } from "../generated/resource-ids.js";
import { screenTag } from "../screen-fleet.js";
import { formatResultContext } from "../project-context.js";
import { normalizeInstant } from "../screen-control.js";
import { AGGREGATE_CSV_COLUMNS, AGGREGATE_MAX_DAYS, CsvStreamFailure, PLAY_CSV_COLUMNS, PLAYS_ALL_MAX_PAGES, PLAYS_LIMIT_MAX, PLAYS_SETTLE_MS, aggregateCsvRecord, csvRecord, playCsvRecord, playbackExportBudget, playsCursor, playsLimit, playsRange, unusedPath, walkAggregatePages, writeCsvFile, writeCsvStdout } from "../playback-export.js";
import { shellQuote } from "../temp-file.js";
import { type PlaybackAggregate, type PlaybackAggregateList, type PlaybackPlay, type PlaybackPlayList } from "../adapters/protocol.js";
import { flagBool, flagString, type ParsedArgs } from "../command-input.js";
import { ApiClient, requireToken } from "../client.js";
import { resolveConfig } from "../config.js";
import { successEnvelope, type ProblemNext, type Warning } from "../envelope.js";
import { ExitCode } from "../exit-codes.js";
import { CliError, makeProblem, unexpectedResponseError, usageError } from "../problems.js";
import type { CliRuntime } from "../runtime.js";
import type { TransportByteStream } from "../transport/types.js";
import { PLAYBACK_DAY_PATTERN, aggregateDays, clientFor, commandHandler, humanLines, playbackFormat, reportFileOf, requireFlagValue, resolveDownloadOutput, simpleGet, type CommandResult } from "../commands.js";


export const handlePlaybackList = commandHandler(playbackList);
export const handlePlaybackPlays = commandHandler(playbackPlays);

export function playbackFilterFlags(args: ParsedArgs): { screenId?: string; mediaId?: string } {
  requireFlagValue(args, "screen-id", "scr_01");
  requireFlagValue(args, "media-id", "med_01");
  const screenId = flagString(args.flags, "screen-id");
  const mediaId = flagString(args.flags, "media-id");
  if (screenId !== undefined && !isResourceID(screenId, "screen")) {
    throw usageError("--screen-id must be a screen identifier.");
  }
  if (mediaId !== undefined && !isResourceID(mediaId, "media")) {
    throw usageError("--media-id must start with med_.");
  }
  return { screenId, mediaId };
}

export async function playbackList(
  args: ParsedArgs,
  runtime: CliRuntime,
  resolved: Awaited<ReturnType<typeof resolveConfig>>,
): Promise<CommandResult> {
  const { screenId, mediaId } = playbackFilterFlags(args);
  for (const name of ["day", "day-from", "day-to"]) requireFlagValue(args, name, "2026-08-14");
  const day = flagString(args.flags, "day");
  if (day !== undefined && !PLAYBACK_DAY_PATTERN.test(day)) {
    throw usageError("--day must be a UTC calendar day as YYYY-MM-DD.");
  }
  const days = aggregateDays(flagString(args.flags, "day-from"), flagString(args.flags, "day-to"));
  if (day !== undefined && (days.day_from !== undefined || days.day_to !== undefined)) {
    throw usageError("Use --day for one UTC day, or --day-from/--day-to for a range, not both.");
  }
  const query = { screen_id: screenId, media_id: mediaId, day, ...days };
  const aggregateFile = await reportFileOf(args, runtime, resolved, "/api/playback", query, "play-aggregates", "playback aggregates", true);
  if (aggregateFile) return aggregateFile;
  if (playbackFormat(args, "playback list") === "csv") {
    return playbackAggregatesCsvExport(args, runtime, resolved, query);
  }
  return simpleGet(args, runtime, resolved, "/api/playback", "Playback", query);
}

/**
 * `playback plays` binds GET /api/playback/plays. The received_at window is
 * resolved locally (to = now, from = to - 24h by default, at most 31 days) and
 * sent explicitly, so every page of one export shares the same bounds.
 */
export async function playbackPlays(
  args: ParsedArgs,
  runtime: CliRuntime,
  resolved: Awaited<ReturnType<typeof resolveConfig>>,
): Promise<CommandResult> {
  const { screenId, mediaId } = playbackFilterFlags(args);
  for (const [name, example] of [["from", "7d"], ["to", "now"], ["tag", "Lobby"], ["cursor", "pc_NEXT"], ["limit", "500"]] as const) {
    requireFlagValue(args, name, example);
  }
  const tagValue = flagString(args.flags, "tag");
  const tag = tagValue === undefined ? undefined : screenTag(tagValue);
  const cursorValue = flagString(args.flags, "cursor");
  const cursor = cursorValue === undefined ? undefined : playsCursor(cursorValue);
  const limitValue = flagString(args.flags, "limit") ?? (typeof args.flags.limit === "number" ? String(args.flags.limit) : undefined);
  const limit = limitValue === undefined ? undefined : playsLimit(limitValue);
  if (args.flags.all !== undefined && args.flags.all !== true) throw usageError("--all takes no value.");
  const all = flagBool(args.flags, "all");
  const range = playsRange(flagString(args.flags, "from"), flagString(args.flags, "to"), runtime.now());
  const filters = { screen_id: screenId, media_id: mediaId, tag };
  const query = { from: range.from, to: range.to, ...filters };
  const playsFile = await reportFileOf(args, runtime, resolved, "/api/playback/plays", { ...query, cursor }, "plays", "plays", true);
  if (playsFile) return playsFile;
  const format = playbackFormat(args, "playback plays");
  // The server never returns the newest 5 seconds: report the effective end.
  const now = runtime.now().getTime();
  const reported = { from: range.from, to: Date.parse(range.to) > now - PLAYS_SETTLE_MS ? new Date(now - PLAYS_SETTLE_MS).toISOString().replace(/\.000Z$/, "Z") : range.to };

  if (format === "csv") {
    if (limit !== undefined) throw usageError("--limit is JSON-only; --format csv pages through the whole range at 1000 rows per request.");
    if (all) throw usageError("--all is JSON-only; --format csv already pages through the whole range.");
    return playbackPlaysCsvExport(args, runtime, resolved, {
      query: { ...query, cursor },
      range: reported,
    });
  }

  const client = clientFor(runtime, args, resolved.apiUrl, requireToken(resolved.token));
  const pageLimit = limit ?? (all ? String(PLAYS_LIMIT_MAX) : undefined);
  const items: PlaybackPlay[] = [];
  const warnings: Warning[] = [];
  let next: string | null = cursor ?? null;
  let pages = 0;
  while (true) {
    let response: Awaited<ReturnType<ApiClient["call"]>>;
    try {
      response = await client.call({
        method: "GET", path: "/api/playback/plays",
        query: { ...query, ...(next ? { cursor: next } : {}), ...(pageLimit ? { limit: pageLimit } : {}) },
      });
    } catch (error) {
      // --all keeps the pages it already has when the export budget runs out.
      if (pages === 0 || !(error instanceof CliError) || error.problem.code !== "rate_limited") throw error;
      const wait = error.problem.retry_after_seconds;
      warnings.push({ code: "playback_export_rate_limited", message: `--all stopped after ${pages} pages: the playback export budget is spent${wait === undefined ? "" : ` for ${wait} s`}. Continue with data.next after that.` });
      break;
    }
    const page = response.body as Partial<PlaybackPlayList> | undefined;
    items.push(...(Array.isArray(page?.items) ? page.items : []));
    next = typeof page?.next_cursor === "string" ? page.next_cursor : null;
    pages += 1;
    if (!all || !next) break;
    if (pages >= PLAYS_ALL_MAX_PAGES) {
      warnings.push({ code: "playback_plays_truncated", message: `--all stopped after ${PLAYS_ALL_MAX_PAGES} pages (${items.length} plays). Continue with data.next, or export the range with --format csv.` });
      break;
    }
    const budget = playbackExportBudget(response.headers.ratelimit);
    if (budget !== undefined && budget.remaining === 0) {
      warnings.push({ code: "playback_export_rate_limited", message: `--all stopped after ${pages} pages: the playback export budget is spent for ${budget.resetSeconds} s. Continue with data.next after that.` });
      break;
    }
  }

  const nextArgv = next ? playsNextArgv(reported, filters, next, limit, all) : undefined;
  const data = {
    items, next_cursor: next, from: reported.from, to: reported.to, pages,
    ...(nextArgv ? { next: { command: `screenrig ${shellQuote(nextArgv)}`, argv: nextArgv } } : {}),
  };
  return {
    envelope: successEnvelope(data, { request_id: client.requestId, warnings }),
    exitCode: ExitCode.Success,
    human: [
      `Playback plays ${reported.from} to ${reported.to} (${items.length}${pages > 1 ? ` in ${pages} pages` : ""})`,
      ...items.map((play) => [play.received_at, play.screen_id, play.media_id, play.primitive, play.page_id, play.playlist_id ?? "-"].join("  ")),
      ...(nextArgv ? [`next: screenrig ${shellQuote(nextArgv)}`] : []),
      ...warnings.map((warning) => `warning: ${warning.message}`),
    ].join("\n"),
  };
}

/**
 * `playback totals` binds GET /api/playback/totals. A day series spans at most
 * 366 days (92 narrowed to a screen or media), a ranking at most 92; top ranks
 * at most 100 screens or media (10 for screen_day) and never applies to a day series.
 */
export const handlePlaybackTotals = commandHandler(async (args, runtime, resolved) => {
  const { screenId, mediaId } = playbackFilterFlags(args);
  for (const [name, example] of [["by", "screen"], ["day-from", "2026-09-01"], ["day-to", "2026-09-30"], ["top", "5"]] as const) {
    requireFlagValue(args, name, example);
  }
  const by = flagString(args.flags, "by") ?? "day";
  if (by !== "day" && by !== "screen" && by !== "media" && by !== "screen_day") throw usageError("--by must be day, screen, media or screen_day.");
  const top = flagString(args.flags, "top");
  let maxDays = 92;
  let scope = " for a ranking";
  if (by === "day") {
    if (top !== undefined) throw usageError("--top ranks screens or media: use it with --by screen, media or screen_day.");
    if (screenId === undefined && mediaId === undefined) {
      maxDays = AGGREGATE_MAX_DAYS;
      scope = "";
    } else {
      scope = " with --screen-id or --media-id";
    }
  } else {
    if (screenId !== undefined || mediaId !== undefined) throw usageError("--screen-id and --media-id narrow only --by day.");
    const topMax = by === "screen_day" ? 10 : 100;
    if (top !== undefined && (!/^\d+$/.test(top) || Number(top) < 1 || Number(top) > topMax)) {
      throw usageError(`--top must be a whole number from 1 to ${topMax} with --by ${by}.`);
    }
  }
  const days = aggregateDays(flagString(args.flags, "day-from"), flagString(args.flags, "day-to"), maxDays, scope);
  return simpleGet(args, runtime, resolved, "/api/playback/totals", "Playback totals", {
    by: flagString(args.flags, "by"), screen_id: screenId, media_id: mediaId, top, ...days,
  });
}, true);

/**
 * `playback completeness` binds GET /api/playback/completeness: how many of the
 * plays Players numbered reached screenRIG, per UTC day and for the window, and
 * the gaps where numbered plays went missing (newest first). A window spans at
 * most 92 days; --limit caps the gaps listed.
 */
export const handlePlaybackCompleteness = commandHandler(async (args, runtime, resolved) => {
  const { screenId } = playbackFilterFlags(args);
  for (const [name, example] of [["day-from", "2026-09-01"], ["day-to", "2026-09-30"], ["limit", "100"]] as const) {
    requireFlagValue(args, name, example);
  }
  const limit = flagString(args.flags, "limit");
  if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 500)) {
    throw usageError("--limit must be a whole number from 1 to 500.");
  }
  const days = aggregateDays(flagString(args.flags, "day-from"), flagString(args.flags, "day-to"), 92, "");
  return simpleGet(args, runtime, resolved, "/api/playback/completeness", "Playback completeness", {
    screen_id: screenId, limit, ...days,
  });
}, true);

export function playsNextArgv(
  range: { from: string; to: string },
  filters: { screen_id?: string; media_id?: string; tag?: string },
  cursor: string,
  limit: string | undefined,
  all: boolean,
): string[] {
  return [
    "playback", "plays", "--from", range.from, "--to", range.to,
    ...(filters.screen_id ? ["--screen-id", filters.screen_id] : []),
    ...(filters.media_id ? ["--media-id", filters.media_id] : []),
    ...(filters.tag ? ["--tag", filters.tag] : []),
    "--cursor", cursor,
    ...(limit ? ["--limit", limit] : []),
    ...(all ? ["--all"] : []),
  ];
}

/**
 * Local CSV export from GET /api/playback/plays JSON pages (up to 1000 rows per
 * request) into a private temp file renamed into place on completion, or to
 * stdout only with --output -. A failure on page 2+ keeps the complete rows
 * received in FILE.partial and emits a --cursor continuation command.
 */
async function playbackPlaysCsvExport(
  args: ParsedArgs,
  runtime: CliRuntime,
  resolved: Awaited<ReturnType<typeof resolveConfig>>,
  spec: {
    query: Record<string, string | undefined>;
    range: { from: string; to: string };
  },
): Promise<CommandResult> {
  const what = "playback plays";
  const toStdout = flagString(args.flags, "output") === "-";
  const outputPath = toStdout ? undefined : await resolveDownloadOutput(runtime.cwd(), "./playback-plays.csv", args.flags);
  const client = clientFor(runtime, args, resolved.apiUrl, requireToken(resolved.token));

  const fetchPage = async (cursor: string | undefined) => {
    const response = await client.call({
      method: "GET",
      path: "/api/playback/plays",
      query: { ...spec.query, limit: String(PLAYS_LIMIT_MAX), ...(cursor ? { cursor } : { cursor: undefined }) },
      omitResponseBody: true,
    });
    const body = response.body;
    if (!body || typeof body !== "object" || !Array.isArray((body as Partial<PlaybackPlayList>).items)) {
      throw unexpectedResponseError(`The ${what} export returned an unexpected JSON response.`, client.requestId);
    }
    const page = body as PlaybackPlayList;
    return {
      items: page.items,
      nextCursor: typeof page.next_cursor === "string" && page.next_cursor !== "" ? page.next_cursor : null,
      headers: response.headers,
    };
  };

  // Validate and fetch the first page before opening a temp file or writing stdout.
  const firstPage = await fetchPage(spec.query.cursor);
  let nextCursor = firstPage.nextCursor;
  let lastHeaders = firstPage.headers;
  let resumeCursor: string | undefined = nextCursor ?? undefined;
  const encoder = new TextEncoder();
  const body: TransportByteStream = {
    async *[Symbol.asyncIterator]() {
      yield encoder.encode(csvRecord(PLAY_CSV_COLUMNS));
      if (firstPage.items.length > 0) {
        yield encoder.encode(firstPage.items.map(playCsvRecord).join(""));
      }
      while (nextCursor !== null) {
        const budget = playbackExportBudget(lastHeaders.ratelimit);
        if (budget !== undefined && budget.remaining === 0) {
          throw new CliError(
            makeProblem(
              "rate_limited",
              "Too many requests",
              429,
              `The playback export budget is spent for ${budget.resetSeconds} s.`,
              { retry_after_seconds: budget.resetSeconds },
            ),
            ExitCode.RateLimited,
          );
        }
        const page = await fetchPage(nextCursor);
        if (page.items.length > 0) {
          yield encoder.encode(page.items.map(playCsvRecord).join(""));
        }
        nextCursor = page.nextCursor;
        lastHeaders = page.headers;
        resumeCursor = nextCursor ?? undefined;
      }
    },
  };

  const buildArgv = (overrides: Record<string, string | undefined>, output: string): string[] => {
    const merged: Record<string, string | undefined> = { ...spec.query, ...overrides };
    const argv = [...args.command];
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined && key !== "format") argv.push(`--${key.replaceAll("_", "-")}`, value);
    }
    argv.push("--format", "csv", "--output", output);
    return argv;
  };
  const rerun = (output: string): ProblemNext => {
    const argv = buildArgv({}, output);
    return { command: `screenrig ${shellQuote(argv)}`, argv, reason: "Rerun the same export; nothing was written." };
  };
  const resume = (failure: CsvStreamFailure, output: string): ProblemNext => {
    if (resumeCursor !== undefined) {
      const argv = buildArgv({ cursor: resumeCursor }, output);
      return {
        command: `screenrig ${shellQuote(argv)}`,
        argv,
        reason: `Continue the export from cursor ${resumeCursor} without repeating earlier rows.`,
      };
    }
    const index = failure.header.indexOf("received_at");
    const last = index >= 0 ? failure.lastRow?.[index] : undefined;
    const from = last !== undefined ? normalizeInstant(last) : undefined;
    if (from !== undefined) {
      const argv = buildArgv({ from, cursor: undefined }, output);
      return {
        command: `screenrig ${shellQuote(argv)}`,
        argv,
        reason: `Export the rest of the range from ${from}, the last received_at received. Rows received at that instant appear in both files; drop the repeats when joining them.`,
      };
    }
    return rerun(output);
  };

  return finishCsvExport({
    runtime, client, body, toStdout, outputPath, what, keepPartial: true, range: spec.range, rerun, resume,
  });
}

/**
 * Local CSV export from GET /api/playback JSON (walking day_to backward when
 * a page hits the 200-row JSON cap), written atomically or streamed to stdout.
 */
async function playbackAggregatesCsvExport(
  args: ParsedArgs,
  runtime: CliRuntime,
  resolved: Awaited<ReturnType<typeof resolveConfig>>,
  query: { screen_id?: string; media_id?: string; day?: string; day_from?: string; day_to?: string },
): Promise<CommandResult> {
  const what = "playback aggregates";
  const toStdout = flagString(args.flags, "output") === "-";
  const outputPath = toStdout ? undefined : await resolveDownloadOutput(runtime.cwd(), "./playback-aggregates.csv", args.flags);
  const client = clientFor(runtime, args, resolved.apiUrl, requireToken(resolved.token));

  const fetchPage = async (dayQuery: { day?: string; day_from?: string; day_to?: string }): Promise<PlaybackAggregate[]> => {
    const response = await client.call({
      method: "GET",
      path: "/api/playback",
      query: { screen_id: query.screen_id, media_id: query.media_id, ...dayQuery },
      omitResponseBody: true,
    });
    const body = response.body;
    if (!body || typeof body !== "object" || !Array.isArray((body as Partial<PlaybackAggregateList>).items)) {
      throw unexpectedResponseError(`The ${what} export returned an unexpected JSON response.`, client.requestId);
    }
    return (body as PlaybackAggregateList).items;
  };

  const firstItems = await fetchPage({ day: query.day, day_from: query.day_from, day_to: query.day_to });
  const encoder = new TextEncoder();
  const body: TransportByteStream = {
    async *[Symbol.asyncIterator]() {
      yield encoder.encode(csvRecord(AGGREGATE_CSV_COLUMNS));
      for await (const batch of walkAggregatePages(query, firstItems, fetchPage)) {
        yield encoder.encode(batch.map(aggregateCsvRecord).join(""));
      }
    },
  };

  const rerun = (output: string): ProblemNext => {
    const argv = [...args.command];
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) argv.push(`--${key.replaceAll("_", "-")}`, value);
    }
    argv.push("--format", "csv", "--output", output);
    return { command: `screenrig ${shellQuote(argv)}`, argv, reason: "Rerun the same export; nothing was written." };
  };

  return finishCsvExport({
    runtime, client, body, toStdout, outputPath, what, keepPartial: false, rerun, resume: (_failure, output) => rerun(output),
  });
}

async function finishCsvExport(spec: {
  runtime: CliRuntime;
  client: ApiClient;
  body: TransportByteStream;
  toStdout: boolean;
  outputPath: string | undefined;
  what: string;
  keepPartial: boolean;
  range?: { from: string; to: string };
  rerun: (output: string) => ProblemNext;
  resume: (failure: CsvStreamFailure, output: string) => ProblemNext;
}): Promise<CommandResult> {
  if (spec.toStdout) {
    try {
      if (formatResultContext(spec.runtime)) spec.runtime.stderr.write(`${formatResultContext(spec.runtime)}\n`);
      await writeCsvStdout(spec.body, spec.runtime.stdout, spec.what, spec.client.requestId);
    } catch (error) {
      // CSV bytes may already be on stdout; the error goes to stderr instead of an envelope.
      const lines = [`error: ${error instanceof CliError ? error.problem.detail : `the ${spec.what} CSV could not be written to stdout.`} stdout holds an incomplete export.`];
      if (error instanceof CsvStreamFailure) lines.push(`next: ${spec.resume(error, "-").command}`);
      try {
        spec.runtime.stderr.write(`${lines.join("\n")}\n`);
      } catch {
        // stderr may be gone too; the exit code still reports the failure.
      }
      return { envelope: successEnvelope({}), exitCode: error instanceof CliError ? error.exitCode : ExitCode.Unexpected, human: "", output: "stream" };
    }
    return { envelope: successEnvelope({}), exitCode: ExitCode.Success, human: "", output: "stream" };
  }
  let file: Awaited<ReturnType<typeof writeCsvFile>>;
  try {
    file = await writeCsvFile(spec.body, spec.outputPath!, spec.what, spec.client.requestId, spec.keepPartial);
  } catch (error) {
    if (!(error instanceof CsvStreamFailure)) throw error;
    const kept = error.partialPath
      ? ` The ${error.rows} complete rows received are in ${error.partialPath}; ${spec.outputPath} was not written.`
      : ` Nothing was written to ${spec.outputPath}.`;
    const next = error.partialPath
      ? spec.resume(error, await unusedPath(`${spec.outputPath!.replace(/\.csv$/i, "")}-rest.csv`, ".csv"))
      : spec.rerun(spec.outputPath!);
    throw new CliError(
      {
        ...error.problem,
        detail: `The ${spec.what} CSV export failed after the export started: ${error.problem.detail}${kept}`,
        hint: error.partialPath
          ? "Run the next command to export the rows that were not received; the complete rows already received stay in the partial file."
          : "Run the next command to start the export again.",
        next,
      },
      error.exitCode,
      error.warnings,
    );
  }
  const receivedIndex = file.header.indexOf("received_at");
  const lastReceivedAt = receivedIndex >= 0 ? file.last?.[receivedIndex] : undefined;
  const data = {
    path: file.path,
    bytes: file.bytes,
    rows: file.rows,
    sha256: file.sha256,
    content_type: "text/csv",
    ...(spec.range ? { from: spec.range.from, to: spec.range.to } : {}),
    ...(lastReceivedAt ? { last_received_at: lastReceivedAt } : {}),
  };
  return {
    envelope: successEnvelope(data, { request_id: spec.client.requestId }),
    exitCode: ExitCode.Success,
    human: humanLines(`${spec.what[0]!.toUpperCase()}${spec.what.slice(1)} exported`, [
      ["path", file.path],
      ["rows", String(file.rows)],
      ["bytes", String(file.bytes)],
      ["sha256", file.sha256],
      ["range", spec.range ? `${spec.range.from} to ${spec.range.to}` : undefined],
      ["last_received_at", lastReceivedAt],
    ]),
  };
}

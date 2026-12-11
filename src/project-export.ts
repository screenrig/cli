import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { PlaybackAggregate, PlaybackPlay } from "./adapters/protocol.js";
import { AGGREGATE_CSV_COLUMNS, PLAY_CSV_COLUMNS, PLAYS_LIMIT_MAX, aggregateCsvRecord, csvRecord, playCsvRecord, walkAggregatePages } from "./playback-export.js";
import { CliError } from "./problems.js";
import { REPORT_MAX_ROWS, appendReportTable, isReportTable, renderReportCsv, tableFromJson, type ReportTable } from "./report-format.js";

/**
 * `project export DIR`: project data in open formats with section outcomes, composed
 * from the project's own read routes. JSON for the configuration (screens,
 * folders, tags, playlists with revisions, schedules, campaigns, cards, sources,
 * notifications, webhooks, application metadata and K/V, triggers), the original media files
 * with a manifest of hashes, CSV for plays, uptime and alerts, and the event log
 * as JSON lines. Secrets are never read back by the routes (a webhook's signing
 * secret, a source's credentials) and are stripped again here.
 *
 * A rerun is safe: every JSON file is rewritten whole, a media file that is
 * already complete (its size and SHA-256 match the project's record) is kept,
 * and a partly downloaded one continues from the bytes it has.
 */

export const EXPORT_FORMAT = "screenrig.export/v1";
const PLAYS_WINDOW_DAYS = 31;
const PLAYS_LOOKBACK_DAYS = 400;
const UPTIME_LOOKBACK_DAYS = 365;
const DAY_MS = 86_400_000;

/** What the export reads from a project. */
export interface ExportApi {
  /** GET a JSON route. */
  get(pathName: string, query?: Record<string, string | undefined>): Promise<unknown>;
  /** GET a cursor-paged list whole: every page's items. */
  list(pathName: string, query?: Record<string, string | undefined>): Promise<unknown[]>;
  /** GET the bytes from `offset` on (a Range request) and append them to target. */
  append(pathName: string, offset: number, target: string): Promise<void>;
}

export interface ExportOptions {
  directory: string;
  media: boolean;
  /** First UTC day of the CSV data and the event log; default the longest lookback a plan keeps, and the whole log. */
  since?: string;
  now: Date;
  progress?: (line: string) => void;
}

export interface ExportedFile { path: string; bytes: number; sha256: string }
export interface ExportSection { name: string; status: "ok" | "skipped" | "failed"; files: number; detail?: string; code?: string }
export interface ExportResult {
  directory: string;
  sections: ExportSection[];
  files: ExportedFile[];
  media: { listed: number; downloaded: number; kept: number; failed: number };
  failed: number;
}

export async function sha256Of(file: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).byteLength;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Validate an API-derived path segment before joining it into an export path. */
function safePathSegment(raw: unknown, label: string): string {
  const value = typeof raw === "string" || (typeof raw === "number" && Number.isFinite(raw)) ? String(raw) : "";
  if (
    value.length === 0
    || value === "."
    || value === ".."
    || value.includes("/")
    || value.includes("\\")
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`Invalid ${label} path segment in export response.`);
  }
  return value;
}

/** Resolve a relative export path and ensure it stays inside `root`. */
function resolveExportPath(root: string, relative: string): string {
  const resolved = path.resolve(root, relative);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new Error(`Export path escapes target directory: ${relative}`);
  }
  return resolved;
}

/** Write text or bytes whole through a unique temp file beside the target, so an interrupted run leaves the earlier copy. */
async function writeAtomic(target: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomBytes(8).toString("hex")}.part`;
  const handle = await open(temp, "wx", 0o600);
  try {
    if (typeof content === "string") await handle.writeFile(content, "utf8");
    else await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

const asArray = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item)) : [];

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** A receiver URL is often its only credential: keep the origin. */
function origin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

/** Drop what could be a credential from a record, keeping the names of the secrets. */
export function stripSecrets(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record };
  delete out.secret;
  if (typeof out.url === "string") {
    out.url_origin = origin(out.url);
    delete out.url;
  }
  if (out.secrets && typeof out.secrets === "object") {
    out.secret_names = Object.keys(out.secrets as Record<string, unknown>).sort();
    delete out.secrets;
  }
  return out;
}

/** A screen that has no such schedule (a 404) exports it as null; any other failure stays one. */
function absent(error: unknown): null {
  if (error instanceof CliError && error.problem.status === 404) return null;
  throw error;
}

/** Run `work` over every item, a few at a time, results in order; the first failure ends it. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** How many requests of one section run at once. */
const CONCURRENCY = 8;

/** A listed resource must be read; its disappearance is an incomplete copy. */
class RequiredExportReadError extends Error {}

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

/** The file extension of a media content type; the media id alone names the file otherwise. */
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/ogg": "ogg",
};

export async function runProjectExport(api: ExportApi, options: ExportOptions): Promise<ExportResult> {
  const root = path.resolve(options.directory);
  await mkdir(root, { recursive: true });
  const say = options.progress ?? (() => undefined);
  const sections: ExportSection[] = [];
  const written = new Set<string>();
  let playlistHasApplications = false;
  const result: ExportResult = { directory: root, sections, files: [], media: { listed: 0, downloaded: 0, kept: 0, failed: 0 }, failed: 0 };

  const json = async (relative: string, value: unknown): Promise<void> => {
    await writeAtomic(resolveExportPath(root, relative), `${JSON.stringify(value, null, 2)}\n`);
    written.add(relative);
    if (relative.startsWith("playlists/")) {
      // Revision details wrap the historical playlist; the catalog and current
      // playlist do not. Old pins still need files even after an app is deleted.
      for (const item of Array.isArray(value) ? asArray(value) : [asRecord(value)]) {
        const playlist = asRecord(item.playlist ?? item);
        if (asArray(playlist.pages).some((page) => asArray(page.primitives).some((primitive) => primitive.primitive === "application"))) {
          playlistHasApplications = true;
        }
      }
    }
  };
  const requiredGet = async (pathName: string): Promise<unknown> => {
    try {
      return await api.get(pathName);
    } catch (error) {
      throw new RequiredExportReadError(`Could not export ${pathName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  const requiredList = async (pathName: string): Promise<unknown[]> => {
    try {
      return await api.list(pathName);
    } catch (error) {
      throw new RequiredExportReadError(`Could not export ${pathName}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  const section = async (name: string, run: () => Promise<number>): Promise<void> => {
    say(`exporting ${name}`);
    try {
      sections.push({ name, status: "ok", files: await run() });
    } catch (error) {
      const cause = error instanceof RequiredExportReadError ? error.cause : error;
      const problem = cause instanceof CliError ? cause.problem : undefined;
      // A route this credential or plan does not reach is skipped, not a failure of the copy:
      // feature_not_in_plan is a plan feature (the audit log) the project's plan does not include.
      const skipped = !(error instanceof RequiredExportReadError) && (problem?.status === 403 || problem?.status === 404 || problem?.code === "forbidden" || problem?.code === "not_ready" || problem?.code === "feature_not_in_plan");
      sections.push({ name, status: skipped ? "skipped" : "failed", files: 0, detail: error instanceof RequiredExportReadError ? error.message : problem?.detail ?? (error instanceof Error ? error.message : String(error)), code: problem?.code });
      if (!skipped) result.failed += 1;
    }
  };

  let projectCreated: string | undefined;
  await section("project", async () => {
    const project = asRecord(await api.get("/api/project"));
    projectCreated = typeof project.created_at === "string" ? project.created_at : undefined;
    await json("project.json", project);
    return 1;
  });

  let screens: Array<Record<string, unknown>> = [];
  await section("screens", async () => {
    screens = [...asArray(await api.list("/api/screens")), ...asArray(await api.list("/api/screens", { state: "archived" }))];
    await json("screens/screens.json", screens);
    const tags = new Map<string, string[]>();
    for (const screen of screens) {
      for (const tag of Array.isArray(screen.tags) ? screen.tags as string[] : []) tags.set(tag, [...(tags.get(tag) ?? []), String(screen.id)]);
    }
    await json("tags.json", [...tags.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([tag, ids]) => ({ tag, screen_ids: ids })));
    return 2;
  });

  await section("screen schedules", async () => {
    const schedules = await mapLimit(screens, CONCURRENCY, async (screen) => {
      const id = String(screen.id);
      const playlist = await api.get(`/api/screens/${id}/playlist-schedule`).catch(absent);
      const display = await api.get(`/api/screens/${id}/display-schedule`).catch(absent);
      return { screen_id: id, playlist_schedule: playlist, display_schedule: display, takeover: screen.takeover ?? null, effective_playlist: screen.effective_playlist ?? null };
    });
    await json("screens/schedules.json", schedules);
    return 1;
  });

  await section("folders", async () => {
    await json("screens/folders.json", asArray(asRecord(await api.get("/api/screen-folders")).items));
    await json("media/folders.json", asArray(asRecord(await api.get("/api/media-folders")).items));
    return 2;
  });

  await section("playlists", async () => {
    const playlists = asArray(await api.list("/api/playlists"));
    await json("playlists/playlists.json", playlists);
    const counts = await mapLimit(playlists, CONCURRENCY, async (playlist) => {
      const id = safePathSegment(playlist.id, "playlist id");
      await json(`playlists/${id}/playlist.json`, await api.get(`/api/playlists/${id}`));
      const revisions = asArray(await api.list(`/api/playlists/${id}/revisions`));
      await json(`playlists/${id}/revisions.json`, revisions);
      await mapLimit(revisions, CONCURRENCY, async (revision) => {
        const number = safePathSegment(revision.revision ?? revision.number, "playlist revision");
        await json(`playlists/${id}/revisions/${number}.json`, await api.get(`/api/playlists/${id}/revisions/${number}`));
      });
      return revisions.length + 2;
    });
    return 1 + counts.reduce((sum, count) => sum + count, 0);
  });

  await section("campaigns", async () => {
    await json("campaigns.json", asArray(asRecord(await api.get("/api/campaigns")).items));
    return 1;
  });

  await section("direct campaigns", async () => {
    await json("advertising/direct-campaigns.json", asArray(asRecord(await api.get("/api/advertising/direct-campaigns")).items));
    return 1;
  });

  await section("cards", async () => {
    const cards = asArray(await api.list("/api/cards"));
    const data = asArray(await api.list("/api/card-data"));
    // Lists carry only definitions and summaries. Read all documents before
    // replacing either file so a failed read never publishes a partial set.
    const cardDetails = await mapLimit(cards, CONCURRENCY, (card) => requiredGet(`/api/cards/${encodeURIComponent(String(card.id))}`));
    const documents = await mapLimit(data, CONCURRENCY, (entry) => requiredGet(`/api/card-data/${encodeURIComponent(String(entry.key))}`));
    await json("cards/cards.json", cardDetails);
    await json("cards/card-data.json", documents);
    return 2;
  });

  await section("sources", async () => {
    await json("sources.json", asArray(await api.list("/api/sources")).map(stripSecrets));
    return 1;
  });

  await section("notifications", async () => {
    await json("notifications.json", asArray(asRecord(await api.get("/api/notifications")).items).map(stripSecrets));
    await json("alert-mutes.json", asArray(asRecord(await api.get("/api/alert-mutes")).items));
    return 2;
  });

  await section("webhooks", async () => {
    await json("webhooks.json", asArray(asRecord(await api.get("/api/webhooks")).items).map(stripSecrets));
    return 1;
  });

  let applications: Array<Record<string, unknown>> = [];
  await section("applications", async () => {
    applications = asArray(await api.list("/api/applications"));
    await json("applications.json", applications);
    await json("triggers.json", asArray(asRecord(await api.get("/api/triggers")).items).map(stripSecrets));
    for (const application of applications) {
      const appId = safePathSegment(application.id, "application id");
      const id = encodeURIComponent(appId);
      const kvPath = `/api/applications/${id}/kv`;
      const entries = asArray(await requiredList(kvPath));
      // The list holds metadata only. Preserve the binary-safe value and its
      // metadata from every detail read, including an empty value. Read the
      // whole application before replacing its file on a refresh.
      const values = await mapLimit(entries, CONCURRENCY, (entry) => requiredGet(`${kvPath}/${encodeURIComponent(String(entry.key))}`));
      await json(`applications/${id}/kv.json`, values);
    }
    return applications.length + 2;
  });

  if (applications.length > 0 || playlistHasApplications) {
    sections.push({
      name: "application files", status: "failed", files: 0, code: "application_content_omitted",
      detail: "Published application files (HTML, scripts, stylesheets and other release assets), including playlist-pinned releases, are omitted. Retain the original application archives alongside this export; rerunning does not add these files.",
    });
    result.failed += 1;
  }

  await section("report subscriptions", async () => {
    await json("report-subscriptions.json", asArray(asRecord(await api.get("/api/report-subscriptions")).items));
    return 1;
  });

  await section("event log", async () => {
    const target = resolveExportPath(root, "log/events.jsonl");
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${randomBytes(8).toString("hex")}.part`;
    const handle = await open(temp, "wx", 0o600);
    let closed = false;
    try {
      if (options.since === undefined) {
        let after: string | undefined;
        for (;;) {
          const page = asRecord(await api.get("/api/events", { limit: "200", ...(after ? { after } : {}) }));
          const items = asArray(page.items);
          if (items.length > 0) await handle.write(`${items.map((item) => JSON.stringify(item)).join("\n")}\n`);
          const next = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
          if (!next || items.length === 0) break;
          after = next;
        }
      } else {
        // From --since on: newest first until the first event before the day, then written oldest first.
        const from = `${options.since}T00:00:00Z`;
        const kept: Array<Record<string, unknown>> = [];
        let before: string | undefined;
        for (let done = false; !done;) {
          const page = asRecord(await api.get("/api/events", { limit: "200", order: "desc", ...(before ? { before } : {}) }));
          const items = asArray(page.items);
          for (const item of items) {
            if (typeof item.at === "string" && item.at < from) {
              done = true;
              break;
            }
            kept.push(item);
          }
          const next = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
          if (!next || items.length === 0) done = true;
          before = next;
        }
        if (kept.length > 0) await handle.write(`${kept.reverse().map((item) => JSON.stringify(item)).join("\n")}\n`);
      }
      await handle.sync();
      await handle.close();
      closed = true;
      await rename(temp, target);
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    written.add("log/events.jsonl");
    return 1;
  });

  // The audit log: every configuration change with its before and after, and the
  // chain head, so the copy carries its own anchor (audit verify --anchor).
  await section("audit log", async () => {
    const target = resolveExportPath(root, "log/audit.jsonl");
    await mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${randomBytes(8).toString("hex")}.part`;
    const handle = await open(temp, "wx", 0o600);
    let closed = false;
    try {
      // The head first: entries chained after it are newer than the anchor.
      const head = asRecord(await api.get("/api/audit/head"));
      let cursor: string | undefined;
      const query = options.since === undefined ? {} : { since: `${options.since}T00:00:00Z` };
      const kept: Array<Record<string, unknown>> = [];
      for (;;) {
        // Newest first, page by page; the file is written oldest first.
        const page = asRecord(await api.get("/api/audit", { limit: "200", ...query, ...(cursor ? { cursor } : {}) }));
        const items = asArray(page.items);
        kept.push(...items);
        const next = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
        if (!next || items.length === 0) break;
        cursor = next;
      }
      if (kept.length > 0) await handle.write(`${kept.reverse().map((item) => JSON.stringify(item)).join("\n")}\n`);
      await handle.sync();
      await json("log/audit-head.json", head);
      await handle.close();
      closed = true;
      await rename(temp, target);
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    written.add("log/audit.jsonl");
    return 2;
  });

  const localCsv = async (relative: string, table: ReportTable): Promise<void> => {
    await writeAtomic(resolveExportPath(root, relative), renderReportCsv(table));
    written.add(relative);
  };
  const today = dayOf(options.now);
  const playsFrom = dayOf(new Date(options.now.getTime() - (PLAYS_LOOKBACK_DAYS - 1) * DAY_MS));
  const created = projectCreated ? projectCreated.slice(0, 10) : playsFrom;
  const since = options.since ?? (created > playsFrom ? created : playsFrom);
  const uptimeFrom = (() => {
    const limit = dayOf(new Date(options.now.getTime() - (UPTIME_LOOKBACK_DAYS - 1) * DAY_MS));
    return since > limit ? since : limit;
  })();
  // Uptime is a report, in every plan; the plays and alerts files are log exports
  // (Premium), so a plan without them skips that section and keeps the uptime files.
  await section("uptime", async () => {
    const dailyBody = await api.get("/api/uptime/daily", { day_from: uptimeFrom, day_to: today });
    await localCsv("data/uptime-daily.csv", tableFromJson("uptime_daily", "Daily uptime", dailyBody, options.now));
    const byScreenBody = await api.get("/api/reports/uptime", { group_by: "screen", from: uptimeFrom, to: today });
    const byScreen = isReportTable(byScreenBody) ? byScreenBody : tableFromJson("uptime", "Uptime", byScreenBody, options.now);
    await localCsv("data/uptime-by-screen.csv", byScreen);
    return 2;
  });

  await section("plays and alerts", async () => {
    // Aggregates: walk GET /api/playback JSON pages and write RFC 4180 CSV locally.
    const fetchAggregates = async (query: { day_from?: string; day_to?: string }): Promise<PlaybackAggregate[]> =>
      asArray(asRecord(await api.get("/api/playback", query)).items) as unknown as PlaybackAggregate[];
    const firstAggregates = await fetchAggregates({ day_from: uptimeFrom, day_to: today });
    const aggregateRows: string[] = [csvRecord(AGGREGATE_CSV_COLUMNS)];
    for await (const batch of walkAggregatePages({ day_from: uptimeFrom, day_to: today }, firstAggregates, fetchAggregates)) {
      for (const row of batch) aggregateRows.push(aggregateCsvRecord(row));
    }
    await writeAtomic(resolveExportPath(root, "data/play-aggregates.csv"), aggregateRows.join(""));
    written.add("data/play-aggregates.csv");
    // Plays: paginate GET /api/playback/plays JSON across <=31-day windows into one atomic CSV file.
    const playsTarget = resolveExportPath(root, "data/plays.csv");
    await mkdir(path.dirname(playsTarget), { recursive: true });
    const playsTemp = `${playsTarget}.${randomBytes(8).toString("hex")}.part`;
    const handle = await open(playsTemp, "wx", 0o600);
    let closed = false;
    try {
      await handle.write(csvRecord(PLAY_CSV_COLUMNS));
      for (let start = Date.parse(`${since}T00:00:00Z`); start < options.now.getTime(); start += PLAYS_WINDOW_DAYS * DAY_MS) {
        const end = Math.min(start + PLAYS_WINDOW_DAYS * DAY_MS, options.now.getTime() - 5_000);
        if (end <= start) break;
        let cursor: string | undefined;
        for (;;) {
          const page = asRecord(await api.get("/api/playback/plays", {
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
            limit: String(PLAYS_LIMIT_MAX),
            ...(cursor ? { cursor } : {}),
          }));
          const items = asArray(page.items) as unknown as PlaybackPlay[];
          if (items.length > 0) await handle.write(items.map(playCsvRecord).join(""));
          const next = typeof page.next_cursor === "string" && page.next_cursor !== "" ? page.next_cursor : undefined;
          if (!next || (items.length === 0 && next === cursor)) break;
          cursor = next;
        }
      }
      await handle.sync();
      await handle.close();
      closed = true;
      await rename(playsTemp, playsTarget);
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      await rm(playsTemp, { force: true }).catch(() => undefined);
      throw error;
    }
    written.add("data/plays.csv");
    let alertsTable: ReportTable | undefined;
    let before: string | undefined;
    for (let page = 0; page < 60; page++) {
      const body = await api.get("/api/alerts", { state: "all", limit: "200", ...(before ? { before } : {}) });
      const part = tableFromJson("alerts_list", "Alerts", body, options.now);
      if (!alertsTable) alertsTable = part;
      else appendReportTable(alertsTable, part);
      const next = body && typeof body === "object" && !Array.isArray(body) ? (body as { next_cursor?: unknown }).next_cursor : undefined;
      if (typeof next !== "string" || next === "" || alertsTable.rows.length >= REPORT_MAX_ROWS) break;
      before = next;
    }
    await localCsv("data/alerts.csv", alertsTable ?? tableFromJson("alerts_list", "Alerts", { items: [] }, options.now));
    return 3;
  });

  await section("media", async () => {
    const items = asArray(await api.list("/api/media"));
    result.media.listed = items.length;
    const manifest: Array<Record<string, unknown>> = [];
    let files = 0;
    for (const item of items) {
      const id = safePathSegment(item.id, "media id");
      const extension = EXTENSIONS[String(item.content_type ?? "").toLowerCase()] ?? "bin";
      const relative = `media/files/${id}.${extension}`;
      const target = resolveExportPath(root, relative);
      const entry: Record<string, unknown> = {
        id, filename: item.source_filename ?? item.filename, content_type: item.content_type, primitive: item.primitive, bytes: item.bytes, sha256: item.sha256,
        folder_id: item.folder_id ?? null, tags: item.tags ?? [], created_at: item.created_at, path: options.media ? relative : null,
      };
      if (options.media) {
        try {
          const state = await mediaFile(api, `/api/media/${id}/content`, target, Number(item.bytes), String(item.sha256));
          result.media[state] += 1;
          entry.status = "complete";
          written.add(relative);
          files += 1;
        } catch (error) {
          result.media.failed += 1;
          entry.status = "failed";
          entry.error = error instanceof CliError ? error.problem.detail : error instanceof Error ? error.message : String(error);
        }
        say(`media ${manifest.length + 1}/${items.length} ${id}`);
      }
      manifest.push(entry);
    }
    await json("media/media.json", items);
    await json("media/manifest.json", { format: EXPORT_FORMAT, files: manifest });
    if (result.media.failed > 0) throw new Error(`${result.media.failed} media file(s) did not download; run the export again to continue them.`);
    return files + 2;
  });

  for (const relative of [...written].sort()) {
    const { bytes, sha256 } = await sha256Of(path.join(root, relative));
    result.files.push({ path: relative, bytes, sha256 });
  }
  const project = asRecord(await readFile(path.join(root, "project.json"), "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined));
  await json("export.json", {
    format: EXPORT_FORMAT, generated_at: options.now.toISOString(), project_id: project.id ?? null, media_files: options.media, sections, files: result.files,
  });
  return result;
}

/**
 * One media file: kept when it is already complete (size and SHA-256 match the
 * record), else downloaded, continuing a partial `.part` file from the bytes it
 * holds. The finished file must match the record's SHA-256: one that does not is
 * discarded and fetched again once.
 */
async function mediaFile(api: ExportApi, pathName: string, target: string, bytes: number, sha256: string): Promise<"downloaded" | "kept"> {
  await mkdir(path.dirname(target), { recursive: true });
  const existing = await stat(target).catch(() => undefined);
  if (existing?.isFile() && existing.size === bytes && (await sha256Of(target)).sha256 === sha256) return "kept";
  const part = `${target}.part`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let have = (await stat(part).catch(() => undefined))?.size ?? 0;
    if (attempt > 0 || have > bytes) {
      await rm(part, { force: true });
      have = 0;
    }
    if (have < bytes || bytes === 0) await api.append(pathName, have, part);
    const done = await sha256Of(part).catch(() => undefined);
    if (done && done.bytes === bytes && done.sha256 === sha256) {
      await rename(part, target);
      return "downloaded";
    }
  }
  await rm(part, { force: true });
  throw new Error(`Media ${path.basename(target)} did not match its recorded SHA-256 after downloading it twice.`);
}

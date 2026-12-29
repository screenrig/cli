import { RESOURCE_ID_PATTERNS, isResourceID } from "./generated/resource-ids.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ApiClient } from "./client.js";
import { ExitCode } from "./exit-codes.js";
import { isValidIdempotencyKey } from "./ids.js";
import { mediaIdGroups, mediaReader } from "./media-id-groups.js";
import { rateLimitWindow, readWithRetryAfter, type ReadTiming } from "./rate-limits.js";
import { quotedRevision } from "./if-match.js";
import { acceptedFromOperation, checkpointMismatch } from "./media-upload-recovery.js";
import {
  mediaCommitRequested,
  mediaExtension,
  mediaUploadNames,
  performSignedMediaStreamPut,
  validateMediaUploadSession,
} from "./media-upload.js";
import { assertPlaylistValid } from "./playlist-validate.js";
import { stingerLogo, validatePlaylistWrite } from "./playlist-write-validation.js";
import { callPlaylist } from "./playlist-api.js";
import { isAdSlotPage } from "./playlist-authoring.js";
import { selectorHasScreenTokens } from "./selector-tokens.js";
import { CliError, makeProblem, timeoutError, usageError } from "./problems.js";
import { fetchSignedRawPut, type CliRuntime } from "./runtime.js";
import type { MediaUploadSession, Operation, ReviewSummary } from "./adapters/protocol.js";
import { pendingReviewOf, reviewNoteHeaders } from "./reviews.js";

export const PLAYLIST_BUNDLE_SCHEMA = "screenrig.playlist-bundle/v1";
export const PLAYLIST_BUNDLE_MANIFEST = "screenrig-bundle.json";
export const PLAYLIST_BUNDLE_PLAYLIST = "playlist.json";

const JSON_FILE_LIMIT = 8 * 1024 * 1024;
const MAX_MEDIA_BYTES = 1_073_741_824;
const FALLBACK_ADMISSIONS_PER_MINUTE = 20;
const MEDIA_UPLOAD_ADMISSION_WINDOW_MS = 60_000;
const MEDIA_UPLOAD_RATE_LIMIT_RETRIES = 1;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MEDIA_ID_PATTERN = RESOURCE_ID_PATTERNS.media;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F]/u;

interface JsonRecord {
  [key: string]: unknown;
}

export interface PlaylistBundleMedia {
  source_id: string;
  path: string;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
  tag?: string;
}

export interface PlaylistBundleManifest {
  schema: typeof PLAYLIST_BUNDLE_SCHEMA;
  selector_policy: "snapshot";
  comments_policy: "excluded";
  playlist: {
    source_id: string;
    source_revision: number;
    path: typeof PLAYLIST_BUNDLE_PLAYLIST;
  };
  media: PlaylistBundleMedia[];
}

interface RemoteMedia extends PlaylistBundleMedia {
  id: string;
  primitive?: string;
}

export interface PlaylistBundlePreflight {
  root: string;
  manifest: PlaylistBundleManifest;
  playlist: JsonRecord;
  files: Map<string, { path: string; handle: FileHandle }>;
  close(): Promise<void>;
}

export interface PlaylistBundleSkipSummary {
  /** Application primitive ids removed by --skip-applications. */
  primitives: string[];
  /** Page ids removed because every primitive on them was an application. */
  pages: string[];
}

export interface PlaylistBundleExportResult {
  schema: typeof PLAYLIST_BUNDLE_SCHEMA;
  directory: string;
  playlist_id: string;
  playlist_revision: number;
  media_count: number;
  media_bytes: number;
  skipped_applications: PlaylistBundleSkipSummary;
}

export interface PlaylistBundleImportResult {
  schema: typeof PLAYLIST_BUNDLE_SCHEMA;
  directory: string;
  source_playlist_id: string;
  playlist: unknown;
  mode: "create" | "update";
  media: {
    total: number;
    reused: number;
    uploaded: number;
  };
  /** Present when the playlist write became a review under Propose access. */
  status?: "pending_review";
  review?: ReviewSummary;
}

function record(value: unknown, name: string): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw usageError(`${name} must be a JSON object.`);
  }
  return value as JsonRecord;
}

function stringField(owner: JsonRecord, key: string, name: string): string {
  const value = owner[key];
  if (typeof value !== "string" || value.length === 0) {
    throw usageError(`${name}.${key} must be a non-empty string.`);
  }
  return value;
}

function integerField(owner: JsonRecord, key: string, name: string): number {
  const value = owner[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw usageError(`${name}.${key} must be a non-negative whole number.`);
  }
  return value as number;
}

/** An array of 1 to maxItems non-empty strings of at most maxLength characters; the server owns what each string means. */
function stringListField(owner: JsonRecord, key: string, name: string, maxItems: number, maxLength: number): string[] {
  const value = owner[key];
  if (
    !Array.isArray(value) || value.length < 1 || value.length > maxItems ||
    value.some((entry) => typeof entry !== "string" || entry.length < 1 || entry.length > maxLength)
  ) {
    throw usageError(`${name}.${key} must be 1 to ${maxItems} non-empty strings of at most ${maxLength} characters.`);
  }
  return [...(value as string[])];
}

function exactKeys(owner: JsonRecord, allowed: readonly string[], name: string): void {
  const extras = Object.keys(owner).filter((key) => !allowed.includes(key));
  if (extras.length > 0) throw usageError(`${name} contains unsupported fields: ${extras.join(", ")}.`);
}

function canonicalExtension(contentType: string): string {
  const extension = mediaExtension(contentType);
  if (!extension) throw usageError(`Unsupported bundle media content type: ${contentType}.`);
  return extension;
}

function safeRelativePath(value: string, name: string): string {
  if (
    !value ||
    CONTROL_PATTERN.test(value) ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    throw usageError(`${name} must be a safe relative POSIX path.`);
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw usageError(`${name} must not contain empty or traversal segments.`);
  }
  if (path.posix.normalize(value) !== value) throw usageError(`${name} is not normalized.`);
  return value;
}

function safeFilename(value: string): string {
  if (
    CONTROL_PATTERN.test(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    Buffer.byteLength(value, "utf8") > 255
  ) {
    throw usageError("Bundle media filename must be a 1 to 255 byte basename without control characters.");
  }
  return value;
}

function sparse(info: { size: number; blocks?: number }): boolean {
  return typeof info.blocks === "number" && info.blocks * 512 < info.size;
}

async function assertNoSymlinkAncestors(target: string, allowMissing = false): Promise<void> {
  const root = path.parse(target).root;
  let current = path.dirname(target);
  while (current !== root) {
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
        current = path.dirname(current);
        continue;
      }
      throw usageError(`Cannot inspect bundle ancestor ${current}: ${error instanceof Error ? error.message : "missing path"}`);
    }
    if (info.isSymbolicLink()) throw usageError(`Bundle path has a symlinked ancestor: ${current}.`);
    if (!info.isDirectory()) throw usageError(`Bundle ancestor is not a directory: ${current}.`);
    current = path.dirname(current);
  }
}

async function openBundleFile(root: string, relative: string, maxBytes: number) {
  safeRelativePath(relative, "Bundle file path");
  const absolute = path.resolve(root, relative);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!absolute.startsWith(prefix)) throw usageError("Bundle file escaped the bundle directory.");
  let canonicalRoot: string;
  let canonicalFile: string;
  try {
    [canonicalRoot, canonicalFile] = await Promise.all([realpath(root), realpath(absolute)]);
  } catch (error) {
    throw usageError(`Cannot resolve bundle file ${relative}: ${error instanceof Error ? error.message : "missing file"}`);
  }
  const canonicalPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  if (canonicalRoot !== root || canonicalFile !== absolute || !canonicalFile.startsWith(canonicalPrefix)) {
    throw usageError(`Bundle file must stay within the real, symlink-free bundle root: ${relative}.`);
  }

  let before;
  try {
    before = await lstat(absolute);
  } catch (error) {
    throw usageError(`Cannot inspect bundle file ${relative}: ${error instanceof Error ? error.message : "missing file"}`);
  }
  if (before.isSymbolicLink()) throw usageError(`Bundle file must not be a symlink: ${relative}.`);
  if (!before.isFile()) throw usageError(`Bundle path must be a regular file: ${relative}.`);
  if (before.nlink !== 1) throw usageError(`Bundle file must not be a hardlink: ${relative}.`);
  if (sparse(before)) throw usageError(`Bundle file must not be sparse: ${relative}.`);
  if (before.size > maxBytes) throw usageError(`Bundle file exceeds its size limit: ${relative}.`);

  let handle;
  try {
    handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    throw usageError(`Cannot open bundle file ${relative}: ${error instanceof Error ? error.message : "open failed"}`);
  }
  const after = await handle.stat();
  if (!after.isFile() || after.nlink !== 1 || sparse(after) || after.dev !== before.dev || after.ino !== before.ino) {
    await handle.close();
    throw usageError(`Bundle file changed or is unsafe: ${relative}.`);
  }
  return { absolute, handle, info: after };
}

async function readBundleJson(root: string, relative: string): Promise<unknown> {
  const opened = await openBundleFile(root, relative, JSON_FILE_LIMIT);
  try {
    const text = await opened.handle.readFile("utf8");
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw usageError(`Cannot parse ${relative}: ${error instanceof Error ? error.message : "invalid JSON"}`);
  } finally {
    await opened.handle.close();
  }
}

async function holdVerifiedBundleFile(
  root: string,
  relative: string,
  expectedBytes: number,
): Promise<{ path: string; handle: FileHandle; bytes: number; sha256: string }> {
  const opened = await openBundleFile(root, relative, MAX_MEDIA_BYTES);
  try {
    if (opened.info.size !== expectedBytes) {
      throw usageError(`Bundle media length mismatch for ${relative}: expected ${expectedBytes}, found ${opened.info.size}.`);
    }
    const hash = createHash("sha256");
    for await (const chunk of opened.handle.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk);
    return { path: opened.absolute, handle: opened.handle, bytes: opened.info.size, sha256: hash.digest("hex") };
  } catch (error) {
    await opened.handle.close();
    throw error;
  }
}

// Each upload starts at byte zero on the verified handle. Creating a stream per
// alias would leave a close listener on the handle until the entire import ends.
async function* bundleBytes(handle: FileHandle, length: number): AsyncIterable<Buffer> {
  let position = 0;
  while (position < length) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, length - position));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) throw usageError("Bundle media ended before its verified length.");
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

function parseManifest(input: unknown): PlaylistBundleManifest {
  const root = record(input, PLAYLIST_BUNDLE_MANIFEST);
  exactKeys(root, ["schema", "selector_policy", "comments_policy", "playlist", "media"], PLAYLIST_BUNDLE_MANIFEST);
  if (root.schema !== PLAYLIST_BUNDLE_SCHEMA) {
    throw usageError(`${PLAYLIST_BUNDLE_MANIFEST}.schema must be ${PLAYLIST_BUNDLE_SCHEMA}.`);
  }
  if (root.selector_policy !== "snapshot") {
    throw usageError(`${PLAYLIST_BUNDLE_MANIFEST}.selector_policy must be snapshot.`);
  }
  if (root.comments_policy !== "excluded") {
    throw usageError(`${PLAYLIST_BUNDLE_MANIFEST}.comments_policy must be excluded.`);
  }
  const playlist = record(root.playlist, `${PLAYLIST_BUNDLE_MANIFEST}.playlist`);
  exactKeys(playlist, ["source_id", "source_revision", "path"], `${PLAYLIST_BUNDLE_MANIFEST}.playlist`);
  const sourceId = stringField(playlist, "source_id", `${PLAYLIST_BUNDLE_MANIFEST}.playlist`);
  if (!isResourceID(sourceId, "playlist")) throw usageError("Bundle source playlist id must be a playlist identifier.");
  const sourceRevision = integerField(playlist, "source_revision", `${PLAYLIST_BUNDLE_MANIFEST}.playlist`);
  if (sourceRevision < 1) throw usageError("Bundle source playlist revision must be positive.");
  if (playlist.path !== PLAYLIST_BUNDLE_PLAYLIST) {
    throw usageError(`Bundle playlist path must be ${PLAYLIST_BUNDLE_PLAYLIST}.`);
  }
  if (!Array.isArray(root.media)) throw usageError(`${PLAYLIST_BUNDLE_MANIFEST}.media must be an array.`);

  const seenIds = new Set<string>();
  const media = root.media.map((value, index): PlaylistBundleMedia => {
    const itemName = `${PLAYLIST_BUNDLE_MANIFEST}.media[${index}]`;
    const item = record(value, itemName);
    exactKeys(item, ["source_id", "path", "filename", "content_type", "bytes", "sha256", "tag"], itemName);
    const id = stringField(item, "source_id", itemName);
    if (!MEDIA_ID_PATTERN.test(id)) throw usageError(`${itemName}.source_id is not a media id.`);
    if (seenIds.has(id)) throw usageError(`Bundle media source id is duplicated: ${id}.`);
    seenIds.add(id);
    const sha256 = stringField(item, "sha256", itemName);
    if (!SHA256_PATTERN.test(sha256)) throw usageError(`${itemName}.sha256 must be lowercase SHA-256 hex.`);
    const contentType = stringField(item, "content_type", itemName);
    const expectedPath = `media/${sha256}${canonicalExtension(contentType)}`;
    const mediaPath = safeRelativePath(stringField(item, "path", itemName), `${itemName}.path`);
    if (mediaPath !== expectedPath) throw usageError(`${itemName}.path must be ${expectedPath}.`);
    const filename = safeFilename(stringField(item, "filename", itemName));
    const bytes = integerField(item, "bytes", itemName);
    if (bytes < 1 || bytes > MAX_MEDIA_BYTES) throw usageError(`${itemName}.bytes is outside the media upload bounds.`);
    const tag = item.tag;
    if (tag !== undefined && (typeof tag !== "string" || !/^[A-Za-z0-9]{1,32}$/.test(tag))) {
      throw usageError(`${itemName}.tag must be 1 to 32 letters or digits.`);
    }
    return {
      source_id: id,
      path: mediaPath,
      filename,
      content_type: contentType,
      bytes,
      sha256,
      ...(typeof tag === "string" ? { tag } : {}),
    };
  });
  return {
    schema: PLAYLIST_BUNDLE_SCHEMA,
    selector_policy: "snapshot",
    comments_policy: "excluded",
    playlist: { source_id: sourceId, source_revision: sourceRevision, path: PLAYLIST_BUNDLE_PLAYLIST },
    media,
  };
}

function validateBundlePlaylist(playlist: JsonRecord, media: PlaylistBundleMedia[]): void {
  // The canonical validator checks the wall geometry, display rectangles and strip constraints.
  if (playlist.format !== undefined) assertPlaylistValid(playlist);
  const mediaPrimitives = new Map(media.map((item) => [
    item.source_id,
    item.content_type.startsWith("image/") ? "image" as const : item.content_type.startsWith("audio/") ? "audio" as const : "video" as const,
  ]));
  const referenced = validatePlaylistWrite(playlist, mediaPrimitives);
  const unused = [...mediaPrimitives.keys()].filter((id) => !referenced.has(id));
  if (unused.length > 0) throw usageError(`Bundle manifest lists unreferenced media: ${unused.join(", ")}.`);
}

export async function preflightPlaylistBundle(directory: string): Promise<PlaylistBundlePreflight> {
  const root = path.resolve(directory);
  await assertNoSymlinkAncestors(root);
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    throw usageError(`Cannot inspect playlist bundle directory: ${error instanceof Error ? error.message : "missing directory"}`);
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw usageError("Playlist bundle source must be a real directory, not a symlink.");
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch (error) {
    throw usageError(`Cannot resolve playlist bundle directory: ${error instanceof Error ? error.message : "missing directory"}`);
  }
  if (canonicalRoot !== root) throw usageError("Playlist bundle source must have no symlinked path components.");
  const manifest = parseManifest(await readBundleJson(root, PLAYLIST_BUNDLE_MANIFEST));
  const playlist = record(await readBundleJson(root, PLAYLIST_BUNDLE_PLAYLIST), PLAYLIST_BUNDLE_PLAYLIST);
  validateBundlePlaylist(playlist, manifest.media);

  const files = new Map<string, { path: string; handle: FileHandle }>();
  const byPath = new Map<string, Awaited<ReturnType<typeof holdVerifiedBundleFile>>>();
  const close = async () => {
    const held = [...byPath.values()];
    byPath.clear();
    files.clear();
    await Promise.allSettled(held.map((file) => file.handle.close()));
  };
  try {
    for (const item of manifest.media) {
      let verified = byPath.get(item.path);
      if (!verified) {
        verified = await holdVerifiedBundleFile(root, item.path, item.bytes);
        byPath.set(item.path, verified);
      } else if (verified.bytes !== item.bytes) {
        throw usageError(`Bundle media length mismatch for ${item.path}: expected ${item.bytes}, found ${verified.bytes}.`);
      }
      if (verified.sha256 !== item.sha256) throw usageError(`Bundle media SHA-256 mismatch for ${item.path}.`);
      files.set(item.source_id, { path: verified.path, handle: verified.handle });
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { root, manifest, playlist, files, close };
}

function normalizedMediaSelector(input: unknown): JsonRecord {
  const selector = record(input, "Playlist media selector");
  let ids: string[];
  if (selector.by === "id") {
    ids = [stringField(selector, "media_id", "Playlist media selector")];
  } else if (selector.by === "ids" && Array.isArray(selector.media_ids)) {
    ids = selector.media_ids.map((id) => {
      if (typeof id !== "string") throw usageError("Playlist contains an invalid snapshotted media id.");
      return id;
    });
  } else {
    throw usageError("Playlist export requires selectors snapshotted to by:id or by:ids.");
  }
  if (ids.length < 1 || ids.length > 1024 || ids.some((id) => !MEDIA_ID_PATTERN.test(id))) {
    throw usageError("Playlist export requires 1 to 1024 valid snapshotted media ids per primitive.");
  }
  if (new Set(ids).size !== ids.length) throw usageError("Playlist contains duplicate resolved media ids in one selector.");
  const oneAtATime = selector.one_at_a_time === true;
  if (ids.length === 1 && !oneAtATime) return { by: "id", media_id: ids[0] };
  return { by: "ids", media_ids: ids, one_at_a_time: oneAtATime, ...(selector.renditions === true ? { renditions: true } : {}) };
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

export function normalizePlaylistForBundle(
  input: unknown,
  options: { skipApplications?: boolean } = {},
): { id: string; revision: number; playlist: JsonRecord; mediaIds: string[]; skipped: PlaylistBundleSkipSummary } {
  const source = record(input, "Playlist");
  const id = stringField(source, "id", "Playlist");
  const revision = integerField(source, "revision", "Playlist");
  const name = stringField(source, "name", "Playlist");
  const editableNext = {
    command: `screenrig playlist show ${id} --output playlist.json`,
    reason: "Write an editable document with the existing card and application references in this project.",
  };
  if (!Array.isArray(source.pages)) throw usageError("Playlist.pages must be an array.");
  const mediaIds = new Set<string>();
  const skipped: PlaylistBundleSkipSummary = { primitives: [], pages: [] };
  const pages: JsonRecord[] = [];
  source.pages.forEach((pageValue, pageIndex) => {
    if (isAdSlotPage(pageValue)) {
      throw usageError(`Playlist.pages[${pageIndex}] is an adslot page. A bundle carries fixed media only, and an adslot page selects its fill at runtime; export stopped before media download.`);
    }
    const page = record(pageValue, `Playlist.pages[${pageIndex}]`);
    if (!Array.isArray(page.primitives)) throw usageError(`Playlist.pages[${pageIndex}].primitives must be an array.`);
    const primitives: JsonRecord[] = [];
    const pageMediaIds: string[] = [];
    let skippedApplications = false;
    page.primitives.forEach((primitiveValue, primitiveIndex) => {
      const primitive = record(primitiveValue, `Playlist.pages[${pageIndex}].primitives[${primitiveIndex}]`);
      const category = primitive.primitive;
      if (category === "card" || category === "container") {
        throw usageError("Playlist bundles do not carry cards, containers, card instances or their data. Use playlist show --output for an editable document in the same project. Export stopped before media download.", editableNext);
      }
      if (category === "application") {
        if (!options.skipApplications) {
          throw usageError("Playlist export does not support application primitives; add --skip-applications to export the remaining supported content, or use playlist show --output for an editable document in the same project. Export stopped before media download.", editableNext);
        }
        skipped.primitives.push(stringField(primitive, "id", "Playlist primitive"));
        skippedApplications = true;
        return;
      }
      let normalized: JsonRecord;
      if (category === "iframe") {
        normalized = {
          primitive: "iframe",
          src: stringField(primitive, "src", "Iframe primitive"),
          title: stringField(primitive, "title", "Iframe primitive"),
          // The server stores reload_s only above 0, and fallback_src and navigation_allowlist only when set.
          ...(primitive.reload_s !== undefined ? { reload_s: integerField(primitive, "reload_s", "Iframe primitive") } : {}),
          ...(primitive.fallback_src !== undefined ? { fallback_src: stringField(primitive, "fallback_src", "Iframe primitive") } : {}),
          ...(primitive.navigation_allowlist !== undefined ? { navigation_allowlist: stringListField(primitive, "navigation_allowlist", "Iframe primitive", 64, 2048) } : {}),
        };
      } else if (category === "image" || category === "video") {
        const selector = normalizedMediaSelector(primitive.selector);
        const ids = selector.by === "id" ? [selector.media_id] : selector.media_ids;
        pageMediaIds.push(...(ids as string[]));
        normalized = {
          primitive: category,
          selector,
          ...(category === "image" && typeof primitive.alt === "string" ? { alt: primitive.alt } : {}),
          ...(category === "video" ? { muted: primitive.muted !== false, loop: primitive.loop === true } : {}),
        };
      } else {
        throw usageError("Playlist export encountered an unsupported primitive.");
      }
      primitives.push({
        id: stringField(primitive, "id", "Playlist primitive"),
        ...normalized,
        ...(primitive.rect !== undefined ? { rect: cloneJson(primitive.rect) } : {}),
        ...(primitive.displays !== undefined ? { displays: cloneJson(primitive.displays) } : {}),
        layer: primitive.layer,
        content_fit: primitive.content_fit,
        ...(primitive.enter !== undefined ? { enter: cloneJson(primitive.enter) } : {}),
        ...(primitive.motion !== undefined ? { motion: cloneJson(primitive.motion) } : {}),
      });
    });
    const pageID = stringField(page, "id", "Playlist page");
    // A page with no primitive left, or one the removed application controlled
    // (`advance.mode: "application"`), cannot stand on its own.
    const advanceMode = page.advance !== null && typeof page.advance === "object" ? (page.advance as JsonRecord).mode : undefined;
    if (skippedApplications && (primitives.length === 0 || advanceMode === "application")) {
      skipped.pages.push(pageID);
      return;
    }
    for (const mediaId of pageMediaIds) mediaIds.add(mediaId);
    const logo = stingerLogo(page.transition);
    if (logo !== undefined) mediaIds.add(logo);
    pages.push({
      id: pageID,
      canvas: cloneJson(page.canvas),
      transition: cloneJson(page.transition),
      advance: cloneJson(page.advance),
      ...(page.visibility !== undefined ? { visibility: cloneJson(page.visibility) } : {}),
      ...(page.audio_cue !== undefined ? { audio_cue: normalizedAudioCue(page.audio_cue) } : {}),
      primitives,
    });
  });
  if (pages.length === 0 && skipped.pages.length > 0) {
    throw usageError("Playlist export would produce no pages after --skip-applications. Use playlist show --output for an editable document in the same project.", editableNext);
  }
  const audio = source.audio === undefined || source.audio === null ? undefined : normalizedAudio(source.audio);
  for (const track of (audio?.tracks as JsonRecord[] | undefined) ?? []) mediaIds.add(track.media_id as string);
  const playlist = { name, ...(source.format != null ? { format: cloneJson(source.format) } : {}), ...(audio ? { audio } : {}), pages };
  return { id, revision, playlist, mediaIds: [...mediaIds].sort(), skipped };
}

function normalizedAudio(input: unknown): JsonRecord {
  const audio = record(input, "Playlist.audio");
  if (!Array.isArray(audio.tracks)) throw usageError("Playlist.audio.tracks must be an array.");
  const tracks = audio.tracks.map((value, index) => {
    const track = record(value, `Playlist.audio.tracks[${index}]`);
    const mediaId = stringField(track, "media_id", `Playlist.audio.tracks[${index}]`);
    if (!MEDIA_ID_PATTERN.test(mediaId)) throw usageError(`Playlist.audio.tracks[${index}].media_id is not a media id.`);
    return { id: stringField(track, "id", `Playlist.audio.tracks[${index}]`), media_id: mediaId };
  });
  return {
    tracks,
    ...(typeof audio.loop === "boolean" ? { loop: audio.loop } : {}),
    ...(typeof audio.volume === "number" ? { volume: audio.volume } : {}),
    // The server stores and echoes `cued` only when true.
    ...(audio.cued === true ? { cued: true } : {}),
  };
}

function normalizedAudioCue(input: unknown): JsonRecord {
  const cue = record(input, "Playlist page audio_cue");
  return {
    track: stringField(cue, "track", "Playlist page audio_cue"),
    ...(typeof cue.restart === "boolean" ? { restart: cue.restart } : {}),
  };
}

function parseRemoteMedia(input: unknown, expectedId: string): RemoteMedia {
  const media = record(input, `Media ${expectedId}`);
  const id = stringField(media, "id", `Media ${expectedId}`);
  if (id !== expectedId) throw usageError(`Media response id mismatch for ${expectedId}.`);
  const sha256 = stringField(media, "sha256", `Media ${expectedId}`);
  if (!SHA256_PATTERN.test(sha256)) throw usageError(`Media ${expectedId} has an invalid SHA-256.`);
  const contentType = stringField(media, "content_type", `Media ${expectedId}`);
  const bytes = integerField(media, "bytes", `Media ${expectedId}`);
  if (bytes < 1 || bytes > MAX_MEDIA_BYTES) throw usageError(`Media ${expectedId} is outside the export size bounds.`);
  const tag = media.tag;
  if (tag !== undefined && typeof tag !== "string") throw usageError(`Media ${expectedId} has an invalid tag.`);
  return {
    id,
    source_id: id,
    path: `media/${sha256}${canonicalExtension(contentType)}`,
    filename: safeFilename(stringField(media, "filename", `Media ${expectedId}`)),
    content_type: contentType,
    bytes,
    sha256,
    ...(typeof tag === "string" ? { tag } : {}),
  };
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower) return value;
  return undefined;
}

function validateMediaHeaders(headers: Record<string, string>, media: RemoteMedia): void {
  const length = header(headers, "content-length");
  const contentType = header(headers, "content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const etag = header(headers, "etag");
  if (contentType !== media.content_type) throw usageError(`Media ${media.id} export Content-Type did not match metadata.`);
  if (length !== String(media.bytes)) throw usageError(`Media ${media.id} export Content-Length did not match metadata.`);
  if (etag !== `"${media.sha256}"`) throw usageError(`Media ${media.id} export ETag did not match metadata SHA-256.`);
}

async function writePrivateJson(filename: string, value: unknown): Promise<void> {
  const handle = await open(filename, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(filename, 0o600);
}

async function streamMediaToFile(client: ApiClient, media: RemoteMedia, filename: string, timing: ReadTiming): Promise<void> {
  // Validate the response we will actually save. A separate HEAD would
  // spend a second request for the same object.
  const response = await readWithRetryAfter(timing, () => client.download({ method: "GET", path: `/api/media/${media.id}/content` }));
  try {
    validateMediaHeaders(response.headers, media);
    if (!response.body) throw usageError(`Media ${media.id} export returned no body.`);

    const handle = await open(filename, "wx", 0o600);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of response.body) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = await handle.write(chunk, offset, chunk.byteLength - offset);
          offset += written.bytesWritten;
        }
        hash.update(chunk);
        bytes += chunk.byteLength;
        if (bytes > media.bytes) throw usageError(`Media ${media.id} export exceeded the declared length.`);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (bytes !== media.bytes) throw usageError(`Media ${media.id} export ended before the declared length.`);
    if (hash.digest("hex") !== media.sha256) throw usageError(`Media ${media.id} export SHA-256 did not match metadata.`);
    await chmod(filename, 0o600);
  } finally {
    await response.body?.cancel?.();
  }
}

async function destinationAbsent(destination: string): Promise<void> {
  try {
    await lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw usageError(`Playlist export destination already exists: ${destination}.`);
}

/** Bundles pin a catalog snapshot; playback keeps the authored selector dynamic. */
export async function snapshotBundleSelectors(client: ApiClient, input: unknown): Promise<unknown> {
  const source = cloneJson(record(input, "Playlist"));
  if (!Array.isArray(source.pages)) return source;
  const catalogs = new Map<string, string[]>();
  const pages: unknown[] = [];
  for (const rawPage of source.pages) {
    const page = record(rawPage, "Playlist page");
    if (!Array.isArray(page.primitives)) { pages.push(page); continue; }
    const primitives: unknown[] = [];
    for (const raw of page.primitives) {
      const primitive = record(raw, "Playlist primitive");
      const selector = primitive.selector as JsonRecord | undefined;
      if (!selector || !["all", "tag", "folder"].includes(String(selector.by))) { primitives.push(primitive); continue; }
      const category = stringField(primitive, "primitive", "Playlist primitive");
      if (selectorHasScreenTokens(selector)) {
        const where = [typeof page.id === "string" ? `page ${page.id}` : "a page", typeof primitive.id === "string" ? `${category} primitive ${primitive.id}` : `a ${category} primitive`].join(", ");
        throw usageError(`Cannot export ${where}: its tag selector names a screen token ({screen.id}, {screen.field.NAME} or {screen.tags}), which is filled per screen and cannot be frozen into a bundle. Replace the token with a concrete tag and export again.`);
      }
      if (selector.batch_size !== undefined && selector.one_at_a_time !== true) throw usageError("Static bundle export cannot retain a runtime batch cursor; remove batch_size or use explicit ids.");
      // A bundle pins the files that fit now; it keeps neither weights nor fit.
      const rect = selector.fit === "aspect" ? record(primitive.rect, "Playlist primitive rect") : undefined;
      const key = JSON.stringify([category, selector, rect?.width, rect?.height]);
      let ids = catalogs.get(key);
      if (!ids) {
        const response = await client.call({ method: "POST", path: "/api/selectors/preview", body: { primitive: category, selector, ...(rect ? { rect: { width: rect.width, height: rect.height } } : {}) } });
        const preview = record(response.body, "Selector preview");
        if (!Array.isArray(preview.candidates) || preview.candidates.length > 1024) throw usageError("Selector preview must contain at most 1024 candidates.");
        ids = preview.candidates.map(item => stringField(record(item, "Selector candidate"), "media_id", "Selector candidate"));
        catalogs.set(key, ids);
      }
      if (ids.length === 0) continue;
      const ordered = [...ids];
      if (selector.order === "random") for (let i = ordered.length - 1; i > 0; --i) {
        const j = Math.floor(Math.random() * (i + 1));
        [ordered[i], ordered[j]] = [ordered[j]!, ordered[i]!];
      }
      primitive.selector = { by: "ids", media_ids: ordered, one_at_a_time: selector.one_at_a_time === true };
      primitives.push(primitive);
    }
    if (primitives.length > 0 || page.primitives.length === 0) pages.push({ ...page, primitives });
  }
  return { ...source, pages };
}

export async function exportPlaylistBundle(options: ReadTiming & {
  playlistId: string;
  outputDirectory: string;
  client: ApiClient;
  /** Drop application pages and primitives instead of refusing the export. */
  skipApplications?: boolean;
}): Promise<PlaylistBundleExportResult> {
  if (!isResourceID(options.playlistId, "playlist")) throw usageError("playlist export requires a playlist identifier.");
  const destination = path.resolve(options.outputDirectory);
  await destinationAbsent(destination);
  const playlistResponse = await readWithRetryAfter(options, () => callPlaylist(options.client, { method: "GET", id: options.playlistId }));
  const snapshot = await snapshotBundleSelectors(options.client, playlistResponse.body);
  const normalized = normalizePlaylistForBundle(snapshot, { skipApplications: options.skipApplications === true });
  if (normalized.id !== options.playlistId) throw usageError("Playlist export response id did not match the requested playlist.");

  // Resolve and validate every metadata row before creating local output or downloading bytes.
  const media: RemoteMedia[] = [];
  const readMedia = mediaReader(options.client, normalized.mediaIds, options);
  for (const mediaId of normalized.mediaIds) media.push(parseRemoteMedia(await readMedia(mediaId), mediaId));

  validateBundlePlaylist(normalized.playlist, media);

  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(path.join(parent, `.${path.basename(destination)}.tmp-`));
  await chmod(temporary, 0o700);
  try {
    const mediaDirectory = path.join(temporary, "media");
    await mkdir(mediaDirectory, { mode: 0o700 });
    await chmod(mediaDirectory, 0o700);
    await writePrivateJson(path.join(temporary, PLAYLIST_BUNDLE_PLAYLIST), normalized.playlist);
    const writtenPaths = new Set<string>();
    for (const item of media) {
      if (writtenPaths.has(item.path)) continue;
      await streamMediaToFile(options.client, item, path.join(temporary, item.path), options);
      writtenPaths.add(item.path);
    }
    const manifest: PlaylistBundleManifest = {
      schema: PLAYLIST_BUNDLE_SCHEMA,
      selector_policy: "snapshot",
      comments_policy: "excluded",
      playlist: {
        source_id: normalized.id,
        source_revision: normalized.revision,
        path: PLAYLIST_BUNDLE_PLAYLIST,
      },
      media: media.map(({ id: _id, primitive: _primitive, ...item }) => item),
    };
    await writePrivateJson(path.join(temporary, PLAYLIST_BUNDLE_MANIFEST), manifest);
    await destinationAbsent(destination);
    await rename(temporary, destination);
    return {
      schema: PLAYLIST_BUNDLE_SCHEMA,
      directory: destination,
      playlist_id: normalized.id,
      playlist_revision: normalized.revision,
      media_count: media.length,
      media_bytes: media.reduce((sum, item) => sum + item.bytes, 0),
      skipped_applications: normalized.skipped,
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function deriveBundleIdempotencyKey(base: string, phase: string, identity: string): string {
  if (!isValidIdempotencyKey(base)) throw usageError("Invalid base idempotency key for playlist import.");
  const key = createHash("sha256")
    .update("screenrig.playlist-bundle\0")
    .update(phase)
    .update("\0")
    .update(identity)
    .update("\0")
    .update(base)
    .digest("base64url");
  if (!isValidIdempotencyKey(key) || key === base) throw usageError("Could not derive playlist import idempotency key.");
  return key;
}

function existingMediaList(input: unknown): RemoteMedia[] {
  const root = record(input, "Media list");
  if (!Array.isArray(root.items)) throw usageError("Media list response must contain items.");
  return root.items.map((item, index) => {
    const value = record(item, `Media list item ${index}`);
    const id = stringField(value, "id", `Media list item ${index}`);
    if (!MEDIA_ID_PATTERN.test(id)) throw usageError(`Media list item ${index} has an invalid id.`);
    const sha256 = stringField(value, "sha256", `Media list item ${index}`);
    if (!SHA256_PATTERN.test(sha256)) throw usageError(`Media list item ${index} has an invalid SHA-256.`);
    const contentType = stringField(value, "content_type", `Media list item ${index}`);
    canonicalExtension(contentType);
    return {
      id,
      source_id: id,
      path: "",
      filename: stringField(value, "filename", `Media list item ${index}`),
      content_type: contentType,
      bytes: integerField(value, "bytes", `Media list item ${index}`),
      sha256,
      ...(typeof value.tag === "string" ? { tag: value.tag } : {}),
    };
  });
}

function mediaMatchKey(item: PlaylistBundleMedia, filename = item.filename): string {
  return JSON.stringify([filename, item.content_type, item.bytes, item.sha256, item.tag]);
}

/** Keep the one-read path for small and empty destinations. In a large project,
 * only a complete set of exact original IDs can beat every later candidate. */
async function importMediaList(
  client: ApiClient, expected: Map<string, string>, limiter: ReturnType<typeof mediaUploadAdmissionLimiter>, timing: ReadTiming,
): Promise<RemoteMedia[]> {
  if (!expected.size) return [];
  const firstPage = await readWithRetryAfter(timing, () => client.call({ method: "GET", path: "/api/media" }));
  limiter.observe(firstPage.headers);
  const rows = existingMediaList(firstPage.body);
  const { total, next_cursor } = firstPage.body as { total?: number; next_cursor?: string };
  if (!next_cursor) return rows;

  const fullList = async () => {
    const all = await client.listAll("/api/media", undefined, { firstPage, readTiming: timing });
    limiter.observe(all.headers);
    return existingMediaList(all.body);
  };
  const missing = new Set(expected.keys());
  for (const row of rows) {
    if (!missing.delete(row.id)) continue;
    if (expected.get(row.id) !== mediaMatchKey(row)) return fullList();
  }
  const groups = mediaIdGroups(missing);
  if (!groups.length) return rows;
  if (!rows.length || !total || !Number.isSafeInteger(total) || total <= rows.length * (1 + groups.length)) return fullList();
  for (const group of groups) {
    const ids = group.join(",");
    if (ids.length > 4096) return fullList();
    const page = await client.listAll("/api/media", { ids }, { readTiming: timing });
    limiter.observe(page.headers);
    const requested = new Set(group);
    for (const row of existingMediaList(page.body)) {
      if (!requested.delete(row.id) || expected.get(row.id) !== mediaMatchKey(row)) return fullList();
      rows.push(row);
    }
    if (requested.size) return fullList();
  }
  return rows;
}

function rewritePlaylistIds(playlist: JsonRecord, mapping: Map<string, string>): JsonRecord {
  const destination = (source: string): string => {
    const id = mapping.get(source);
    if (!id) throw usageError(`No imported media mapping exists for ${source}.`);
    return id;
  };
  const output = cloneJson(playlist);
  const audio = output.audio as JsonRecord | undefined;
  for (const track of (audio?.tracks as JsonRecord[] | undefined) ?? []) {
    track.media_id = destination(track.media_id as string);
  }
  for (const page of output.pages as JsonRecord[]) {
    const logo = stingerLogo(page.transition);
    if (logo !== undefined) {
      const transition = page.transition as { stinger: { logo: string } };
      transition.stinger.logo = `media:${destination(logo)}`;
    }
    for (const primitive of page.primitives as JsonRecord[]) {
      if (primitive.primitive !== "image" && primitive.primitive !== "video") continue;
      const selector = primitive.selector as JsonRecord;
      if (selector.by === "id") selector.media_id = destination(selector.media_id as string);
      else selector.media_ids = (selector.media_ids as string[]).map(destination);
    }
  }
  return output;
}

function checkUploadOwner(owner: Operation, operation: Operation): void {
  if (operation?.id !== owner.id || operation.kind !== "media.upload" ||
      (owner.project_id !== undefined && operation.project_id !== undefined && operation.project_id !== owner.project_id)) {
    throw checkpointMismatch();
  }
}

function writeImportProgress(runtime: CliRuntime, message: string): void {
  runtime.stderr.write(`${message}\n`);
}

/** A declaration spends an upload slot and an organization request. The
 * commit and final playlist write each need another organization request. */
function mediaUploadAdmissionLimiter(runtime: CliRuntime, timeoutMs?: number) {
  const admission = "media-upload-admission";
  const scopes = [admission, "api-request-org-minute", "api-request-org"];
  const budgets = new Map<string, { remaining: number; until: number }>();
  const admissions: number[] = [];
  let disclosed = false;
  return {
    observe(headers: Record<string, string>, declared = false): void {
      const now = runtime.now().getTime();
      const windows = header(headers, "ratelimit")?.split(",").map(rateLimitWindow) ?? [];
      let complete = true;
      for (const scope of scopes) {
        if (scope === admission && !declared) continue;
        const matches = windows.filter(window => window?.scope === scope);
        const window = matches.length === 1 ? matches[0] : undefined;
        if (window && window.seconds <= (scope === "api-request-org" ? 3600 : 60)) {
          budgets.set(scope, { remaining: window.remaining, until: now + 1000 * window.seconds });
        } else {
          // A missing counter cannot replenish a previously disclosed window.
          complete = false;
          const previous = budgets.get(scope);
          if (previous) previous.remaining = Math.max(0, previous.remaining - 1);
        }
      }
      if (declared) {
        disclosed = complete;
        admissions.push(now);
        if (admissions.length > FALLBACK_ADMISSIONS_PER_MINUTE) admissions.shift();
      }
    },
    async waitForSlot(phase: "admission" | "commit" | "playlist"): Promise<void> {
      const now = runtime.now().getTime();
      let until = now;
      for (const [scope, budget] of budgets) {
        if (scope === admission && phase !== "admission") continue;
        const needed = phase === "admission" && scope !== admission ? 3 : 1;
        if (budget.remaining < needed) until = Math.max(until, budget.until);
      }
      if (phase === "admission" && !disclosed && admissions.length === FALLBACK_ADMISSIONS_PER_MINUTE) {
        until = Math.max(until, admissions[0]! + MEDIA_UPLOAD_ADMISSION_WINDOW_MS);
      }
      if (until <= now) return;
      const waitMs = until - now;
      const seconds = Math.ceil(waitMs / 1000);
      const action = phase === "admission" ? "media upload admission" : phase === "commit" ? "media upload commit" : "the playlist write";
      if (timeoutMs && waitMs >= timeoutMs) throw timeoutError(`Waiting ${seconds} seconds for ${action} would exceed --timeout.`);
      writeImportProgress(runtime, `Playlist import is waiting ${seconds} seconds for ${action}.`);
      await runtime.sleep(waitMs);
    },
  };
}

async function declareBundleMediaUpload(options: {
  client: ApiClient;
  runtime: CliRuntime;
  limiter: ReturnType<typeof mediaUploadAdmissionLimiter>;
  timeoutMs?: number;
  idempotencyKey: string;
  body: JsonRecord;
}): Promise<Awaited<ReturnType<ApiClient["call"]>>> {
  let rateLimitRetries = 0;
  while (true) {
    await options.limiter.waitForSlot("admission");
    try {
      const response = await options.client.call({
        method: "POST",
        path: "/api/media/uploads",
        idempotent: true,
        idempotencyKey: options.idempotencyKey,
        body: options.body,
      });
      options.limiter.observe(response.headers, true);
      return response;
    } catch (error) {
      const retryAfterSeconds = error instanceof CliError && error.problem.status === 429
        ? error.problem.retry_after_seconds
        : undefined;
      if (retryAfterSeconds === undefined || !Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds < 0 || retryAfterSeconds > 3600
        || (options.timeoutMs && retryAfterSeconds * 1000 >= options.timeoutMs) || rateLimitRetries >= MEDIA_UPLOAD_RATE_LIMIT_RETRIES) throw error;
      rateLimitRetries += 1;
      writeImportProgress(
        options.runtime,
        `Playlist import is rate limited; waiting ${retryAfterSeconds} seconds before retrying the same media declaration.`,
      );
      await options.runtime.sleep(retryAfterSeconds * 1000);
      // Only the replay-safe declaration is retried, with its exact key and body.
      // Signed uploads, commits, and playlist writes are never retried here.
    }
  }
}

function rethrowRateLimitedImport(error: unknown, state: {
  uploaded: string[];
  mutationStarted: boolean;
  playlistWriteStarted: boolean;
}): void {
  if (!(error instanceof CliError) || error.problem.status !== 429) return;
  const count = state.uploaded.length;
  const confirmed = count > 0
    ? ` The import is partially complete: ${count} new media object${count === 1 ? " is" : "s are"} confirmed ready.`
    : "";
  let phase: string;
  let next = error.problem.next;
  if (state.playlistWriteStarted) {
    phase = " The playlist write request was sent and its outcome may be unknown. No cleanup was attempted, and no media was deleted.";
    next = {
      command: error.problem.next?.command ?? "retry the same playlist import command",
      reason: `${error.problem.next?.reason ? `${error.problem.next.reason} ` : ""}Read back the destination project when practical, then retry the exact import with the same idempotency key; an exact playlist-write replay returns the original outcome.`,
    };
  } else if (count > 0) {
    phase = " No playlist write was started, no cleanup was attempted, and no media was deleted.";
  } else if (state.mutationStarted) {
    phase = " Media upload work was admitted, but no new media object is confirmed ready. No playlist write was started, no cleanup was attempted, and no media was deleted.";
  } else {
    phase = " No media upload or playlist write was admitted; the import made no remote mutation.";
  }
  throw new CliError(
    {
      ...error.problem,
      detail: `${error.problem.detail}${confirmed}${phase}`,
      errors: [
        ...error.problem.errors,
        ...state.uploaded.map((media_id) => ({ code: "confirmed_media_ready", media_id })),
      ],
      next,
    },
    error.exitCode,
    error.warnings,
  );
}

function partialImportError(
  error: unknown,
  uploaded: string[],
  mutationStarted: boolean,
  playlistWriteStarted: boolean,
): never {
  if (!mutationStarted) throw error;
  const cause = error instanceof CliError ? error.problem.code : "import_failed";
  const playlistState = playlistWriteStarted
    ? "The playlist write outcome may be unknown"
    : "No playlist write was started";
  throw new CliError(
    makeProblem(
      "bundle_import_partial",
      "Playlist bundle import stopped after remote mutation",
      409,
      `The import stopped after starting media upload work (${cause}). ${uploaded.length} new media object${uploaded.length === 1 ? " is" : "s are"} ready. ${playlistState}, and no media was deleted. Retry the same bundle to reuse exact media.`,
      {
        errors: uploaded.map((media_id) => ({ code: "confirmed_media_ready", media_id })),
        next: {
          command: "retry the same playlist import command with the same --idempotency-key when supplied",
          reason: "The importer lists and reuses exact ready media before uploading missing objects.",
        },
      },
    ),
    ExitCode.Conflict,
  );
}

export async function importPlaylistBundle(options: {
  directory: string;
  client: ApiClient;
  runtime: CliRuntime;
  updateId?: string;
  ifMatch?: string;
  /** Replaces the bundle's display name on the written playlist. */
  name?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** The proposer's note when the playlist write becomes a review. */
  note?: string;
}): Promise<PlaylistBundleImportResult> {
  if (options.name !== undefined) {
    const trimmed = options.name.trim();
    if (trimmed.length === 0 || trimmed.length > 120) throw usageError("playlist import --name must be 1 to 120 characters.");
  }
  if (!options.updateId && options.ifMatch) throw usageError("playlist import --expect-rev requires --update PLAYLIST_ID.");
  if (options.updateId && !isResourceID(options.updateId, "playlist")) throw usageError("playlist import --update requires a playlist identifier.");
  const ifMatch = options.ifMatch ? quotedRevision(options.ifMatch) : undefined;

  // This completes every local structure, path, type, size, and digest check before a network mutation.
  const bundle = await preflightPlaylistBundle(options.directory);
  const usedDestinationIds = new Set<string>();
  const mapping = new Map<string, string>();
  let reused = 0;
  let mutationStarted = false;
  let playlistWriteStarted = false;
  const uploaded: string[] = [];
  const admissionLimiter = mediaUploadAdmissionLimiter(options.runtime, options.timeoutMs);

  try {
    // Validate every destination name before the first write. Older bundles
    // can carry the pre-conversion extension alongside the stored MIME type.
    const expected = new Map<string, string>();
    const matches = new Map<string, { sources: string[]; destinations: string[] }>();
    const uploads = bundle.manifest.media.map(source => {
      const { filename, storedFilename } = mediaUploadNames(source.filename, source.content_type);
      const key = mediaMatchKey(source, storedFilename);
      expected.set(source.source_id, key);
      if (!matches.has(key)) matches.set(key, { sources: [], destinations: [] });
      return { source, filename, group: matches.get(key)! };
    });
    if (options.updateId && options.ifMatch) {
      const target = await callPlaylist(options.client, { method: "GET", id: options.updateId });
      admissionLimiter.observe(target.headers);
      const targetBody = record(target.body, "Playlist update target");
      if (targetBody.id !== options.updateId) throw usageError("Playlist update target response did not match --update.");
      const current = targetBody.revision;
      const expected = Number(options.ifMatch.replaceAll('"', ""));
      if (!Number.isSafeInteger(current) || current !== expected) {
        throw new CliError(
          makeProblem(
            "revision_conflict",
            "Playlist revision changed",
            409,
            `Playlist ${options.updateId} is at revision ${String(current)}; no media upload was started.`,
            { current_revision: typeof current === "number" ? current : undefined },
          ),
          ExitCode.Conflict,
        );
      }
    }
    // Reserve same-ID matches before an earlier equivalent source can take them.
    for (const row of await importMediaList(options.client, expected, admissionLimiter, options)) {
      const key = mediaMatchKey(row);
      const group = matches.get(key);
      if (!group || usedDestinationIds.has(row.id)) continue;
      usedDestinationIds.add(row.id);
      if (expected.get(row.id) === key) mapping.set(row.id, row.id);
      else group.destinations.push(row.id);
    }
    for (const { source, filename, group } of uploads) {
      if (mapping.has(source.source_id)) {
        reused += 1;
        continue;
      }
      group.sources.push(source.source_id);
      if (group.sources.length <= group.destinations.length) {
        reused += 1;
        continue;
      }

      const declareKey = deriveBundleIdempotencyKey(options.client.idempotencyKey, "media-declare", source.source_id);
      const commitKey = deriveBundleIdempotencyKey(options.client.idempotencyKey, "media-commit", source.source_id);
      const declarationResponse = await declareBundleMediaUpload({
        client: options.client,
        runtime: options.runtime,
        limiter: admissionLimiter,
        timeoutMs: options.timeoutMs,
        idempotencyKey: declareKey,
        body: {
          filename,
          ...(filename === source.filename ? {} : { source_filename: source.filename }),
          content_type: source.content_type,
          bytes: source.bytes,
          sha256: source.sha256,
          ...(source.tag ? { tag: source.tag } : {}),
        },
      });
      mutationStarted = true;
      if (header(declarationResponse.headers, "cache-control") !== "private, no-store") {
        throw usageError("Media upload declaration did not return the required private, no-store cache policy.");
      }
      const declaration = declarationResponse.body as MediaUploadSession;
      const session = validateMediaUploadSession(declaration, options.runtime.now().getTime());
      const owner = declaration.operation;
      if (owner.kind !== "media.upload") throw checkpointMismatch();
      // A same-key declaration can return the upload already processing.
      // A replacement shares that stage, so still confirm our own commit.
      if (!mediaCommitRequested(owner)) {
        const held = bundle.files.get(source.source_id);
        if (!held) throw usageError(`Bundle media handle disappeared from preflight: ${source.source_id}.`);
        await performSignedMediaStreamPut(
          bundleBytes(held.handle, source.bytes),
          session,
          options.runtime.signedRawPut ?? fetchSignedRawPut(),
        );
      }
      await admissionLimiter.waitForSlot("commit");
      const commit = await options.client.call({
        method: "POST",
        path: `/api/media/uploads/${session.id}/commit`,
        idempotent: true,
        idempotencyKey: commitKey,
        body: { content_type: source.content_type, bytes: source.bytes, sha256: source.sha256 },
      });
      admissionLimiter.observe(commit.headers);
      checkUploadOwner(owner, commit.body as Operation);
      const operation = await options.client.waitForOperation(session.operationId, {
        timeoutMs: options.timeoutMs ?? 120_000,
        pollMs: options.pollMs ?? 1000,
        sleep: options.runtime.sleep,
      });
      checkUploadOwner(owner, operation);
      const destinationId = acceptedFromOperation(operation)?.mediaId;
      if (!destinationId) throw usageError(`Media import operation for ${source.source_id} returned no ready media id.`);
      if (usedDestinationIds.has(destinationId)) throw usageError("Media import did not produce an injective source-to-destination mapping.");
      usedDestinationIds.add(destinationId);
      group.destinations.push(destinationId);
      uploaded.push(destinationId);
    }

    // A retry sees fresh uploads as ready media. Use the same ordering on the
    // first write so its playlist body is stable even when a reply is lost.
    for (const { sources, destinations } of matches.values()) {
      destinations.sort((a, b) => a.localeCompare(b));
      sources.forEach((source, i) => mapping.set(source, destinations[i]!));
    }
    const playlist = rewritePlaylistIds(bundle.playlist, mapping);
    if (options.name !== undefined) playlist.name = options.name.trim();
    const playlistKey = deriveBundleIdempotencyKey(
      options.client.idempotencyKey,
      options.updateId ? "playlist-update" : "playlist-create",
      options.updateId ?? bundle.manifest.playlist.source_id,
    );
    await admissionLimiter.waitForSlot("playlist");
    playlistWriteStarted = true;
    const response = options.updateId
      ? await callPlaylist(options.client, {
        method: "PUT",
        id: options.updateId,
        idempotencyKey: playlistKey,
        body: playlist,
        headers: { ...reviewNoteHeaders(options.note), ...(ifMatch ? { "if-match": ifMatch } : {}) },
      })
      : await options.client.call({
        method: "POST",
        path: "/api/playlists",
        idempotent: true,
        idempotencyKey: playlistKey,
        body: playlist,
        headers: reviewNoteHeaders(options.note),
      });
    // Under Propose access the write becomes a review: media is uploaded, the playlist change waits.
    const pending = pendingReviewOf(response);
    return {
      schema: PLAYLIST_BUNDLE_SCHEMA,
      directory: bundle.root,
      source_playlist_id: bundle.manifest.playlist.source_id,
      playlist: pending ? pending.playlist : response.body,
      mode: options.updateId ? "update" : "create",
      media: { total: bundle.manifest.media.length, reused, uploaded: uploaded.length },
      ...(pending ? { status: "pending_review" as const, review: pending.review } : {}),
      ...(pending?.warnings ? { warnings: pending.warnings } : {}),
    };
  } catch (error) {
    rethrowRateLimitedImport(error, { uploaded, mutationStarted, playlistWriteStarted });
    partialImportError(error, uploaded, mutationStarted, playlistWriteStarted);
  } finally {
    await bundle.close();
  }
}


import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { renameSync, writeFileSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { parseArgv } from "./argv.js";
import { ApiClient } from "./client.js";
import { commandHelp } from "./help-tree.js";
import { run } from "./main.js";
import { type CliRuntime } from "./runtime.js";
import {
  PLAYLIST_BUNDLE_MANIFEST,
  PLAYLIST_BUNDLE_PLAYLIST,
  PLAYLIST_BUNDLE_SCHEMA,
  deriveBundleIdempotencyKey,
  exportPlaylistBundle,
  importPlaylistBundle,
  normalizePlaylistForBundle,
  snapshotBundleSelectors,
  preflightPlaylistBundle,
  type PlaylistBundleManifest,
} from "./playlist-bundle.js";
import { CliError } from "./problems.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport, fakeSessionJwt, listPage } from "./transport/fake.js";
import { FetchTransport } from "./transport/http.js";
import type { TransportRequest, TransportResponse } from "./transport/types.js";

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function mediaPrimitive(selector: Record<string, unknown>) {
  return {
    id: "hero",
    primitive: "image",
    selector,
    alt: "Hero",
    rect: { x: 0, y: 0, width: 1920, height: 1080 },
    layer: 0,
    content_fit: "fill",
    controller: false,
  };
}

function playlist(primitive: Record<string, unknown>) {
  return {
    id: "pl_SOURCE",
    name: "Portable playlist",
    revision: 7,
    comments: { private: "excluded" },
    pages: [{
      id: "page",
      canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
      transition: { type: "crossfade", duration_ms: 200 },
      advance: { mode: "duration", after_ms: 5000 },
      comments: { private: "excluded" },
      primitives: [primitive, {
        id: "web",
        primitive: "iframe",
        src: "https://example.com/",
        title: "Example",
        rect: { x: 0, y: 0, width: 100, height: 100 },
        layer: 1,
        content_fit: "fill",
        controller: false,
      }],
    }],
  };
}

function remoteMedia(id: string, bytes: Uint8Array, overrides: Record<string, unknown> = {}) {
  return {
    id,
    filename: "hero.png",
    primitive: "image",
    content_type: "image/png",
    operation_id: `op_${id}`,
    sha256: sha(bytes),
    bytes: bytes.byteLength,
    width: 1,
    height: 1,
    revision: 1,
    state: "ready",
    created_at: "2026-08-21T00:00:00Z",
    updated_at: "2026-08-21T00:00:00Z",
    ...overrides,
  };
}

function byteStream(bytes: Uint8Array, split = 2) {
  return {
    async *[Symbol.asyncIterator]() {
      yield bytes.subarray(0, split);
      yield bytes.subarray(split);
    },
  };
}

function exportTransport(bytes: Uint8Array, options: { playlist?: unknown; headers?: Record<string, string>; body?: Uint8Array } = {}) {
  const id = "med_SOURCE";
  const item = remoteMedia(id, bytes);
  const headers = {
    "content-type": "image/png",
    "content-length": String(bytes.byteLength),
    etag: `"${sha(bytes)}"`,
    ...options.headers,
  };
  return new FakeTransport()
    .on("GET", "/api/playlists/pl_SOURCE", () => ({
      status: 200,
      headers: {},
      body: options.playlist ?? playlist(mediaPrimitive({ by: "id", media_id: id })),
    }))
    .on("GET", `/api/media/${id}`, () => ({ status: 200, headers: {}, body: item }))
    .onDownload("GET", `/api/media/${id}/content`, () => ({
      status: 200,
      headers,
      body: byteStream(options.body ?? bytes),
    }));
}

test("normalizes server playlists, preserves snapshotted selectors and iframes, and removes response-only fields", () => {
  const normalized = normalizePlaylistForBundle(playlist(
    mediaPrimitive({ by: "ids", media_ids: ["med_B", "med_A"], one_at_a_time: true }),
  ));
  assert.deepEqual(normalized.mediaIds, ["med_A", "med_B"]);
  const text = JSON.stringify(normalized.playlist);
  assert.doesNotMatch(text, /comments|controller|"by":"tag"/);
  assert.match(text, /"by":"ids","media_ids":\["med_B","med_A"\],"one_at_a_time":true/);
  assert.match(text, /"primitive":"iframe"/);
});

function iframeWithFields(source: Record<string, any>, fields: Record<string, unknown>) {
  const [first, web] = source.pages[0].primitives;
  source.pages[0].primitives = [first, { ...web, ...fields }];
  return source;
}

test("an iframe's reload_s, fallback_src and navigation_allowlist travel with the bundle, and are left out when the page has none", () => {
  const fields = { reload_s: 300, fallback_src: "https://status.example.com/offline", navigation_allowlist: ["example.com", "*.example.org/docs/"] };
  const source = iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_A" })), fields);
  const [, web] = (normalizePlaylistForBundle(source).playlist.pages as any[])[0].primitives;
  assert.equal(web.src, "https://example.com/");
  assert.equal(web.reload_s, 300);
  assert.equal(web.fallback_src, "https://status.example.com/offline");
  assert.deepEqual(web.navigation_allowlist, ["example.com", "*.example.org/docs/"]);
  assert.equal("controller" in web, false);
  const plain = (normalizePlaylistForBundle(playlist(mediaPrimitive({ by: "id", media_id: "med_A" }))).playlist.pages as any[])[0].primitives[1];
  assert.equal("reload_s" in plain, false);
  assert.equal("fallback_src" in plain, false);
  assert.equal("navigation_allowlist" in plain, false);
  const longest = "a".repeat(2048);
  const sixtyFour = Array.from({ length: 64 }, (_, index) => `host${index}.example.com`);
  for (const navigation_allowlist of [[longest], sixtyFour]) {
    const [, kept] = (normalizePlaylistForBundle(iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_A" })), { navigation_allowlist })).playlist.pages as any[])[0].primitives;
    assert.deepEqual(kept.navigation_allowlist, navigation_allowlist);
  }
  const tooMany = Array.from({ length: 65 }, (_, index) => `host${index}.example.com`);
  for (const bad of [
    { reload_s: "300" }, { reload_s: -60 }, { reload_s: 1.5 }, { fallback_src: "" }, { fallback_src: 7 },
    { navigation_allowlist: [] }, { navigation_allowlist: "example.com" }, { navigation_allowlist: [7] }, { navigation_allowlist: [""] },
    { navigation_allowlist: ["example.com", null] }, { navigation_allowlist: tooMany }, { navigation_allowlist: ["a".repeat(2049)] },
  ]) {
    assert.throws(() => normalizePlaylistForBundle(iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_A" })), bad)), CliError, JSON.stringify(bad));
  }
});

test("a soundtrack and page cues travel with the bundle and its media is exported", () => {
  const source = playlist(mediaPrimitive({ by: "id", media_id: "med_A" })) as Record<string, any>;
  source.audio = { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 0.8 };
  source.pages[0].audio_cue = { track: "intro", restart: false };
  const normalized = normalizePlaylistForBundle(source);
  assert.deepEqual(normalized.mediaIds, ["med_A", "med_SONG"]);
  assert.deepEqual(normalized.playlist.audio, { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 0.8 });
  assert.deepEqual((normalized.playlist.pages as any[])[0].audio_cue, { track: "intro", restart: false });
});

test("a cued soundtrack keeps cued, an uncued one omits it, and an audio_end page keeps its advance", () => {
  const source = playlist(mediaPrimitive({ by: "id", media_id: "med_A" })) as Record<string, any>;
  source.audio = { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 1, cued: true };
  source.pages[0].audio_cue = { track: "intro", restart: true };
  source.pages[0].advance = { mode: "audio_end", max_ms: 214000 };
  const normalized = normalizePlaylistForBundle(source);
  assert.deepEqual(normalized.playlist.audio, { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 1, cued: true });
  assert.deepEqual((normalized.playlist.pages as any[])[0].advance, { mode: "audio_end", max_ms: 214000 });
  // The server echoes cued only when true; a false value never reaches the bundle.
  source.audio.cued = false;
  assert.deepEqual(normalizePlaylistForBundle(source).playlist.audio, { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 1 });
  delete source.audio.cued;
  assert.deepEqual(normalizePlaylistForBundle(source).playlist.audio, { tracks: [{ id: "intro", media_id: "med_SONG" }], loop: true, volume: 1 });
});

test("rejects application primitives before any media lookup or local output", async () => {
  const dir = await testTemp("bundle-app-");
  const output = path.join(dir, "export");
  const source = playlist({
    id: "app",
    primitive: "application",
    release_id: "rel_1",
    rect: { x: 0, y: 0, width: 1, height: 1 },
    layer: 0,
    content_fit: "fill",
    controller: true,
  });
  const transport = new FakeTransport().on("GET", "/api/playlists/pl_SOURCE", () => ({ status: 200, headers: {}, body: source }));
  const client = new ApiClient({ transport, token: "token" });
  await assert.rejects(
    () => exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: output, client }),
    (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /--skip-applications/.test(error.problem.detail)
      && error.problem.next?.command === "screenrig playlist show pl_SOURCE --output playlist.json",
  );
  assert.deepEqual(transport.calls.map((call) => `${call.method} ${call.path}`), ["GET /api/playlists/pl_SOURCE"]);
  await assert.rejects(() => lstat(output), /ENOENT/);
  await rm(dir, { recursive: true, force: true });
});

for (const skipApplications of [false, true]) {
  test(`card export gives recovery without media lookup or local output (skip applications: ${skipApplications})`, async () => {
    const dir = await testTemp("bundle-card-");
    try {
      const output = path.join(dir, "export");
      const source = playlist({ id: "clock", primitive: "card", card: "crd_CLOCK", layout: "full" });
      const transport = new FakeTransport().on("GET", "/api/playlists/pl_SOURCE", () => ({ status: 200, headers: {}, body: source }));
      await assert.rejects(
        () => exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: output, client: new ApiClient({ transport, token: "token" }), skipApplications }),
        (error: unknown) => error instanceof CliError && error.problem.code === "usage_error"
          && /card instances/.test(error.problem.detail)
          && error.problem.next?.command === "screenrig playlist show pl_SOURCE --output playlist.json",
      );
      assert.deepEqual(transport.calls.map(call => `${call.method} ${call.path}`), ["GET /api/playlists/pl_SOURCE"]);
      assert.deepEqual(await readdir(dir), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("an application-only export refuses an empty bundle and offers an editable document", () => {
  const source = playlist({ id: "app", primitive: "application", release_id: "rel_APP" });
  source.pages[0]!.primitives.pop(); // Remove the iframe so skipping the application leaves no page.
  assert.throws(
    () => normalizePlaylistForBundle(source, { skipApplications: true }),
    (error: unknown) => error instanceof CliError && error.problem.code === "usage_error"
      && /no pages/.test(error.problem.detail)
      && error.problem.next?.command === "screenrig playlist show pl_SOURCE --output playlist.json",
  );
});

test("--skip-applications exports the remaining pages and reports what it dropped", async () => {
  const dir = await testTemp("bundle-skip-app-");
  const output = path.join(dir, "export");
  const bytes = Uint8Array.from([9, 8, 7]);
  const page = (id: string, primitives: Array<Record<string, unknown>>, advance: Record<string, unknown> = { mode: "duration", after_ms: 5000 }) => ({
    id,
    canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 },
    advance,
    primitives,
  });
  const application = (id: string) => ({
    id,
    primitive: "application",
    release_id: "rel_1",
    rect: { x: 0, y: 0, width: 1, height: 1 },
    layer: 0,
    content_fit: "fill",
    controller: true,
  });
  const source = {
    id: "pl_SOURCE",
    name: "Mixed playlist",
    revision: 3,
    pages: [
      page("page_app", [application("clock")]),
      page("page_media", [mediaPrimitive({ by: "id", media_id: "med_SOURCE" })]),
      // The application controls this page's advance, so the page is dropped
      // whole and its image is never fetched (the transport has no route for it).
      page("page_controlled", [application("board"), mediaPrimitive({ by: "id", media_id: "med_DROPPED" })], { mode: "application" }),
    ],
  };
  const transport = exportTransport(bytes, { playlist: source });
  const result = await exportPlaylistBundle({
    playlistId: "pl_SOURCE",
    outputDirectory: output,
    client: new ApiClient({ transport, token: "token" }),
    skipApplications: true,
  });
  assert.deepEqual(result.skipped_applications, { primitives: ["clock", "board"], pages: ["page_app", "page_controlled"] });
  assert.equal(result.media_count, 1);
  const saved = JSON.parse(await readFile(path.join(output, PLAYLIST_BUNDLE_PLAYLIST), "utf8"));
  assert.deepEqual(saved.pages.map((item: { id: string }) => item.id), ["page_media"]);
  assert.equal(JSON.stringify(saved).includes("application"), false);
  await rm(dir, { recursive: true, force: true });
});

test("exports through a private sibling, streams bytes, verifies headers and hash, and publishes an atomic private bundle", async () => {
  const dir = await testTemp("bundle-export-");
  const output = path.join(dir, "portable");
  const bytes = Uint8Array.from([1, 2, 3, 4, 5]);
  const transport = exportTransport(bytes);
  const result = await exportPlaylistBundle({
    playlistId: "pl_SOURCE",
    outputDirectory: output,
    client: new ApiClient({ transport, token: "token" }),
  });
  assert.equal(result.media_count, 1);
  assert.deepEqual(new Uint8Array(await readFile(path.join(output, "media", `${sha(bytes)}.png`))), bytes);
  assert.equal((await stat(output)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(output, "media"))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(output, PLAYLIST_BUNDLE_MANIFEST))).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(output, PLAYLIST_BUNDLE_PLAYLIST))).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(output, "media", `${sha(bytes)}.png`))).mode & 0o777, 0o600);
  const savedPlaylist = JSON.parse(await readFile(path.join(output, PLAYLIST_BUNDLE_PLAYLIST), "utf8"));
  const savedManifest = JSON.parse(await readFile(path.join(output, PLAYLIST_BUNDLE_MANIFEST), "utf8"));
  assert.equal(savedPlaylist.pages[0].primitives[0].selector.by, "id");
  assert.equal(savedManifest.selector_policy, "snapshot");
  assert.equal(savedManifest.comments_policy, "excluded");
  assert.deepEqual(transport.calls.map((call) => call.method), ["GET", "GET", "GET"]);
  await rm(dir, { recursive: true, force: true });
});

test("a stinger-only image is bundled once and every logo follows the imported image", async () => {
  const output = path.join(await testTemp("bundle-logo-"), "playlist");
  const source = playlist({}) as Record<string, any>;
  const page = source.pages[0];
  page.primitives.shift();
  page.transition = { type: "stinger", duration_ms: 3000, stinger: { title: "Welcome", logo: "media:med_SOURCE" } };
  source.pages.push({ ...page, id: "again" });
  const bytes = Uint8Array.from([1, 2, 3]);
  const transport = exportTransport(bytes, { playlist: source });
  const exported = await exportPlaylistBundle({ playlistId: source.id, outputDirectory: output, client: new ApiClient({ transport }) });
  assert.equal(exported.media_count, 1);
  const imported = importTransport([remoteMedia("med_DESTINATION", bytes)]);
  await importPlaylistBundle({ directory: output, client: new ApiClient({ transport: imported }), runtime: runtimeForImport([]) });
  const written = imported.calls.find(call => call.path === "/api/playlists")!.body as typeof source;
  assert.deepEqual(written.pages.map((page: any) => page.transition.stinger), Array(2).fill({ title: "Welcome", logo: "media:med_DESTINATION" }));
  assert.equal(page.transition.stinger.logo, "media:med_SOURCE");
});

test("playlist bundles keep wall, grid and strip formats and display placement across projects", async () => {
  for (const [format, width, height, displays] of [
    [{ displays: 2, arrangement: "row", orientation: "landscape" }, 3840, 1080, [1]],
    [{ displays: 4, arrangement: "grid", columns: 2, orientation: "portrait" }, 2160, 3840, [2, 4]],
    [{ region: "footer", orientation: "landscape" }, 1920, 240, undefined],
    [{ region: "side", orientation: "portrait" }, 240, 1920, undefined],
  ] as const) {
    const output = path.join(await testTemp("bundle-format-"), "playlist");
    const source = playlist(mediaPrimitive({ by: "id", media_id: "med_SOURCE" })) as Record<string, any>;
    source.format = format;
    const page = source.pages[0];
    Object.assign(page.canvas, { width, height });
    const [image, web] = page.primitives;
    if (displays) {
      image.displays = displays;
      web.displays = [1];
      delete web.rect;
      if (format.arrangement === "grid") delete image.rect;
    } else {
      page.primitives.pop();
      Object.assign(image.rect, { width, height });
    }
    const bytes = Uint8Array.from([1, 2, 3]);
    const transport = exportTransport(bytes, { playlist: source });
    await exportPlaylistBundle({ playlistId: source.id, outputDirectory: output, client: new ApiClient({ transport }) });
    const imported = importTransport([remoteMedia("med_DEST", bytes)]);
    await importPlaylistBundle({ directory: output, client: new ApiClient({ transport: imported }), runtime: runtimeForImport([]) });
    const written = imported.calls.find(call => call.path === "/api/playlists")!.body as typeof source;
    assert.deepEqual(written.format, format);
    assert.deepEqual(written.pages[0].canvas, page.canvas);
    assert.deepEqual(written.pages[0].primitives.map((p: any) => p.displays), page.primitives.map((p: any) => p.displays));
    assert.equal(written.pages[0].primitives[0].selector.media_id, "med_DEST");
    await replacePlaylist(output, value => { value.pages[0].primitives[0].displays = [1, 3, 4]; });
    const refused = new FakeTransport();
    await assert.rejects(importPlaylistBundle({ directory: output, client: new ApiClient({ transport: refused }), runtime: runtimeForImport([]) }),
      error => error instanceof CliError && error.problem.errors.some(issue => (issue as { path?: string }).path === "/pages/0/primitives/0/displays"));
    assert.deepEqual(refused.calls, []);
  }
});

test("export fails closed on existing destination and cleans temporary output on stream/header/hash mismatch", async () => {
  const dir = await testTemp("bundle-export-fail-");
  const existing = path.join(dir, "exists");
  await mkdir(existing);
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const existingTransport = exportTransport(bytes);
  await assert.rejects(() => exportPlaylistBundle({
    playlistId: "pl_SOURCE",
    outputDirectory: existing,
    client: new ApiClient({ transport: existingTransport, token: "token" }),
  }), /already exists/);
  assert.deepEqual(existingTransport.calls.map((call) => call.path), []);

  for (const [name, transport, message] of [
    ["type", exportTransport(bytes, { headers: { "content-type": "video/mp4" } }), /Content-Type/],
    ["length", exportTransport(bytes, { headers: { "content-length": "3" } }), /Content-Length/],
    ["etag", exportTransport(bytes, { headers: { etag: '"other"' } }), /ETag/],
    ["short", exportTransport(bytes, { body: bytes.subarray(1) }), /ended before the declared length/],
    ["long", exportTransport(bytes, { body: Uint8Array.from([...bytes, 5]) }), /exceeded the declared length/],
    ["hash", exportTransport(bytes, { body: Uint8Array.from([1, 2, 3, 9]) }), /SHA-256/],
  ] as const) {
    const output = path.join(dir, name);
    await assert.rejects(() => exportPlaylistBundle({
      playlistId: "pl_SOURCE",
      outputDirectory: output,
      client: new ApiClient({ transport, token: "token" }),
    }), message);
    await assert.rejects(() => lstat(output), /ENOENT/);
    const leftovers = (await import("node:fs/promises")).readdir(dir);
    assert.equal((await leftovers).some((entry) => entry.startsWith(`.${name}.tmp-`)), false);
  }
  await rm(dir, { recursive: true, force: true });
});

interface BundleSource {
  id: string;
  filename: string;
  bytes: Uint8Array;
  tag?: string;
}

async function writeBundle(root: string, sources: BundleSource[]): Promise<PlaylistBundleManifest> {
  await mkdir(path.join(root, "media"), { recursive: true });
  const primitives = sources.map((source, index) => ({
    ...mediaPrimitive({ by: "id", media_id: source.id }),
    id: `media_${index}`,
  })).map(({ controller: _controller, ...primitive }) => primitive);
  const playlistJson = {
    name: "Imported",
    pages: [{
      id: "page",
      canvas: { width: 1, height: 1, background: "#000000FF" },
      transition: { type: "crossfade", duration_ms: 200 },
      advance: { mode: "duration", after_ms: 1000 },
      primitives,
    }],
  };
  const media = sources.map((source) => ({
    source_id: source.id,
    path: `media/${sha(source.bytes)}.png`,
    filename: source.filename,
    content_type: "image/png",
    bytes: source.bytes.byteLength,
    sha256: sha(source.bytes),
    ...(source.tag ? { tag: source.tag } : {}),
  }));
  for (const [index, source] of sources.entries()) {
    await writeFile(path.join(root, media[index]!.path), source.bytes, { mode: 0o600 });
  }
  const manifest: PlaylistBundleManifest = {
    schema: PLAYLIST_BUNDLE_SCHEMA,
    selector_policy: "snapshot",
    comments_policy: "excluded",
    playlist: { source_id: "pl_SOURCE", source_revision: 7, path: PLAYLIST_BUNDLE_PLAYLIST },
    media,
  };
  await writeFile(path.join(root, PLAYLIST_BUNDLE_PLAYLIST), `${JSON.stringify(playlistJson)}\n`, { mode: 0o600 });
  await writeFile(path.join(root, PLAYLIST_BUNDLE_MANIFEST), `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  return manifest;
}

function bundleSources(count: number): BundleSource[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `med_SOURCE_${String(index).padStart(2, "0")}`,
    filename: `asset-${index}.png`,
    bytes: Uint8Array.from([index]),
  }));
}

async function replaceManifest(root: string, mutate: (manifest: PlaylistBundleManifest) => void): Promise<void> {
  const filename = path.join(root, PLAYLIST_BUNDLE_MANIFEST);
  const manifest = JSON.parse(await readFile(filename, "utf8")) as PlaylistBundleManifest;
  mutate(manifest);
  await writeFile(filename, JSON.stringify(manifest));
}

async function replacePlaylist(root: string, mutate: (playlist: any) => void): Promise<void> {
  const filename = path.join(root, PLAYLIST_BUNDLE_PLAYLIST);
  const playlist = JSON.parse(await readFile(filename, "utf8"));
  mutate(playlist);
  await writeFile(filename, JSON.stringify(playlist));
}

test("a bundle keeps a video's sound: muted false stays false and a missing muted is the silent default", () => {
  const video = (muted?: boolean) => ({
    id: "clip", primitive: "video", selector: { by: "id", media_id: "med_SOURCE" }, ...(muted === undefined ? {} : { muted }), loop: false,
    rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "contain", controller: false,
  });
  const muted = (value?: boolean) => (normalizePlaylistForBundle(playlist(video(value))).playlist.pages as Array<{ primitives: Array<Record<string, unknown>> }>)[0]!.primitives[0]!.muted;
  assert.equal(muted(false), false);
  assert.equal(muted(true), true);
  assert.equal(muted(undefined), true);
});

test("preflight verifies exact files and ignores unlisted file contents", async () => {
  const dir = await testTemp("bundle-preflight-");
  const source = { id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2, 3]) };
  await writeBundle(dir, [source]);
  await symlink("missing-secret", path.join(dir, "unlisted-link"));
  const result = await preflightPlaylistBundle(dir);
  assert.equal(result.manifest.media[0]?.sha256, sha(source.bytes));
  assert.equal(result.manifest.selector_policy, "snapshot");
  assert.equal(result.manifest.comments_policy, "excluded");
  await result.close();
  await rm(dir, { recursive: true, force: true });
});

test("preflight shares one verified handle per canonical file and checks every declared length", async t => {
  const dir = await testTemp("bundle-shared-path-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sources = bundleSources(3);
  sources[2]!.bytes = sources[0]!.bytes;
  await writeBundle(dir, sources);
  const checked = await preflightPlaylistBundle(dir);
  const handles = sources.map(source => checked.files.get(source.id)!.handle);
  try {
    assert.equal(handles[0], handles[2]);
    assert.notEqual(handles[0], handles[1]);
  } finally {
    await checked.close();
  }
  assert.ok(handles.every(handle => handle.fd === -1));
  await replaceManifest(dir, manifest => { manifest.media[2]!.bytes++; });
  await assert.rejects(preflightPlaylistBundle(dir), /length mismatch/);
});

test("preflight rejects traversal, backslash, absolute, control, and noncanonical media paths", async () => {
  for (const hostile of ["../escape.png", "media\\escape.png", "/tmp/escape.png", "media/control\u0001.png", "media/other.png"]) {
    const dir = await testTemp("bundle-path-");
    await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1]) }]);
    await replaceManifest(dir, (manifest) => { manifest.media[0]!.path = hostile; });
    await assert.rejects(() => preflightPlaylistBundle(dir), CliError, hostile);
    await rm(dir, { recursive: true, force: true });
  }
});

test("preflight validates the complete playlist write surface and media primitives before network use", async () => {
  const cases: Array<[string, (playlist: any) => void]> = [
    ["canvas", (value) => { value.pages[0].canvas.width = 0; }],
    ["transition", (value) => { value.pages[0].transition.duration_ms = 60_001; }],
    ["advance", (value) => { value.pages[0].advance.after_ms = 999; }],
    ["visibility", (value) => { value.pages[0].visibility = { enabled: true }; }],
    ["rect", (value) => { value.pages[0].primitives[0].rect.width = 0; }],
    ["layer", (value) => { value.pages[0].primitives[0].layer = 1025; }],
    ["content_fit", (value) => { value.pages[0].primitives[0].content_fit = "stretch"; }],
    ["enter", (value) => { value.pages[0].primitives[0].enter = { type: "spin" }; }],
    ["iframe", (value) => {
      value.pages[0].primitives[0] = {
        ...value.pages[0].primitives[0],
        primitive: "iframe",
        src: "http://127.0.0.1/private",
        title: "Private",
      };
      delete value.pages[0].primitives[0].selector;
      delete value.pages[0].primitives[0].alt;
      value.pages[0].primitives[0].content_fit = "fill";
    }],
    ...([
      { reload_s: 59 }, { reload_s: 86401 }, { reload_s: 1.5 }, { fallback_src: "" }, { fallback_src: "ftp://example.com/" }, { sidecar: true },
      { navigation_allowlist: [] }, { navigation_allowlist: "example.com" }, { navigation_allowlist: [7] }, { navigation_allowlist: [""] },
      { navigation_allowlist: Array.from({ length: 65 }, (_, index) => `host${index}.example.com`) }, { navigation_allowlist: ["a".repeat(2049)] },
    ] as Array<Record<string, unknown>>).map(
      (fields, index): [string, (playlist: any) => void] => [`iframe-${Object.keys(fields)[0]}-${index}`, (value) => {
        value.pages[0].primitives.push({ id: "web", primitive: "iframe", src: "https://example.com/", title: "Example", rect: { x: 0, y: 0, width: 1, height: 1 }, layer: 1, content_fit: "fill", ...fields });
      }],
    ),
    ["media-primitive", (value) => {
      value.pages[0].primitives[0] = {
        ...value.pages[0].primitives[0],
        primitive: "video",
        selector: { by: "id", media_id: "med_SOURCE" },
        muted: true,
        loop: false,
      };
      delete value.pages[0].primitives[0].alt;
    }],
  ];
  for (const [name, mutate] of cases) {
    const dir = await testTemp(`bundle-write-${name}-`);
    await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2, 3]) }]);
    await replacePlaylist(dir, mutate);
    await assert.rejects(() => preflightPlaylistBundle(dir), CliError, name);
    await rm(dir, { recursive: true, force: true });
  }
});

test("preflight accepts an iframe with reload_s 0, 60 or 86400, a fallback_src given as an embed code and a navigation_allowlist of 1 to 64 strings", async () => {
  const embed = '<iframe src="https://status.example.com/offline?a=1&amp;b=2" width="640"></iframe>';
  const sixtyFour = Array.from({ length: 64 }, (_, index) => `host${index}.example.com`);
  for (const fields of [
    { reload_s: 0 }, { reload_s: 60 }, { reload_s: 86400, fallback_src: "https://status.example.com/offline" }, { reload_s: 300, fallback_src: embed }, { fallback_src: embed },
    { navigation_allowlist: ["example.com"] }, { navigation_allowlist: sixtyFour }, { navigation_allowlist: ["a".repeat(2048)] },
    { reload_s: 300, fallback_src: embed, navigation_allowlist: ["https://*.example.com:*/docs/*", "10.0.0.5"] },
  ]) {
    const dir = await testTemp("bundle-iframe-ok-");
    await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2, 3]) }]);
    await replacePlaylist(dir, (value) => {
      value.pages[0].primitives.push({ id: "web", primitive: "iframe", src: "https://example.com/", title: "Example", rect: { x: 0, y: 0, width: 1, height: 1 }, layer: 1, content_fit: "fill", ...fields });
    });
    await (await preflightPlaylistBundle(dir)).close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("preflight rejects bundle roots or listed media that are symlinks, hardlinks, sparse, or non-regular", async () => {
  const bytes = Uint8Array.from([4, 5, 6]);

  const symlinkDir = await testTemp("bundle-symlink-");
  const manifest = await writeBundle(symlinkDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  const mediaPath = path.join(symlinkDir, manifest.media[0]!.path);
  await rm(mediaPath);
  await symlink(path.join(symlinkDir, PLAYLIST_BUNDLE_PLAYLIST), mediaPath);
  await assert.rejects(() => preflightPlaylistBundle(symlinkDir), /symlink/);

  const hardlinkDir = await testTemp("bundle-hardlink-");
  const hardManifest = await writeBundle(hardlinkDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  await link(path.join(hardlinkDir, hardManifest.media[0]!.path), path.join(hardlinkDir, "other-link"));
  await assert.rejects(() => preflightPlaylistBundle(hardlinkDir), /hardlink/);

  const sparseDir = await testTemp("bundle-sparse-");
  const sparseManifest = await writeBundle(sparseDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  const sparsePath = path.join(sparseDir, sparseManifest.media[0]!.path);
  const sparseHandle = await open(sparsePath, "w");
  await sparseHandle.truncate(1024 * 1024);
  await sparseHandle.close();
  await replaceManifest(sparseDir, (value) => { value.media[0]!.bytes = 1024 * 1024; });
  await assert.rejects(() => preflightPlaylistBundle(sparseDir), /sparse/);

  const specialDir = await testTemp("bundle-special-");
  const specialManifest = await writeBundle(specialDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  const specialPath = path.join(specialDir, specialManifest.media[0]!.path);
  await rm(specialPath);
  await mkdir(specialPath);
  await assert.rejects(() => preflightPlaylistBundle(specialDir), /regular file/);

  const rootLink = `${specialDir}-link`;
  await symlink(specialDir, rootLink);
  await assert.rejects(() => preflightPlaylistBundle(rootLink), /real directory/);

  const ancestorDir = await testTemp("bundle-ancestor-");
  const realParent = path.join(ancestorDir, "real-parent");
  const nestedBundle = path.join(realParent, "bundle");
  await mkdir(nestedBundle, { recursive: true });
  await writeBundle(nestedBundle, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  const linkedParent = path.join(ancestorDir, "linked-parent");
  await symlink(realParent, linkedParent);
  await assert.rejects(() => preflightPlaylistBundle(path.join(linkedParent, "bundle")), /symlinked ancestor/);

  const containedDir = await testTemp("bundle-contained-");
  await writeBundle(containedDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  await rename(path.join(containedDir, "media"), path.join(containedDir, "real-media"));
  await symlink("real-media", path.join(containedDir, "media"));
  await assert.rejects(() => preflightPlaylistBundle(containedDir), /symlink-free bundle root/);

  await Promise.all([symlinkDir, hardlinkDir, sparseDir, specialDir, rootLink, ancestorDir, containedDir].map((entry) => rm(entry, { recursive: true, force: true })));
});

function importTransport(
  existing: unknown[],
  uploadedIds: string[] = [],
  options: {
    declarationResponse?: (index: number, request: TransportRequest) => TransportResponse | undefined;
    playlistResponse?: (request: TransportRequest) => TransportResponse | undefined;
    /** Serve the media list this many rows per page, with next_cursor; without it the list is one page with no next_cursor. */
    pageSize?: number;
    /** Runs when the media list is read: after the local preflight, before any upload. */
    onMediaList?: () => void;
  } = {},
) {
  const transport = new FakeTransport();
  let declaration = 0;
  const operations = new Map<string, string>();
  transport.on("GET", "/api/media", (req) => {
    options.onMediaList?.();
    return options.pageSize === undefined
      ? { status: 200, headers: {}, body: { items: existing } }
      : listPage(req, existing, options.pageSize);
  });
  transport.on("GET", /^\/api\/playlists\/pl_/, (req) => ({
    status: 200,
    headers: { etag: '"8"' },
    body: { id: req.path.split("/").pop(), name: "Target", revision: 8, pages: [] },
  }));
  transport.on("POST", "/api/media/uploads", (request) => {
    const index = declaration++;
    const overridden = options.declarationResponse?.(index, request);
    if (overridden) return overridden;
    const operationId = `op_${index}`;
    operations.set(operationId, uploadedIds[index] ?? `med_UPLOADED_${index}`);
    return {
      status: 201,
      headers: { "cache-control": "private, no-store" },
      body: {
        id: `upload_${index}`,
        operation: { id: operationId, kind: "media.upload", state: "queued", created_at: "2026-08-21T00:00:00Z", updated_at: "2026-08-21T00:00:00Z" },
        upload_url: `https://storage.invalid/${index}`,
        method: "PUT",
        headers: { "content-type": "image/png" },
        expires_at: "2099-01-01T00:00:00Z",
      },
    };
  });
  transport.on("POST", /^\/api\/media\/uploads\/upload_\d+\/commit$/, (req) => {
    const index = req.path.match(/upload_(\d+)/)?.[1] ?? "0";
    return { status: 202, headers: {}, body: { id: `op_${index}`, kind: "media.upload", state: "queued" } };
  });
  transport.on("GET", /^\/api\/operations\/op_\d+$/, (req) => {
    const operationId = req.path.split("/").pop()!;
    return {
      status: 200,
      headers: {},
      body: { id: operationId, kind: "media.upload", state: "succeeded", created_at: "", updated_at: "", result: { media_id: operations.get(operationId) } },
    };
  });
  transport.on("POST", "/api/playlists", (req) => options.playlistResponse?.(req) ?? ({
    status: 201,
    headers: {},
    body: { ...(req.body as object), id: "pl_IMPORTED", revision: 1 },
  }));
  transport.on("PUT", /^\/api\/playlists\//, (req) => options.playlistResponse?.(req) ?? ({
    status: 200,
    headers: {},
    body: { ...(req.body as object), id: req.path.split("/").pop(), revision: 9 },
  }));
  return transport;
}

function importClock() {
  let nowMs = Date.parse("2026-08-21T00:00:00Z");
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => new Date(nowMs),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
  };
}

function rateLimitResponse(retryAfterSeconds: number): TransportResponse {
  return {
    status: 429,
    headers: { "retry-after": String(retryAfterSeconds) },
    body: {
      type: "https://screenrig.ai/problems/rate-limited",
      title: "Rate limited",
      status: 429,
      detail: `Media upload admission remains limited for ${retryAfterSeconds} seconds.`,
      code: "rate_limited",
    },
  };
}

function runtimeForImport(
  signedBodies: Uint8Array[],
  clock: Pick<CliRuntime, "now" | "sleep"> = {
    now: () => new Date("2026-08-21T00:00:00Z"),
    sleep: async () => undefined,
  },
): CliRuntime {
  return {
    argv: [], settings: {}, stdout: new PassThrough(), stderr: new PassThrough(), now: clock.now,
    sleep: clock.sleep, homedir: () => "/tmp", cwd: () => "/tmp",
    fs: { mkdir, open, rename, rm, chmod, stat, homedir: () => "/tmp", settings: {} },
    signedRawPut: async (request) => {
      const chunks: Uint8Array[] = [];
      if (request.body instanceof Uint8Array) chunks.push(request.body);
      else for await (const chunk of request.body) chunks.push(chunk);
      signedBodies.push(Buffer.concat(chunks));
      return { status: 200 };
    },
  };
}

test("import dedupes exact media injectively, rewrites selectors, and performs no remote deletion", async () => {
  const dir = await testTemp("bundle-dedupe-");
  const bytes = Uint8Array.from([7, 8, 9]);
  await writeBundle(dir, [
    { id: "med_SOURCE_A", filename: "hero.png", bytes, tag: "Lobby" },
    { id: "med_SOURCE_B", filename: "hero.png", bytes, tag: "Lobby" },
  ]);
  const existing = [
    remoteMedia("med_Z_LAST", bytes, { tag: "Lobby" }),
    remoteMedia("med_SOURCE_A", bytes, { tag: "Lobby" }),
    remoteMedia("med_A_FIRST", bytes, { tag: "Lobby" }),
  ];
  const transport = importTransport(existing);
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport([]),
  });
  assert.equal(result.media.reused, 2);
  const create = transport.calls.find((call) => call.method === "POST" && call.path === "/api/playlists")!;
  const text = JSON.stringify(create.body);
  assert.match(text, /med_SOURCE_A/);
  assert.match(text, /med_A_FIRST/);
  assert.doesNotMatch(text, /med_Z_LAST/);
  assert.equal(transport.calls.some((call) => call.method === "DELETE"), false);
  assert.equal(transport.calls.some((call) => call.path === "/api/media/uploads"), false);
  await rm(dir, { recursive: true, force: true });
});

test("an import retry preserves exact media identities and the original playlist body after a lost reply", async t => {
  const dir = await testTemp("bundle-repeat-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.alloc(150_000, 7);
  const sources = ["med_FIRST", "med_SECOND", "med_THIRD", "med_FOURTH"].map(id => ({ id, filename: "hero.png", bytes }));
  await writeBundle(dir, sources);
  // An exact source ID later in the document cannot be taken by an earlier occurrence.
  const existing = [remoteMedia("med_SECOND", bytes), remoteMedia("med_Z", bytes)];
  const signed: Uint8Array[] = [];
  const writes: TransportRequest[] = [];
  const transport = importTransport(existing, ["med_Y", "med_A"], {
    playlistResponse: request => {
      writes.push(request);
      if (writes.length === 1) throw new Error("Reply lost after creation");
      return { status: 201, headers: {}, body: { id: "pl_CREATED", revision: 1 } };
    },
  });
  const runImport = () => importPlaylistBundle({ directory: dir, runtime: runtimeForImport(signed),
    client: new ApiClient({ transport, idempotencyKey: "same-import-key" }) });
  await assert.rejects(runImport, (e: CliError) => e.problem.code === "bundle_import_partial");
  existing.unshift(remoteMedia("med_Y", bytes), remoteMedia("med_A", bytes));
  const retry = await runImport();
  assert.deepEqual(retry.media, { total: 4, reused: 4, uploaded: 0 });
  assert.deepEqual(signed, [bytes, bytes]);
  assert.equal(writes[0]!.headers!["idempotency-key"], writes[1]!.headers!["idempotency-key"]);
  assert.deepEqual(writes[0]!.body, writes[1]!.body);
  const ids = (writes[0]!.body as any).pages[0].primitives.map((p: any) => p.selector.media_id);
  assert.deepEqual(ids, ["med_A", "med_SECOND", "med_Y", "med_Z"]);
});

test("an iframe's reload_s, fallback_src and navigation_allowlist survive export and import", async () => {
  const dir = await testTemp("bundle-iframe-roundtrip-");
  const output = path.join(dir, "export");
  const bytes = Uint8Array.from([7, 8, 9]);
  const source = iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_SOURCE" })), {
    reload_s: 300,
    fallback_src: "https://status.example.com/offline",
    navigation_allowlist: ["example.com", "*.example.org/docs/", "https://status.example.com:8443/"],
  });
  source.pages[0].primitives.push({ id: "plain", primitive: "iframe", src: "https://example.org/", title: "Plain", rect: { x: 0, y: 0, width: 100, height: 100 }, layer: 2, content_fit: "fill", controller: false });
  const client = new ApiClient({ transport: exportTransport(bytes, { playlist: source }), token: "token" });
  await exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: output, client });
  const iframes = (document: any) => document.pages[0].primitives.filter((primitive: any) => primitive.primitive === "iframe")
    .map(({ id, reload_s, fallback_src, navigation_allowlist }: any) => ({ id, reload_s, fallback_src, navigation_allowlist }));
  const expected = [
    { id: "web", reload_s: 300, fallback_src: "https://status.example.com/offline", navigation_allowlist: ["example.com", "*.example.org/docs/", "https://status.example.com:8443/"] },
    { id: "plain", reload_s: undefined, fallback_src: undefined, navigation_allowlist: undefined },
  ];
  assert.deepEqual(iframes(JSON.parse(await readFile(path.join(output, PLAYLIST_BUNDLE_PLAYLIST), "utf8"))), expected);

  const transport = importTransport([remoteMedia("med_SOURCE", bytes)]);
  await importPlaylistBundle({
    directory: output,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-iframe-key" }),
    runtime: runtimeForImport([]),
  });
  const create = transport.calls.find((call) => call.method === "POST" && call.path === "/api/playlists")!;
  assert.deepEqual(iframes(create.body), expected);
  await rm(dir, { recursive: true, force: true });
});

test("an iframe-only import skips the destination media list on create and guarded update", async (t) => {
  const dir = await testTemp("bundle-iframe-only-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const directory = path.join(dir, "export");
  const source = playlist(mediaPrimitive({ by: "id", media_id: "med_SOURCE" }));
  source.pages[0]!.primitives.shift();
  const client = new ApiClient({ transport: exportTransport(new Uint8Array(), { playlist: source }) });
  const exported = await exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: directory, client });
  assert.equal(exported.media_count, 0);
  const document = JSON.parse(await readFile(path.join(directory, PLAYLIST_BUNDLE_PLAYLIST), "utf8"));
  for (const update of [false, true]) {
    const transport = importTransport([]);
    const result = await importPlaylistBundle({
      directory, client: new ApiClient({ transport }), runtime: runtimeForImport([]),
      ...(update ? { updateId: "pl_TARGET", ifMatch: "8" } : {}),
    });
    assert.deepEqual(result.media, { total: 0, reused: 0, uploaded: 0 });
    assert.deepEqual(transport.calls.map(call => `${call.method} ${call.path}`),
      update ? ["GET /api/playlists/pl_TARGET", "PUT /api/playlists/pl_TARGET"] : ["POST /api/playlists"]);
    assert.deepEqual(transport.calls.at(-1)!.body, document);
    if (update) assert.equal(transport.calls.at(-1)!.headers?.["if-match"], '"8"');
  }
});

test("import reuses media that a later page of the media list holds", async () => {
  const dir = await testTemp("bundle-paged-");
  const bytes = Uint8Array.from([7, 8, 9]);
  await writeBundle(dir, [{ id: "med_SOURCE_A", filename: "hero.png", bytes }]);
  const existing = [
    remoteMedia("med_OTHER_1", Uint8Array.from([1])),
    remoteMedia("med_OTHER_2", Uint8Array.from([2])),
    remoteMedia("med_SOURCE_A", bytes),
  ];
  const transport = importTransport(existing, [], { pageSize: 1 });
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport([]),
  });
  assert.deepEqual(result.media, { total: 1, reused: 1, uploaded: 0 });
  assert.deepEqual(
    transport.calls.filter((call) => call.path === "/api/media").map((call) => call.query?.after),
    [undefined, "pg_1", "pg_2"],
  );
  assert.equal(transport.calls.some((call) => call.path === "/api/media/uploads"), false);
  await rm(dir, { recursive: true, force: true });
});

test("import bounds exact-ID reads in a large project and retains the original first page on fallback", async t => {
  const dir = await testTemp("bundle-large-project-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sources = bundleSources(2);
  await writeBundle(dir, sources);
  const [a, b] = sources.map(s => remoteMedia(s.id, s.bytes, { filename: s.filename }));
  const substitute = { ...b!, id: "med_OTHER" };
  for (const mode of ["exact", "missing", "changed"]) {
    const transport = importTransport([]);
    const pages: string[] = [];
    const request = transport.request.bind(transport);
    transport.request = async req => {
      if (req.path !== "/api/media") return request(req);
      const { after, ids } = req.query ?? {};
      pages.push(after ?? ids ?? "first");
      const page = ids ? { items: mode === "missing" ? [] : [mode === "changed" ? { ...b, sha256: sha(Buffer.from("different")) } : b] }
        : after ? { items: [] } : { items: [substitute, a], total: 50_001, next_cursor: "rest" };
      return { status: 200, headers: {}, body: page };
    };
    const result = await importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }), runtime: runtimeForImport([]) });
    assert.deepEqual(pages, ["first", sources[1]!.id, ...(mode === "exact" ? [] : ["rest"])]);
    assert.deepEqual(result.media, { total: 2, reused: 2, uploaded: 0 });
    const ids = (result.playlist as any).pages[0].primitives.map((p: any) => p.selector.media_id);
    assert.deepEqual(ids, [sources[0]!.id, mode === "exact" ? sources[1]!.id : "med_OTHER"]);
  }
});

test("a missed ID lookup at the request limit retries just the refused media page", async t => {
  const dir = await testTemp("bundle-page-retry-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("local");
  await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  for (const mode of ["ready", "repeated", "deadline"]) {
    const transport = importTransport([]), request = transport.request.bind(transport);
    const clock = importClock(), reads: string[] = [];
    transport.request = async req => {
      if (req.path !== "/api/media") return request(req);
      const { ids, after } = req.query ?? {};
      reads.push(ids ?? after ?? "first");
      if (ids) return { status: 200, headers: {}, body: { items: [] } };
      if (!after) return { status: 200, headers: {}, body: {
        items: [remoteMedia("med_OTHER", bytes)], total: 3000, next_cursor: "second",
      } };
      if (after === "second") return { status: 200, headers: {}, body: { items: [], next_cursor: "last" } };
      if (reads.length === 4 || mode === "repeated") return rateLimitResponse(reads.length);
      return { status: 200, headers: {}, body: { items: [] } };
    };
    const runImport = () => importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }),
      runtime: runtimeForImport([], clock), timeoutMs: mode === "deadline" ? 4000 : undefined });
    if (mode === "ready") assert.equal((await runImport()).media.reused, 1);
    else await assert.rejects(runImport, (e: CliError) => e.problem.retry_after_seconds === (mode === "deadline" ? 4 : 5));
    assert.deepEqual(reads, ["first", "med_SOURCE", "second", "last", ...(mode === "deadline" ? [] : ["last"])]);
    assert.deepEqual(clock.sleeps, mode === "deadline" ? [] : [4000]);
    assert.equal(transport.calls.length, mode === "ready" ? 1 : 0);
  }
});

test("import corrects a mismatched filename before declaring or matching existing media", async (t) => {
  const dir = await testTemp("bundle-container-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Uint8Array.from([7, 8, 9]);
  await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.v2.jpg", bytes }]);
  for (const existing of [[], [remoteMedia("med_NEW", bytes, { filename: "hero.v2.jpg.png" })]]) {
    const transport = importTransport(existing);
    const result = await importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime: runtimeForImport([]),
    });
    assert.equal(result.media.reused, existing.length);
    const declarations = transport.calls.filter((call) => call.path === "/api/media/uploads");
    assert.deepEqual(declarations.map((call) => call.body), existing.length ? [] : [
      { filename: "hero.v2.png", source_filename: "hero.v2.jpg", content_type: "image/png", bytes: bytes.length, sha256: sha(bytes) },
    ]);
  }
});

test("import uploads missing media serially without transcoding, preserves declaration metadata, and uses distinct stable keys", async () => {
  const dir = await testTemp("bundle-upload-");
  const first = Uint8Array.from([1, 3, 5]);
  const second = Uint8Array.from([2, 4, 6, 8]);
  await writeBundle(dir, [
    { id: "med_SOURCE_A", filename: "first.png", bytes: first, tag: "A1" },
    { id: "med_SOURCE_B", filename: "second.png", bytes: second },
  ]);
  const transport = importTransport([], ["med_NEW_A", "med_NEW_B"]);
  const signedBodies: Uint8Array[] = [];
  const client = new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" });
  const result = await importPlaylistBundle({ directory: dir, client, runtime: runtimeForImport(signedBodies) });
  assert.equal(result.media.uploaded, 2);
  assert.deepEqual(signedBodies.map((value) => [...value]), [[...first], [...second]]);
  const declares = transport.calls.filter((call) => call.path === "/api/media/uploads");
  assert.deepEqual(declares.map((call) => call.body), [
    { filename: "first.png", content_type: "image/png", bytes: 3, sha256: sha(first), tag: "A1" },
    { filename: "second.png", content_type: "image/png", bytes: 4, sha256: sha(second) },
  ]);
  const keys = transport.calls.filter((call) => call.method === "POST").map((call) => call.headers?.["idempotency-key"]);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(declares[0]?.headers?.["idempotency-key"], deriveBundleIdempotencyKey("bundle-base-key", "media-declare", "med_SOURCE_A"));
  const methods = transport.calls.map((call) => `${call.method} ${call.path}`);
  assert.ok(methods.indexOf("POST /api/media/uploads/upload_0/commit") < methods.indexOf("POST /api/media/uploads" , methods.indexOf("POST /api/media/uploads") + 1));
  assert.equal(transport.calls.at(-1)?.path, "/api/playlists");
  await rm(dir, { recursive: true, force: true });
});

test("import resumes a lost commit response with the original action and skips only a confirmed transfer", async t => {
  const dir = await testTemp("bundle-replay-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = bundleSources(1)[0]!;
  await writeBundle(dir, [source]);
  for (const state of ["queued", "running", "uncommitted"]) {
    const signed: Uint8Array[] = [];
    const transport = importTransport([], ["med_READY"]);
    const request = transport.request.bind(transport);
    let session: TransportResponse | undefined, commits = 0;
    transport.request = async req => {
      const response = await request(req);
      if (req.path === "/api/media/uploads") {
        if (!session) session = response;
        else {
          const operation = { id: "op_0", kind: "media.upload", state, stage: "commit_requested" };
          return state === "uncommitted" ? session : { ...session, body: { ...session.body as object, operation } };
        }
      }
      if (req.path.endsWith("/commit") && ++commits === 1) throw new Error("commit response interrupted");
      return response;
    };
    const runImport = () => importPlaylistBundle({ directory: dir, runtime: runtimeForImport(signed),
      client: new ApiClient({ transport, idempotencyKey: "portable-key" }) });
    await assert.rejects(runImport, (err: CliError) => err.problem.code === "bundle_import_partial");
    assert.equal((await runImport()).media.uploaded, 1);
    assert.equal(signed.length, state === "uncommitted" ? 2 : 1, state);
    for (const [path, phase] of [["/api/media/uploads", "media-declare"], ["/api/media/uploads/upload_0/commit", "media-commit"]] as const) {
      const calls = transport.calls.filter(req => req.path === path);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1]!.body, calls[0]!.body);
      const key = deriveBundleIdempotencyKey("portable-key", phase, source.id);
      assert.deepEqual(calls.map(req => req.headers?.["idempotency-key"]), [key, key]);
    }
    assert.deepEqual(transport.calls.slice(-2).map(req => req.path), ["/api/operations/op_0", "/api/playlists"]);
    assert.equal(transport.calls.filter(req => req.path === "/api/playlists").length, 1);
    const written = transport.calls.at(-1)!.body as { pages: Array<{ primitives: Array<{ selector: unknown }> }> };
    assert.deepEqual(written.pages[0]!.primitives[0]!.selector, { by: "id", media_id: "med_READY" });
  }
});

test("a replayed import cannot adopt a conflicting commit, another owner or a replacement", async t => {
  const dir = await testTemp("bundle-owner-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeBundle(dir, bundleSources(1));
  for (const failure of ["conflict", "commit", "operation", "project", "replacement"]) {
    const signed: Uint8Array[] = [];
    const transport = importTransport([]);
    const request = transport.request.bind(transport);
    transport.request = async req => {
      const response = await request(req);
      const body = response.body as Record<string, unknown>;
      if (req.path === "/api/media/uploads") {
        body.operation = { id: "op_0", project_id: "prj_LOCAL", kind: "media.upload", state: "running", stage: "commit_requested" };
      } else if (req.path.endsWith("/commit")) {
        if (failure === "conflict") return { status: 409, headers: {}, body: { status: 409, code: "idempotency_mismatch", title: "Conflict" } };
        if (failure === "commit") body.id = "op_1";
      } else if (req.path.startsWith("/api/operations/")) {
        if (failure === "operation") body.id = "op_1";
        if (failure === "project") body.project_id = "prj_OTHER";
        if (failure === "replacement") body.result = { media_id: "med_EXISTS", version: 2 };
      }
      return response;
    };
    await assert.rejects(() => importPlaylistBundle({ directory: dir, runtime: runtimeForImport(signed),
      client: new ApiClient({ transport, idempotencyKey: "portable-key" }) }), (err: CliError) =>
      err.problem.code === "bundle_import_partial" && err.problem.errors.length === 0);
    assert.equal(signed.length, 0, failure);
    assert.equal(transport.calls.filter(req => req.path.endsWith("/commit")).length, 1);
    assert.deepEqual(transport.calls.filter(req => req.path.startsWith("/api/operations/")).map(req => req.path),
      failure === "commit" || failure === "conflict" ? [] : ["/api/operations/op_0"]);
    assert.equal(transport.calls.some(req => req.path === "/api/playlists"), false);
  }
});

test("import paces the twenty-first missing media declaration without delaying the first twenty", async () => {
  const dir = await testTemp("bundle-rate-window-");
  await writeBundle(dir, bundleSources(21));
  const transport = importTransport([]);
  const clock = importClock();
  const runtime = runtimeForImport([], clock);
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime,
  });

  assert.equal(result.media.uploaded, 21);
  assert.deepEqual(clock.sleeps, [60_000]);
  assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 21);
  assert.equal((runtime.stdout as PassThrough).read(), null);
  assert.match(String((runtime.stderr as PassThrough).read()), /waiting 60 seconds for media upload admission/);
  await rm(dir, { recursive: true, force: true });
});

test("reused media does not consume upload admission slots", async () => {
  const dir = await testTemp("bundle-rate-reuse-");
  const sources = bundleSources(21);
  await writeBundle(dir, sources);
  const reusedSource = sources[0]!;
  const existing = [remoteMedia(reusedSource.id, reusedSource.bytes, { filename: reusedSource.filename })];
  const transport = importTransport(existing);
  const clock = importClock();
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport([], clock),
  });

  assert.deepEqual(result.media, { total: 21, reused: 1, uploaded: 20 });
  assert.deepEqual(clock.sleeps, []);
  assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 20);
  await rm(dir, { recursive: true, force: true });
});

test("import honors Retry-After once for the same idempotent media declaration", async () => {
  const dir = await testTemp("bundle-rate-retry-");
  await writeBundle(dir, bundleSources(1));
  const transport = importTransport([], [], {
    declarationResponse: (index) => index === 0 ? {
      status: 429,
      headers: { "retry-after": "7" },
      body: {
        type: "https://screenrig.ai/problems/rate-limited",
        title: "Rate limited",
        status: 429,
        detail: "Media upload admission is temporarily limited.",
        code: "rate_limited",
      },
    } : undefined,
  });
  const clock = importClock();
  const runtime = runtimeForImport([], clock);
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime,
  });

  assert.equal(result.media.uploaded, 1);
  assert.deepEqual(clock.sleeps, [7_000]);
  const declarations = transport.calls.filter((call) => call.path === "/api/media/uploads");
  assert.equal(declarations.length, 2);
  assert.equal(declarations[0]?.headers?.["idempotency-key"], declarations[1]?.headers?.["idempotency-key"]);
  assert.deepEqual(declarations[0]?.body, declarations[1]?.body);
  assert.equal((runtime.stdout as PassThrough).read(), null);
  assert.match(String((runtime.stderr as PassThrough).read()), /rate limited; waiting 7 seconds/);
  await rm(dir, { recursive: true, force: true });
});

test("two declaration 429s before any successful upload preserve the latest rate-limit problem", async () => {
  const dir = await testTemp("bundle-rate-exhausted-empty-");
  await writeBundle(dir, bundleSources(1));
  const transport = importTransport([], [], {
    declarationResponse: (index) => rateLimitResponse(index === 0 ? 3 : 11),
  });
  const clock = importClock();
  const runtime = runtimeForImport([], clock);
  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.status, 429);
      assert.equal(error.problem.code, "rate_limited");
      assert.equal(error.problem.retry_after_seconds, 11);
      assert.match(error.problem.detail, /remains limited for 11 seconds/);
      assert.match(error.problem.detail, /Retry-After is 11 seconds/);
      assert.deepEqual(error.problem.errors, []);
      assert.doesNotMatch(error.problem.detail, /partial|confirmed ready|cleanup/i);
      return true;
    },
  );

  const declarations = transport.calls.filter((call) => call.path === "/api/media/uploads");
  assert.equal(declarations.length, 2);
  assert.equal(declarations[0]?.headers?.["idempotency-key"], declarations[1]?.headers?.["idempotency-key"]);
  assert.deepEqual(declarations[0]?.body, declarations[1]?.body);
  assert.deepEqual(clock.sleeps, [3_000]);
  assert.equal(transport.calls.some((call) => /^\/api\/playlists/.test(call.path)), false);
  assert.equal((runtime.stdout as PassThrough).read(), null);
  assert.match(String((runtime.stderr as PassThrough).read()), /rate limited; waiting 3 seconds/);
  await rm(dir, { recursive: true, force: true });
});

test("two declaration 429s after a ready upload preserve Retry-After and report truthful partial state", async () => {
  const dir = await testTemp("bundle-rate-exhausted-partial-");
  await writeBundle(dir, bundleSources(2));
  const transport = importTransport([], [], {
    declarationResponse: (index) => index === 0 ? undefined : rateLimitResponse(index === 1 ? 5 : 13),
  });
  const clock = importClock();
  const runtime = runtimeForImport([], clock);
  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.status, 429);
      assert.equal(error.problem.code, "rate_limited");
      assert.equal(error.problem.retry_after_seconds, 13);
      assert.match(error.problem.detail, /remains limited for 13 seconds/);
      assert.match(error.problem.detail, /Retry-After is 13 seconds/);
      assert.match(error.problem.detail, /partially complete: 1 new media object is confirmed ready/);
      assert.match(error.problem.detail, /No playlist write was started, no cleanup was attempted, and no media was deleted/);
      assert.deepEqual(error.problem.errors, [{ code: "confirmed_media_ready", media_id: "med_UPLOADED_0" }]);
      return true;
    },
  );

  const declarations = transport.calls.filter((call) => call.path === "/api/media/uploads");
  assert.equal(declarations.length, 3);
  const limited = declarations.slice(1);
  assert.equal(limited.length, 2);
  assert.equal(limited[0]?.headers?.["idempotency-key"], limited[1]?.headers?.["idempotency-key"]);
  assert.deepEqual(limited[0]?.body, limited[1]?.body);
  assert.deepEqual(clock.sleeps, [5_000]);
  assert.equal(transport.calls.some((call) => /^\/api\/playlists/.test(call.path)), false);
  assert.equal((runtime.stdout as PassThrough).read(), null);
  assert.match(String((runtime.stderr as PassThrough).read()), /rate limited; waiting 5 seconds/);
  await rm(dir, { recursive: true, force: true });
});

test("playlist-write 429 preserves Retry-After and reports an unknown write outcome without retrying", async () => {
  const dir = await testTemp("bundle-rate-playlist-write-");
  await writeBundle(dir, bundleSources(1));
  const transport = importTransport([], [], {
    playlistResponse: () => rateLimitResponse(17),
  });
  const clock = importClock();
  const runtime = runtimeForImport([], clock);
  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.status, 429);
      assert.equal(error.problem.code, "rate_limited");
      assert.equal(error.problem.retry_after_seconds, 17);
      assert.match(error.problem.detail, /remains limited for 17 seconds/);
      assert.match(error.problem.detail, /Retry-After is 17 seconds/);
      assert.match(error.problem.next?.reason ?? "", /Read back the destination project/);
      assert.match(error.problem.next?.reason ?? "", /same idempotency key/);
      assert.match(error.problem.detail, /1 new media object is confirmed ready/);
      assert.match(error.problem.detail, /playlist write request was sent and its outcome may be unknown/);
      assert.match(error.problem.detail, /No cleanup was attempted, and no media was deleted/);
      assert.doesNotMatch(error.problem.detail, /No playlist write was started/);
      assert.deepEqual(error.problem.errors, [{ code: "confirmed_media_ready", media_id: "med_UPLOADED_0" }]);
      return true;
    },
  );

  const playlistCalls = transport.calls.filter((call) => call.path === "/api/playlists");
  assert.equal(playlistCalls.length, 1);
  assert.deepEqual(clock.sleeps, []);
  assert.equal((runtime.stdout as PassThrough).read(), null);
  assert.equal((runtime.stderr as PassThrough).read(), null);
  await rm(dir, { recursive: true, force: true });
});

function nameConflictResponse(): TransportResponse {
  return {
    status: 409,
    headers: {},
    body: {
      type: "https://screenrig.ai/problems/resource-conflict",
      title: "Resource state conflicts with the request",
      status: 409,
      detail: "playlist name is already in use",
      code: "resource_conflict",
    },
  };
}

/**
 * F-20260924-06, plan.md X4: display names may repeat (architecture.md §names,
 * migration 0019), so import without `--update` creates a new playlist exactly
 * like `playlist create` even when the name already exists. The CLI adds no
 * name-conflict special case; a server 409 is surfaced unchanged, and `--name`
 * only replaces the bundle's own name.
 */
test("import without --update creates like playlist create even when the name repeats", async () => {
  const dir = await testTemp("bundle-name-repeat-");
  const bytes = Uint8Array.from([7, 8, 9]);
  await writeBundle(dir, [{ id: "med_SOURCE_A", filename: "hero.png", bytes, tag: "Lobby" }]);
  const existing = [remoteMedia("med_SOURCE_A", bytes, { tag: "Lobby" })];

  const transport = importTransport(existing);
  for (const idempotencyKey of ["bundle-base-key-one", "bundle-base-key-two"]) {
    const result = await importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey }),
      runtime: runtimeForImport([]),
    });
    assert.equal(result.mode, "create");
  }
  const creates = transport.calls.filter((call) => call.method === "POST" && call.path === "/api/playlists");
  assert.equal(creates.length, 2);
  for (const create of creates) {
    assert.ok(create.body && typeof create.body === "object");
    assert.deepEqual(Object.keys(create.body).sort(), ["name", "pages"]);
  }

  const conflicting = importTransport(existing, [], { playlistResponse: () => nameConflictResponse() });
  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport: conflicting, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime: runtimeForImport([]),
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.status, 409);
      assert.equal(error.problem.code, "resource_conflict");
      assert.match(error.problem.detail, /playlist name is already in use/);
      assert.equal(error.problem.next, undefined);
      return true;
    },
  );
  assert.equal(conflicting.calls.filter((call) => call.path === "/api/playlists").length, 1);

  const named = importTransport(existing);
  const result = await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport: named, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport([]),
    name: "  Lobby loop (copy) ",
  });
  assert.equal(result.mode, "create");
  const create = named.calls.find((call) => call.method === "POST" && call.path === "/api/playlists")!;
  assert.ok(create.body && typeof create.body === "object" && "name" in create.body);
  assert.equal(create.body.name, "Lobby loop (copy)");
  assert.deepEqual(Object.keys(create.body).sort(), ["name", "pages"]);

  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport: importTransport(existing), token: "token", idempotencyKey: "bundle-base-key" }),
      runtime: runtimeForImport([]),
      name: "   ",
    }),
    /--name must be 1 to 120 characters/,
  );
  await rm(dir, { recursive: true, force: true });
});

test("a non-rate-limit declaration failure remains partial and is not retried", async () => {
  const dir = await testTemp("bundle-rate-nonretry-");
  await writeBundle(dir, bundleSources(2));
  const transport = importTransport([], [], {
    declarationResponse: (index) => index === 1 ? {
      status: 503,
      headers: {},
      body: {
        type: "https://screenrig.ai/problems/unavailable",
        title: "Unavailable",
        status: 503,
        detail: "Upload admission is unavailable.",
        code: "unavailable",
      },
    } : undefined,
  });
  const clock = importClock();
  await assert.rejects(
    () => importPlaylistBundle({
      directory: dir,
      client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime: runtimeForImport([], clock),
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "bundle_import_partial");
      assert.deepEqual(error.problem.errors, [{ code: "confirmed_media_ready", media_id: "med_UPLOADED_0" }]);
      return true;
    },
  );
  assert.deepEqual(clock.sleeps, []);
  assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 2);
  assert.equal(transport.calls.some((call) => /^\/api\/playlists/.test(call.path)), false);
  await rm(dir, { recursive: true, force: true });
});

test("import uploads the verified open file even when the bundle path is replaced after preflight", async () => {
  const dir = await testTemp("bundle-replace-");
  const original = Uint8Array.from([1, 3, 5, 7]);
  const replacement = Uint8Array.from([9, 9, 9, 9]);
  const manifest = await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: original }]);
  const filename = path.join(dir, manifest.media[0]!.path);
  const transport = importTransport([], ["med_NEW"], {
    onMediaList: () => {
      renameSync(filename, `${filename}.replaced`);
      writeFileSync(filename, replacement, { mode: 0o600 });
    },
  });
  const signedBodies: Uint8Array[] = [];
  await importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport(signedBodies),
  });
  assert.deepEqual(signedBodies.map((value) => [...value]), [[...original]]);
  await rm(dir, { recursive: true, force: true });
});

test("import validates create/update flags and all local bytes before any network mutation", async () => {
  const dir = await testTemp("bundle-pre-network-");
  await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2]) }]);
  const transport = importTransport([]);
  const common = { directory: dir, client: new ApiClient({ transport, token: "token" }), runtime: runtimeForImport([]) };
  await assert.rejects(() => importPlaylistBundle({ ...common, ifMatch: "1" }), /requires --update/);
  await assert.rejects(() => importPlaylistBundle({ ...common, updateId: "pl_TARGET", ifMatch: "not-a-revision" }), /--expect-rev/);
  assert.equal(transport.calls.length, 0);
  await writeFile(path.join(dir, (JSON.parse(await readFile(path.join(dir, PLAYLIST_BUNDLE_MANIFEST), "utf8")) as PlaylistBundleManifest).media[0]!.path), Uint8Array.from([9, 9]));
  await assert.rejects(() => importPlaylistBundle(common), /SHA-256 mismatch/);
  assert.equal(transport.calls.length, 0);
  await rm(dir, { recursive: true, force: true });
});

test("update target revision is checked before any media upload", async () => {
  const dir = await testTemp("bundle-update-preflight-");
  await writeBundle(dir, [{ id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2]) }]);

  const revisionTransport = importTransport([]);
  await assert.rejects(() => importPlaylistBundle({
    directory: dir,
    client: new ApiClient({ transport: revisionTransport, token: "token" }),
    runtime: runtimeForImport([]),
    updateId: "pl_TARGET",
    ifMatch: "7",
  }), /revision 8/);
  assert.deepEqual(revisionTransport.calls.map((call) => `${call.method} ${call.path}`), ["GET /api/playlists/pl_TARGET"]);
  await rm(dir, { recursive: true, force: true });
});

test("update carries If-Match, and a later failure reports partial mutation without deletion or playlist write", async () => {
  const updateDir = await testTemp("bundle-update-");
  const bytes = Uint8Array.from([1]);
  await writeBundle(updateDir, [{ id: "med_SOURCE", filename: "hero.png", bytes }]);
  const existing = [remoteMedia("med_EXISTING", bytes)];
  const updateTransport = importTransport(existing);
  await importPlaylistBundle({
    directory: updateDir,
    client: new ApiClient({ transport: updateTransport, token: "token", idempotencyKey: "bundle-base-key" }),
    runtime: runtimeForImport([]),
    updateId: "pl_TARGET",
    ifMatch: "8",
  });
  const update = updateTransport.calls.find((call) => call.method === "PUT" && call.path === "/api/playlists/pl_TARGET");
  assert.equal(update?.headers?.["if-match"], '"8"');

  const partialDir = await testTemp("bundle-partial-");
  await writeBundle(partialDir, [
    { id: "med_SOURCE_A", filename: "a.png", bytes: Uint8Array.from([1]) },
    { id: "med_SOURCE_B", filename: "b.png", bytes: Uint8Array.from([2]) },
  ]);
  const partial = importTransport([], ["med_NEW_A", "med_NEW_B"]);
  const partialRuntime = runtimeForImport([]);
  let signedPuts = 0;
  partialRuntime.signedRawPut = async (request) => {
    signedPuts += 1;
    if (signedPuts === 2) throw new Error("second upload failed");
    if (!(request.body instanceof Uint8Array)) for await (const _chunk of request.body) { /* drain */ }
    return { status: 200 };
  };
  await assert.rejects(
    () => importPlaylistBundle({
      directory: partialDir,
      client: new ApiClient({ transport: partial, token: "token", idempotencyKey: "bundle-base-key" }),
      runtime: partialRuntime,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "bundle_import_partial");
      assert.match(error.problem.detail, /No playlist write was started, and no media was deleted/);
      assert.deepEqual(error.problem.errors, [{ code: "confirmed_media_ready", media_id: "med_NEW_A" }]);
      return true;
    },
  );
  assert.equal(partial.calls.some((call) => call.method === "DELETE"), false);
  assert.equal(partial.calls.some((call) => /^\/api\/playlists/.test(call.path)), false);
  await Promise.all([updateDir, partialDir].map((entry) => rm(entry, { recursive: true, force: true })));
});

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

test("command parser and JSON help expose playlist export/import including update", async () => {
  const parsed = parseArgv(["playlist", "import", "./bundle", "--update", "pl_TARGET", "--expect-rev", "8"]);
  assert.equal(parsed.flags.update, "pl_TARGET");
  assert.equal(parsed.flags["expect-rev"], "8");
  const exportHelp = commandHelp(["playlist", "export"]);
  assert.match(exportHelp.synopsis[0]!, /playlist export \[options\] <id>/);
  assert.equal(exportHelp.options.find((option) => option.name === "--output")?.type, "value");
  const importHelp = commandHelp(["playlist", "import"]);
  assert.match(importHelp.synopsis[0]!, /playlist import \[options\] <directory>/);
  for (const name of ["--name", "--update", "--expect-rev"]) {
    assert.equal(importHelp.options.find((option) => option.name === name)?.type, "value");
  }

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const output = collect(stdout);
  const errors = collect(stderr);
  const runtime: CliRuntime = {
    argv: ["--json", "playlist", "export", "--help"], settings: {}, stdout, stderr, now: () => new Date(), sleep: async () => undefined,
    homedir: () => "/tmp", cwd: () => "/tmp", transport: new FakeTransport(),
    fs: { mkdir, open, rename, rm, chmod, stat, homedir: () => "/tmp", settings: {} },
  };
  assert.equal(await run(runtime), 0);
  stdout.end(); stderr.end();
  const envelope = JSON.parse(await output);
  assert.match(envelope.data.usage, /playlist export/);
  assert.equal(await errors, "");
});


for (const failure of ["headers", "open"] as const) {
  test(`export releases a real download body when ${failure} fails before iteration`, async () => {
    const dir = await testTemp("bundle-cancel-");
    const bytes = Uint8Array.from([1, 2, 3, 4]);
    const transport = exportTransport(bytes);
    let cancelled = false;
    let reads = 0;
    const download = new FetchTransport("https://api.screenrig.ai", undefined, async () => {
      if (failure === "open") {
        const temporary = (await readdir(dir)).find((entry) => entry.startsWith(".export.tmp-"));
        assert.ok(temporary);
        await writeFile(path.join(dir, temporary, "media", `${sha(bytes)}.png`), "collision");
      }
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) { reads += 1; controller.enqueue(bytes); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { headers: {
        "content-type": failure === "headers" ? "video/mp4" : "image/png",
        "content-length": String(bytes.length), etag: `"${sha(bytes)}"`,
      } });
    });
    transport.download = download.download.bind(download);
    try {
      await assert.rejects(exportPlaylistBundle({
        playlistId: "pl_SOURCE", outputDirectory: path.join(dir, "export"),
        client: new ApiClient({ transport }),
      }), failure === "headers" ? /content.type/i : /EEXIST/);
      assert.equal(cancelled, true);
      assert.equal(reads, 0, "rejection must release the response without starting a media read");
      assert.deepEqual(await readdir(dir), [], "temporary export must also be removed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("import can replace a playlist without a revision lookup or header", async () => {
 const dir = await testTemp("bundle-optional-revision-");
 try {
  await writeBundle(dir, [{id: "med_SOURCE", filename: "hero.png", bytes: Uint8Array.from([1, 2])}]);
  const transport = importTransport([]);
  await importPlaylistBundle({directory: dir, client: new ApiClient({transport, token: "token"}), runtime: runtimeForImport([]), updateId: "pl_TARGET"});
  const writes = transport.calls.filter(c => c.method === "PUT" && c.path === "/api/playlists/pl_TARGET");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.headers?.["if-match"], undefined);
  assert.equal(transport.calls.some(c => c.method === "GET" && c.path === "/api/playlists/pl_TARGET"), false);
 } finally { await rm(dir, {recursive: true, force: true}); }
});


test("bundle export resolves dynamic selectors once per catalog and pins filename order", async () => {
  const source = playlist(mediaPrimitive({ by: "tag", tag: "Lobby", order: "filename", one_at_a_time: true }));
  const transport = new FakeTransport().on("POST", "/api/selectors/preview", () => ({ status: 200, headers: {}, body: { candidates: [{ media_id: "med_A", filename: "a.png" }, { media_id: "med_B", filename: "z.png" }] } }));
  const client = new ApiClient({ transport, token: "token" });
  const snapshot = await snapshotBundleSelectors(client, source);
  const normalized = normalizePlaylistForBundle(snapshot);
  assert.deepEqual((normalized.playlist.pages as any[])[0].primitives[0].selector, { by: "ids", media_ids: ["med_A", "med_B"], one_at_a_time: true });
  assert.deepEqual(source.pages[0]!.primitives[0]!.selector, { by: "tag", tag: "Lobby", order: "filename", one_at_a_time: true });
  assert.equal(transport.calls.length, 1);
});

test("bundle export pins a folder selector to the folder's files at export", async () => {
  const transport = new FakeTransport().on("POST", "/api/selectors/preview", () => ({ status: 200, headers: {}, body: { candidates: [{ media_id: "med_A", filename: "a.png" }] } }));
  const snapshot = await snapshotBundleSelectors(new ApiClient({ transport, token: "token" }), playlist(mediaPrimitive({ by: "folder", folder_id: "mfd_Lobby1", order: "filename", one_at_a_time: true })));
  const normalized = normalizePlaylistForBundle(snapshot);
  assert.deepEqual((normalized.playlist.pages as any[])[0].primitives[0].selector, { by: "ids", media_ids: ["med_A"], one_at_a_time: true });
  assert.deepEqual((transport.calls[0]?.body as any)?.selector, { by: "folder", folder_id: "mfd_Lobby1", order: "filename", one_at_a_time: true });
});

test("an untouched 40-image folder export imports into an empty project with every file in slideshow order", async () => {
  const dir = await testTemp("bundle-forty-images-");
  try {
    // Filename order deliberately differs from the media ids and upload order.
    const media = Array.from({ length: 40 }, (_, index) => {
      const bytes = Buffer.from([index, 7, 8, 9]);
      const item = remoteMedia(`med_SOURCE_${String(40 - index).padStart(2, "0")}`, bytes, {
        filename: `photo-${String(index + 1).padStart(2, "0")}.png`,
      });
      return { item, bytes, destinationId: `med_RESTORED_${index}` };
    });
    const source = playlist(mediaPrimitive({ by: "folder", folder_id: "mfd_Photos", order: "filename", one_at_a_time: true }));
    source.pages[0]!.primitives.splice(1);
    source.pages[0]!.advance.after_ms = 2000;
    const transport = new FakeTransport()
      .on("GET", "/api/playlists/pl_SOURCE", () => ({ status: 200, headers: {}, body: source }))
      .on("POST", "/api/selectors/preview", () => ({ status: 200, headers: {}, body: {
        candidates: media.map(({ item }) => ({ media_id: item.id, filename: item.filename })),
      } }));
    transport.on("GET", "/api/media", req => {
      assert.equal(req.query?.ids, media.map(({ item }) => item.id).sort().join(","));
      return listPage(req, media.map(({ item }) => item), media.length);
    });
    for (const { item, bytes } of media) {
      const headers = { "content-type": item.content_type, "content-length": String(bytes.byteLength), etag: `"${item.sha256}"` };
      transport.onDownload("GET", `/api/media/${item.id}/content`, () => ({ status: 200, headers, body: byteStream(bytes) }));
    }
    const directory = path.join(dir, "bundle");
    const exported = await exportPlaylistBundle({ playlistId: source.id, outputDirectory: directory, client: new ApiClient({ transport, token: "token" }) });
    assert.equal(exported.media_count, 40);
    assert.equal(transport.calls.length, 43, "playlist, selector, metadata and one download per file");
    const manifest = JSON.parse(await readFile(path.join(directory, PLAYLIST_BUNDLE_MANIFEST), "utf8")) as PlaylistBundleManifest;
    const bySourceId = new Map(media.map(item => [item.item.id, item]));
    const destinationIds = manifest.media.map(item => bySourceId.get(item.source_id)!.destinationId);
    const destination = importTransport([], destinationIds);
    const uploaded: Uint8Array[] = [];
    const imported = await importPlaylistBundle({ directory, client: new ApiClient({ transport: destination, token: "token" }), runtime: runtimeForImport(uploaded, importClock()) });
    assert.deepEqual(imported.media, { total: 40, reused: 0, uploaded: 40 });
    assert.deepEqual(uploaded, manifest.media.map(item => bySourceId.get(item.source_id)!.bytes));
    const writes = destination.calls.filter(call => call.method === "POST" && call.path === "/api/playlists");
    assert.equal(writes.length, 1);
    const restored = writes[0]!.body as { pages: Array<{ advance: unknown; primitives: Array<{ selector: unknown }> }> };
    assert.equal(restored.pages.length, 1);
    assert.deepEqual(restored.pages[0]!.advance, { mode: "duration", after_ms: 2000 });
    assert.deepEqual(restored.pages[0]!.primitives[0]!.selector, {
      by: "ids", media_ids: media.map(item => item.destinationId), one_at_a_time: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("empty dynamic selectors leave other bundle primitives intact", async () => {
  const transport = new FakeTransport().on("POST", "/api/selectors/preview", () => ({ status: 200, headers: {}, body: { candidates: [] } }));
  const snapshot = await snapshotBundleSelectors(new ApiClient({ transport, token: "token" }), playlist(mediaPrimitive({ by: "all", one_at_a_time: true })));
  const normalized = normalizePlaylistForBundle(snapshot);
  assert.deepEqual(normalized.mediaIds, []);
  assert.equal((normalized.playlist.pages as any[])[0].primitives.length, 1);
});

test("bundle export refuses a tag selector with a screen token and names the page and primitive", async () => {
  for (const selector of [
    { by: "tag", tag: "Store{screen.field.store_no}", order: "filename", one_at_a_time: true },
    { by: "tag", tag: "{screen.id}", order: "filename", one_at_a_time: true },
    { by: "tag", tags: { all: ["Lobby", "Region{screen.field.region}"] }, order: "filename", one_at_a_time: true },
  ]) {
    const transport = new FakeTransport().on("POST", "/api/selectors/preview", () => ({ status: 200, headers: {}, body: { candidates: [] } }));
    await assert.rejects(
      () => snapshotBundleSelectors(new ApiClient({ transport, token: "token" }), playlist(mediaPrimitive(selector))),
      (error: unknown) => {
        const detail = String((error as { problem?: { detail?: string } }).problem?.detail ?? error);
        assert.match(detail, /page page, image primitive hero/);
        assert.match(detail, /Replace the token with a concrete tag/);
        return true;
      },
    );
    assert.equal(transport.calls.length, 0, "nothing is previewed for a selector that cannot be frozen");
  }
});

test("an iframe address with screen tokens survives export and import as written, braces and all", async () => {
  const dir = await testTemp("bundle-iframe-tokens-");
  const output = path.join(dir, "export");
  const bytes = Uint8Array.from([7, 8, 9]);
  const src = "https://Maps.example.com/{screen.id}/map?kiosk={screen.field.kiosk_id}&where={screen.location.name}#at={screen.location.lat}";
  const fallback_src = "https://status.example.com/{screen.name}";
  const source = iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_SOURCE" })), { src, fallback_src, reload_s: 120 });
  const client = new ApiClient({ transport: exportTransport(bytes, { playlist: source }), token: "token" });
  await exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: output, client });
  const exported = JSON.parse(await readFile(path.join(output, PLAYLIST_BUNDLE_PLAYLIST), "utf8"));
  const web = exported.pages[0].primitives.find((primitive: any) => primitive.primitive === "iframe");
  assert.equal(web.src, src, "the template is exported verbatim");
  assert.equal(web.fallback_src, fallback_src);

  const transport = importTransport([remoteMedia("med_SOURCE", bytes)]);
  await importPlaylistBundle({
    directory: output,
    client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-iframe-token-key" }),
    runtime: runtimeForImport([]),
  });
  const create = transport.calls.find((call) => call.method === "POST" && call.path === "/api/playlists")!;
  const sent = (create.body as any).pages[0].primitives.find((primitive: any) => primitive.primitive === "iframe");
  assert.equal(sent.src, src, "the template is imported verbatim");
  assert.equal(sent.fallback_src, fallback_src);
  await rm(dir, { recursive: true, force: true });
});

test("a bundle whose iframe address carries a token in its host is refused before any write", async () => {
  const dir = await testTemp("bundle-iframe-host-token-");
  const output = path.join(dir, "export");
  const bytes = Uint8Array.from([7, 8, 9]);
  const source = iframeWithFields(playlist(mediaPrimitive({ by: "id", media_id: "med_SOURCE" })), { src: "https://example.com/{screen.id}" });
  await exportPlaylistBundle({ playlistId: "pl_SOURCE", outputDirectory: output, client: new ApiClient({ transport: exportTransport(bytes, { playlist: source }), token: "token" }) });
  const file = path.join(output, PLAYLIST_BUNDLE_PLAYLIST);
  const document = JSON.parse(await readFile(file, "utf8"));
  document.pages[0].primitives.find((primitive: any) => primitive.primitive === "iframe").src = "https://{screen.id}.example.com/";
  await writeFile(file, JSON.stringify(document));
  const transport = importTransport([remoteMedia("med_SOURCE", bytes)]);
  await assert.rejects(
    importPlaylistBundle({ directory: output, client: new ApiClient({ transport, token: "token", idempotencyKey: "bundle-host-token-key" }), runtime: runtimeForImport([]) }),
    (error: unknown) => error instanceof CliError && error.problem.detail.includes("only in the path, query or fragment"),
  );
  assert.equal(transport.calls.some((call) => call.method === "POST" && call.path === "/api/playlists"), false);
  await rm(dir, { recursive: true, force: true });
});

test("export batches metadata in bounded project and Library lists before downloading each digest once", async t => {
  const dir = await testTemp("bundle-grouped-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ids = Array.from({ length: 111 }, (_, i) => `med_${String(i).padStart(32, "0")}`);
  const bytes = Buffer.from([1, 2, 3]);
  const source = playlist(mediaPrimitive({ by: "ids", media_ids: [...ids].reverse(), one_at_a_time: true }));
  const headers = { "content-type": "image/png", "content-length": String(bytes.length), etag: `"${sha(bytes)}"` };
  const project = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
  const transport = new FakeTransport()
    .on("GET", "/api/playlists/pl_SOURCE", () => ({ status: 200, headers: {}, body: source }))
    .on("GET", "/api/media", req => {
      const library = req.query?.library === "true";
      assert.equal(req.query?.project, project);
      assert.equal(req.query?.ids, (library ? ids.slice(1, 3) : ids.slice(0, 110)).join(","));
      const items = ids.slice(0, 110).filter((_, i) => (i === 1 || i === 2) === library).reverse();
      return listPage(req, items.map(id => remoteMedia(id, bytes, { library })), 60);
    })
    .on("GET", "/api/media/" + ids[110], () => ({ status: 200, headers: {}, body: remoteMedia(ids[110]!, bytes) }))
    .onDownload("GET", "/api/media/" + ids[0] + "/content", () => ({ status: 200, headers, body: byteStream(bytes) }));
  const client = new ApiClient({ transport, projectId: project, token: fakeSessionJwt({ exp: 4_000_000_000, projects: { [project]: [] } }) });
  const outputDirectory = path.join(dir, "bundle");
  const result = await exportPlaylistBundle({ client, playlistId: source.id, outputDirectory });
  assert.equal(result.media_count, ids.length);
  assert.deepEqual(transport.calls.map(req => req.method), ["GET", "GET", "GET", "GET", "GET", "GET"]);
  const manifest: PlaylistBundleManifest = JSON.parse(await readFile(path.join(outputDirectory, PLAYLIST_BUNDLE_MANIFEST), "utf8"));
  assert.deepEqual(manifest.media.map(row => row.source_id), ids);
  assert.deepEqual(await readdir(path.join(outputDirectory, "media")), [sha(bytes) + ".png"]);
});

test("export keeps global reads for ambiguous grants and fails before any bytes for a missing or corrupt row", async t => {
  const dir = await testTemp("bundle-metadata-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from([4]);
  const source = playlist(mediaPrimitive({ by: "ids", media_ids: ["med_B", "med_A"], one_at_a_time: true }));
  const a = remoteMedia("med_A", bytes), b = remoteMedia("med_B", bytes, { sha256: "broken" });
  for (const variant of ["ambiguous", "missing", "invalid"]) {
    const transport = new FakeTransport()
      .on("GET", "/api/playlists/pl_SOURCE", () => ({ status: 200, headers: {}, body: source }))
      .on("GET", "/api/media", req => listPage(req, variant === "missing" ? [a] : [b, a], 2))
      .on("GET", "/api/media/med_A", () => ({ status: 200, headers: {}, body: a }))
      .on("GET", "/api/media/med_B", () => ({ status: 403, headers: {}, body: { status: 403, title: "Forbidden", code: "forbidden" } }));
    const token = variant === "ambiguous" ? fakeSessionJwt({ exp: 4_000_000_000, projects: { prj_A: [], prj_B: [] } }) : undefined;
    const client = new ApiClient({ transport, projectId: "prj_A", token });
    await assert.rejects(() => exportPlaylistBundle({ client, playlistId: source.id, outputDirectory: path.join(dir, variant) }),
      (error: CliError) => variant === "invalid" ? /invalid SHA-256/.test(error.problem.detail) : error.problem.status === 403);
    assert.deepEqual(transport.calls.slice(1).map(req => req.path),
      variant === "ambiguous" ? ["/api/media/med_A", "/api/media/med_B"] : variant === "missing" ? ["/api/media", "/api/media/med_B"] : ["/api/media"]);
  }
  assert.deepEqual(await readdir(dir), []);
});

test("export retries only the refused read once, within timeout, and never keeps a partial tree", async t => {
  const dir = await testTemp("bundle-read-retry-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const variant of ["recover", "twice", "timeout", "hourly", "cancel"]) {
    const clock = importClock();
    if (variant === "cancel") clock.sleep = async () => { throw new Error("cancelled"); };
    const transport = exportTransport(Buffer.from([1, 2, 3]));
    const request = transport.request.bind(transport), download = transport.download.bind(transport);
    let details = 0, gets = 0;
    transport.request = async req => req.path === "/api/media/med_SOURCE" && ++details === 1 && variant === "recover" ? rateLimitResponse(1) : request(req);
    transport.download = async req => {
      if (++gets === 2 && variant === "recover") return download(req);
      const refusal = rateLimitResponse(variant === "hourly" ? 3600 : gets + 1);
      return { status: refusal.status, headers: refusal.headers, problem: refusal.body };
    };
    const runExport = () => exportPlaylistBundle({ client: new ApiClient({ transport }), playlistId: "pl_SOURCE",
      outputDirectory: path.join(dir, variant), runtime: clock, timeoutMs: variant === "timeout" ? 1500 : undefined });
    if (variant === "recover") {
      await runExport();
      assert.equal(details, 2);
      assert.deepEqual(clock.sleeps, [1000, 2000]);
    } else {
      await assert.rejects(runExport, (error: CliError) => variant === "cancel" ? error.message === "cancelled"
        : error.problem.retry_after_seconds === (variant === "hourly" ? 3600 : variant === "twice" ? 3 : 2));
      assert.equal(details, 1);
      assert.deepEqual(clock.sleeps, variant === "twice" ? [2000] : []);
    }
    assert.equal(gets, ["recover", "twice"].includes(variant) ? 2 : 1);
  }
  assert.deepEqual(await readdir(dir), ["recover"]);
});

function withImportLimits(transport: FakeTransport, limits: (path: string) => string) {
  const request = transport.request.bind(transport);
  transport.request = async req => {
    const response = await request(req);
    const value = limits(req.path);
    if (value) response.headers["RateLimit"] = value;
    return response;
  };
  return transport;
}

test("import uses disclosed capacity beyond twenty uploads and falls back on missing or malformed counters", async t => {
  const dir = await testTemp("bundle-capacity-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeBundle(dir, bundleSources(21));
  for (const admission of ['"media-upload-admission";r=99;t=60', '"media-upload-admission";r=99;t=999999', '']) {
    const clock = importClock();
    const signed: Uint8Array[] = [];
    const transport = withImportLimits(importTransport([]), path => {
      const org = '"api-request-org-minute";r=10;t=31, "api-request-org";r=100;t=3500';
      return path === "/api/media/uploads" && admission ? org + ", " + admission : org;
    });
    const result = await importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }), runtime: runtimeForImport(signed, clock) });
    assert.equal(result.media.uploaded, 21);
    assert.equal(signed.length, 21);
    assert.deepEqual(clock.sleeps, admission.endsWith("t=60") ? [] : [60_000]);
    assert.equal(transport.calls.filter(req => req.method === "POST").length, 43);
  }
});

test("import reserves organization capacity and waits on the latest binding window for each phase", async t => {
  const dir = await testTemp("bundle-windows-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeBundle(dir, bundleSources(2));
  const clock = importClock(), signed: Uint8Array[] = [];
  const transport = withImportLimits(importTransport([]), path => {
    if (path === "/api/media") return '"api-request-org-minute";r=2;t=6, "api-request-org";r=2;t=120';
    if (path === "/api/media/uploads") {
      if (signed.length === 0) return '"media-upload-admission";r=0;t=25, "api-request-org-minute";r=8;t=30';
      return '"media-upload-admission";r=0;t=51, "api-request-org-minute";r=0;t=9';
    }
    if (path.endsWith("/upload_0/commit")) return '"api-request-org-minute";r=2;t=20';
    if (path.endsWith("/upload_1/commit")) return '"api-request-org";r=0;t=11';
    return "";
  });
  const result = await importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }), runtime: runtimeForImport(signed, clock) });
  assert.deepEqual(clock.sleeps, [120_000, 25_000, 9000, 11_000]);
  assert.equal(result.media.uploaded, 2);
  assert.equal(signed.length, 2);
  assert.equal(transport.calls.filter(req => req.method === "POST").length, 5);
});

test("import stops before a wait longer than --timeout and preserves a refused declaration's real 429", async t => {
  const dir = await testTemp("bundle-limit-timeout-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeBundle(dir, bundleSources(1));
  for (const refused of [false, true]) {
    const clock = importClock(), signed: Uint8Array[] = [];
    const transport = refused ? importTransport([], [], { declarationResponse: () => rateLimitResponse(32) })
      : withImportLimits(importTransport([]), () => '"api-request-org-minute";r=2;t=32');
    await assert.rejects(() => importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }),
      runtime: runtimeForImport(signed, clock), timeoutMs: 5000 }), (err: CliError) => refused
      ? err.problem.status === 429 && err.problem.retry_after_seconds === 32
      : err.problem.code === "timeout" && !err.problem.request_id);
    assert.deepEqual(clock.sleeps, []);
    assert.equal(transport.calls.filter(req => req.method === "POST").length, refused ? 1 : 0);
    assert.equal(signed.length, 0);
  }
});

test("a refused media commit is never replayed after a successful upload", async t => {
  const dir = await testTemp("bundle-commit-refusal-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeBundle(dir, bundleSources(2));
  const clock = importClock(), signed: Uint8Array[] = [];
  const transport = importTransport([]);
  const request = transport.request.bind(transport);
  let commits = 0;
  transport.request = async req => req.path.endsWith("/commit") && ++commits === 2 ? rateLimitResponse(18) : request(req);
  await assert.rejects(() => importPlaylistBundle({ directory: dir, client: new ApiClient({ transport }),
    runtime: runtimeForImport(signed, clock) }), (err: CliError) => {
    assert.equal(err.problem.retry_after_seconds, 18);
    assert.deepEqual(err.problem.errors, [{ code: "confirmed_media_ready", media_id: "med_UPLOADED_0" }]);
    assert.match(err.problem.detail, /No playlist write was started/);
    return true;
  });
  assert.deepEqual(clock.sleeps, []);
  assert.equal(commits, 2);
  assert.equal(signed.length, 2);
  assert.equal(transport.calls.some(req => req.path === "/api/playlists"), false);
});

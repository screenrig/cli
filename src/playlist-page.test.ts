import assert from "node:assert/strict";
import type { HostSettings } from "./host-settings.js";
import type { ReviewProposer } from "./adapters/protocol.js";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { ExitCode } from "./exit-codes.js";
import { run } from "./main.js";
import { processRuntime } from "./runtime.js";
import { buildMediaPage, civilTime, formatCanvas, newPageId, pageCanvas, replaceMedia, screenRule, visibilityOf, withoutDates } from "./playlist-page.js";
import { stingerLogo } from "./playlist-write-validation.js";
import { normalizeProblem } from "./problems.js";
import { FakeTransport, fakeSessionJwt } from "./transport/fake.js";
import { testTemp } from "./test-temp.js";

const PLAYLIST = "pl_AAAAAAAAAAAAAAAAAAAAAAAA";
const IMAGE = "med_AAAAAAAAAAAAAAAAAAAAAAAA";
const VIDEO = "med_BBBBBBBBBBBBBBBBBBBBBBBB";
const FOLDER = "mfd_AAAAAAAAAAAAAAAAAAAAAAAA";

const storedImagePage = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "up-ab12cd34",
  canvas: { width: 3840, height: 2160, background: "#112233FF" },
  transition: { type: "dip", duration_ms: 300 },
  advance: { mode: "duration", after_ms: 7000 },
  primitives: [{
    id: "media", primitive: "image", selector: { by: "id", media_id: IMAGE, one_at_a_time: false }, controller: false,
    rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "cover",
    resolved_media: [{ media_id: IMAGE, intrinsic_size: { width: 1920, height: 1080 } }],
  }],
  comments: { note: "kept by the agent" },
  ...extra,
});

const playlistBody = (pages: unknown[] = [storedImagePage()], extra: Record<string, unknown> = {}) => ({ id: PLAYLIST, name: "Lobby", revision: 7, pages, ...extra });

test("a media page is one full-canvas primitive on the playlist's canvas, dated by its own visibility", () => {
  const playlist = playlistBody();
  const image = buildMediaPage({ id: "up-aaaaaaaa", mediaId: IMAGE, kind: "image", fit: "contain", seconds: 10, playlist, from: "2026-12-01T00:00", until: "2026-12-25T00:00" });
  assert.deepEqual(image, {
    id: "up-aaaaaaaa",
    canvas: { width: 3840, height: 2160, background: "#112233FF" },
    transition: { type: "dip", duration_ms: 300 },
    advance: { mode: "duration", after_ms: 10000 },
    primitives: [{ id: "media", primitive: "image", selector: { by: "id", media_id: IMAGE }, rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "contain" }],
    visibility: { enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" },
  });
  const video = buildMediaPage({ id: "up-bbbbbbbb", mediaId: VIDEO, kind: "video", fit: "cover", seconds: 99, playlist });
  assert.deepEqual(video.advance, { mode: "media_end" });
  assert.deepEqual(video.primitives, [{ id: "media", primitive: "video", selector: { by: "id", media_id: VIDEO }, rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "cover", muted: true }]);
  assert.equal("visibility" in video, false, "no dates, always shown");
});

const storedVideoPage = (primitive: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> => storedImagePage({
  advance: { mode: "media_end" },
  primitives: [{
    id: "media", primitive: "video", selector: { by: "id", media_id: VIDEO, one_at_a_time: false }, controller: false, muted: true, loop: false,
    rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "contain",
    resolved_media: [{ media_id: VIDEO, intrinsic_size: { width: 1920, height: 1080 } }], ...primitive,
  }],
  ...extra,
});
const firstPrimitive = (page: Record<string, unknown>) => (page.primitives as Record<string, unknown>[])[0]!;

test("a video page is silent unless it is built with sound; an image has no sound to give", () => {
  const playlist = playlistBody();
  const loud = buildMediaPage({ id: "up-dddddddd", mediaId: VIDEO, kind: "video", fit: "contain", seconds: 10, playlist, sound: true });
  assert.deepEqual(loud.primitives, [{ id: "media", primitive: "video", selector: { by: "id", media_id: VIDEO }, rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "contain", muted: false }]);
  assert.equal(firstPrimitive(buildMediaPage({ id: "up-eeeeeeee", mediaId: VIDEO, kind: "video", fit: "contain", seconds: 10, playlist, sound: false })).muted, true);
  assert.throws(() => buildMediaPage({ id: "up-ffffffff", mediaId: IMAGE, kind: "image", fit: "contain", seconds: 10, playlist, sound: true }), /plays a video's audio; this media is an image/);
});

test("replacing with sound unmutes the stored video, keeps a stored unmuted video, and refuses an image or a cued page", () => {
  const playlist = playlistBody();
  const alone = replaceMedia({ stored: storedVideoPage(), sound: true, playlist, always: false });
  assert.equal(firstPrimitive(alone).muted, false);
  assert.equal(firstPrimitive(alone).loop, false, "the rest of the stored primitive stays");
  assert.deepEqual(alone.advance, { mode: "media_end" });
  assert.equal(firstPrimitive(replaceMedia({ stored: storedVideoPage(), mediaId: "med_CCCCCCCCCCCCCCCCCCCCCCCC", kind: "video", sound: true, playlist, always: false })).muted, false, "a swapped video gets the sound");
  // Without --sound a swap keeps what the page had, and a page that was rebuilt from an image is silent.
  const kept = replaceMedia({ stored: storedVideoPage({ muted: false }), mediaId: "med_CCCCCCCCCCCCCCCCCCCCCCCC", kind: "video", playlist, always: false });
  assert.equal(firstPrimitive(kept).muted, false);
  assert.equal(firstPrimitive(replaceMedia({ stored: storedImagePage(), mediaId: VIDEO, kind: "video", playlist, always: false })).muted, true);
  assert.equal(firstPrimitive(replaceMedia({ stored: storedImagePage(), mediaId: VIDEO, kind: "video", sound: true, playlist, always: false })).muted, false);
  assert.throws(() => replaceMedia({ stored: storedImagePage(), sound: true, playlist, always: false }), /plays a video's audio; page up-ab12cd34 shows an image/);
  assert.throws(() => replaceMedia({ stored: storedImagePage(), mediaId: IMAGE, kind: "image", sound: true, playlist, always: false }), /plays a video's audio; page up-ab12cd34 shows an image/);
  assert.throws(
    () => replaceMedia({ stored: storedVideoPage({}, { audio_cue: { track: "intro" } }), sound: true, playlist, always: false }),
    (error: { problem?: { code?: string; detail?: string } }) => error.problem?.code === "usage_error" && /a page with sound cannot cue the soundtrack/.test(error.problem.detail ?? ""),
  );
  assert.equal(firstPrimitive(replaceMedia({ stored: storedVideoPage({}, { audio_cue: { track: "intro" } }), until: "2027-01-01T00:00", playlist, always: false })).muted, true, "a cued silent page changes as before");
});

test("the canvas is the format's, else the first ordinary page's, else 1920 x 1080 on black", () => {
  const wall = { displays: 2, arrangement: "row", orientation: "landscape" };
  assert.deepEqual(formatCanvas(wall), { width: 3840, height: 1080 });
  assert.deepEqual(formatCanvas({ displays: 3, arrangement: "column", orientation: "portrait" }), { width: 1080, height: 5760 });
  // A grid is its columns wide and displays / columns high; a grid that cannot be laid out has no canvas.
  assert.deepEqual(formatCanvas({ displays: 12, arrangement: "grid", orientation: "landscape", columns: 4 }), { width: 7680, height: 3240 });
  assert.deepEqual(formatCanvas({ displays: 6, arrangement: "grid", orientation: "portrait", columns: 2 }), { width: 2160, height: 5760 });
  assert.equal(formatCanvas({ displays: 12, arrangement: "grid", orientation: "landscape" }), undefined);
  assert.equal(formatCanvas({ displays: 12, arrangement: "grid", orientation: "landscape", columns: 5 }), undefined);
  assert.deepEqual(pageCanvas(playlistBody([storedImagePage()], { format: wall })), { width: 3840, height: 1080, background: "#112233FF" });
  assert.deepEqual(pageCanvas(playlistBody([{ id: "slot", type: "adslot" }, storedImagePage({ canvas: { width: 1280, height: 720, background: "#000000FF" } })])), { width: 1280, height: 720, background: "#000000FF" });
  assert.deepEqual(pageCanvas(playlistBody([])), { width: 1920, height: 1080, background: "#000000FF" });
  assert.deepEqual(buildMediaPage({ id: "up-cccccccc", mediaId: IMAGE, kind: "image", fit: "contain", seconds: 5, playlist: playlistBody([]) }).transition, { type: "crossfade", duration_ms: 600 });
});

test("page ids are up- and eight characters of a-z and 0-9", () => {
  for (let index = 0; index < 50; index += 1) assert.match(newPageId(), /^up-[a-z0-9]{8}$/);
  assert.equal(newPageId(() => Uint8Array.from([0, 1, 2, 3, 4, 5, 35, 36])), "up-abcdef9a");
  assert.notEqual(newPageId(), newPageId());
});

test("dates: a date alone starts at 00:00 and ends after that whole day, in civil time", () => {
  assert.equal(civilTime("2026-12-01", "from", "--from"), "2026-12-01T00:00");
  assert.equal(civilTime("2026-12-24", "until", "--until"), "2026-12-25T00:00");
  assert.equal(civilTime("2026-12-31", "until", "--until"), "2027-01-01T00:00");
  assert.equal(civilTime("2028-02-28", "until", "--until"), "2028-02-29T00:00");
  assert.equal(civilTime("2026-12-24T17:30", "until", "--until"), "2026-12-24T17:30", "a time is kept as given");
  for (const bad of ["12/24/2026", "2026-13-01", "2026-02-30", "2026-12-24T24:00", "2026-12-24T10:60", "tomorrow", ""]) {
    assert.throws(() => civilTime(bad, "from", "--from"), (error: { problem?: { code?: string } }) => error.problem?.code === "usage_error", bad);
  }
});

test("a date flag changes its bound alone and an undated page has no visibility", () => {
  assert.equal(visibilityOf(undefined, undefined, undefined), undefined);
  assert.deepEqual(visibilityOf(undefined, "2026-12-01T00:00", undefined), { enabled: true, from: "2026-12-01T00:00" });
  assert.deepEqual(visibilityOf({ enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" }, undefined, "2026-12-31T00:00"), { enabled: true, from: "2026-12-01T00:00", until: "2026-12-31T00:00" });
  assert.deepEqual(visibilityOf({ enabled: true, windows: [{ days: ["mon"] }] }, "2026-12-01T00:00", undefined), { enabled: true, windows: [{ days: ["mon"] }], from: "2026-12-01T00:00" });
});

test("replacing media keeps everything else, dates included, and rebuilds across kinds", () => {
  const stored = storedImagePage({ visibility: { enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" } });
  const same = replaceMedia({ stored, mediaId: "med_CCCCCCCCCCCCCCCCCCCCCCCC", kind: "image", playlist: playlistBody([stored]), always: false });
  assert.equal("comments" in same, false, "a page's comments are not authored");
  assert.equal("resolved_media" in (same.primitives as Record<string, unknown>[])[0]!, false, "what the server resolved is not sent back");
  assert.deepEqual((same.primitives as Record<string, unknown>[])[0]!.selector, { by: "id", media_id: "med_CCCCCCCCCCCCCCCCCCCCCCCC" });
  assert.equal((same.primitives as Record<string, unknown>[])[0]!.content_fit, "cover", "the stored fit stays");
  assert.deepEqual(same.advance, { mode: "duration", after_ms: 7000 });
  assert.deepEqual(same.canvas, stored.canvas);
  assert.deepEqual(same.visibility, stored.visibility, "the dates stay");

  const longer = replaceMedia({ stored, mediaId: IMAGE, kind: "image", seconds: 20, fit: "contain", playlist: playlistBody([stored]), always: false });
  assert.deepEqual(longer.advance, { mode: "duration", after_ms: 20000 });
  assert.equal((longer.primitives as Record<string, unknown>[])[0]!.content_fit, "contain");

  const moved = replaceMedia({ stored, mediaId: IMAGE, kind: "image", until: "2027-01-01T00:00", playlist: playlistBody([stored]), always: false });
  assert.deepEqual(moved.visibility, { enabled: true, from: "2026-12-01T00:00", until: "2027-01-01T00:00" });
  const always = replaceMedia({ stored, mediaId: IMAGE, kind: "image", playlist: playlistBody([stored]), always: true });
  assert.equal("visibility" in always, false, "--always removes the dates");
  const datesOnly = replaceMedia({ stored, until: "2027-02-01T00:00", playlist: playlistBody([stored]), always: false });
  assert.deepEqual((datesOnly.primitives as Record<string, unknown>[])[0]!.selector, { by: "id", media_id: IMAGE, one_at_a_time: false }, "the media stays");

  const video = replaceMedia({ stored, mediaId: VIDEO, kind: "video", playlist: playlistBody([stored]), always: false });
  assert.deepEqual(video.advance, { mode: "media_end" });
  assert.deepEqual((video.primitives as Record<string, unknown>[])[0], { id: "media", primitive: "video", selector: { by: "id", media_id: VIDEO }, rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "contain", muted: true });
  assert.deepEqual(video.visibility, stored.visibility, "an image for a video keeps the dates");
  assert.equal(video.id, "up-ab12cd34");

  assert.throws(() => replaceMedia({ stored: storedImagePage({ primitives: [{ id: "a" }, { id: "b" }] }), mediaId: IMAGE, kind: "image", playlist: playlistBody(), always: false }),
    (error: { problem?: { code?: string } }) => error.problem?.code === "usage_error");
});

async function cli(t: TestContext, transport: FakeTransport, settings: HostSettings = {}, token = "test-token") {
  const directory = await testTemp("playlist-page-cli-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = path.join(directory, "config.json");
  await writeFile(config, JSON.stringify({ api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens",
    organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token }), { mode: 0o600 });
  return Object.assign(async (argv: string[], input = "") => {
    let output = "";
    const code = await run({ ...processRuntime(), argv: ["--config", config, ...argv], cwd: () => directory, settings, transport,
      stdin: Readable.from([input]), isStdinTty: () => false,
      stdout: new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } }),
      stderr: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    });
    return { code, output };
  }, { directory });
}

const media = (primitive: string) => ({ status: 200, headers: {}, body: { id: IMAGE, primitive } });
const playlistAnswer = (revision = 8) => ({ status: 200, headers: { etag: `"${revision}"` }, body: playlistBody([], { revision }) });

test("playlist page add --media builds the page, dates it, and sends it with the place and the guards", async (t) => {
  const writes: { body: unknown; headers: Record<string, string | undefined> }[] = [];
  const transport = new FakeTransport()
    .on("GET", `/api/media/${IMAGE}`, () => media("image"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody() }))
    .on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { writes.push({ body: request.body, headers: request.headers ?? {} }); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const answer = await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE, "--from", "2026-12-01", "--until", "2026-12-24", "--seconds", "12",
    "--fit", "cover", "--before", "welcome", "--page-id", "december", "--expect-rev", "7", "--note", "Winter menu"]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  assert.equal(writes.length, 1);
  const { body, headers } = writes[0]!;
  assert.deepEqual(body, { before: "welcome", page: {
    id: "december", canvas: { width: 3840, height: 2160, background: "#112233FF" }, transition: { type: "dip", duration_ms: 300 },
    advance: { mode: "duration", after_ms: 12000 },
    primitives: [{ id: "media", primitive: "image", selector: { by: "id", media_id: IMAGE }, rect: { x: 0, y: 0, width: 3840, height: 2160 }, layer: 0, content_fit: "cover" }],
    visibility: { enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" },
  } });
  assert.equal(headers["if-match"], '"7"');
  assert.equal(headers["screenrig-review-note"], "Winter%20menu");
  assert.ok(headers["idempotency-key"]);
  assert.equal(JSON.parse(answer.output).data.revision, 8);
});

test("playlist page add --media --sound builds a video with sound; an image or a page file refuses it before any write", async (t) => {
  const writes: { page: Record<string, unknown> }[] = [];
  const transport = new FakeTransport()
    .on("GET", `/api/media/${VIDEO}`, () => ({ status: 200, headers: {}, body: { id: VIDEO, primitive: "video" } }))
    .on("GET", `/api/media/${IMAGE}`, () => media("image"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([]) }))
    .on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { writes.push(request.body as never); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const loud = await invoke(["playlist", "page", "add", PLAYLIST, "--media", VIDEO, "--sound"]);
  assert.equal(loud.code, ExitCode.Success, loud.output);
  assert.equal(firstPrimitive(writes[0]!.page).muted, false);
  const silent = await invoke(["playlist", "page", "add", PLAYLIST, "--media", VIDEO]);
  assert.equal(silent.code, ExitCode.Success, silent.output);
  assert.equal(firstPrimitive(writes[1]!.page).muted, true);
  const image = await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE, "--sound"]);
  assert.equal(image.code, ExitCode.Usage, image.output);
  assert.match(JSON.parse(image.output).error.detail, /plays a video's audio; this media is an image/);
  const file = await invoke(["playlist", "page", "add", PLAYLIST, "--file", "-", "--sound"], "{}");
  assert.equal(file.code, ExitCode.Usage, file.output);
  assert.match(JSON.parse(file.output).error.detail, /--seconds, --fit and --sound shape a page built from --media/);
  assert.equal(writes.length, 2);
});

test("playlist page replace --sound alone gives the stored video page its audio and holds the write to the revision it read", async (t) => {
  const writes: { body: Record<string, unknown>; headers: Record<string, string | undefined> }[] = [];
  const stored = storedVideoPage();
  const transport = new FakeTransport()
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([stored, storedImagePage({ id: "picture" })]) }))
    .on("PUT", /^\/api\/playlists\/pl_[A-Za-z]+\/pages\/[^/]+$/, (request) => { writes.push({ body: request.body as never, headers: request.headers ?? {} }); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const loud = await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--sound"]);
  assert.equal(loud.code, ExitCode.Success, loud.output);
  assert.equal(firstPrimitive(writes[0]!.body).muted, false);
  assert.equal(writes[0]!.headers["if-match"], '"7"');
  const image = await invoke(["playlist", "page", "replace", PLAYLIST, "picture", "--sound"]);
  assert.equal(image.code, ExitCode.Usage, image.output);
  assert.equal(writes.length, 1, "a refused change sends nothing");
});

test("playlist page add --media without options takes a generated id, the end of the loop and no dates", async (t) => {
  const writes: { page: Record<string, unknown>; before?: string }[] = [];
  const transport = new FakeTransport()
    .on("GET", `/api/media/${VIDEO}`, () => media("video"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([]) }))
    .on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { writes.push(request.body as never); return playlistAnswer(); });
  const answer = await (await cli(t, transport))(["playlist", "page", "add", PLAYLIST, "--media", VIDEO]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  const page = writes[0]!.page;
  assert.match(String(page.id), /^up-[a-z0-9]{8}$/);
  assert.equal("before" in writes[0]!, false);
  assert.deepEqual(page.advance, { mode: "media_end" });
  assert.equal("visibility" in page, false);
  assert.deepEqual(page.canvas, { width: 1920, height: 1080, background: "#000000FF" });
});

test("playlist page add --file sends the page as written and dates it only when asked", async (t) => {
  const bodies: unknown[] = [];
  const transport = new FakeTransport().on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { bodies.push(request.body); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const page = { id: "custom", canvas: { width: 1920, height: 1080, background: "#000000FF" }, transition: { type: "crossfade", duration_ms: 600 }, advance: { mode: "duration", after_ms: 5000 }, primitives: [] };
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--file", "-"], JSON.stringify(page))).code, ExitCode.Success);
  assert.deepEqual(bodies[0], { page });
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--file", "-", "--until", "2026-12-24", "--page-id", "renamed"], JSON.stringify(page))).code, ExitCode.Success);
  assert.deepEqual(bodies[1], { page: { ...page, id: "renamed", visibility: { enabled: true, until: "2026-12-25T00:00" } } });
});

test("playlist page replace --media reads the page and holds the write to the revision it read", async (t) => {
  const writes: { body: Record<string, unknown>; headers: Record<string, string | undefined> }[] = [];
  const stored = storedImagePage({ visibility: { enabled: true, from: "2026-12-01T00:00" } });
  const transport = new FakeTransport()
    .on("GET", `/api/media/${VIDEO}`, () => media("video"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([stored]) }))
    .on("PUT", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, (request) => { writes.push({ body: request.body as never, headers: request.headers ?? {} }); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const answer = await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--media", VIDEO, "--until", "2026-12-31"]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  const { body, headers } = writes[0]!;
  assert.equal(headers["if-match"], '"7"', "the revision the stored page was read at");
  assert.equal(body.id, "up-ab12cd34");
  assert.deepEqual(body.advance, { mode: "media_end" });
  assert.deepEqual(body.visibility, { enabled: true, from: "2026-12-01T00:00", until: "2027-01-01T00:00" });
  // An explicit --expect-rev wins.
  await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--media", VIDEO, "--expect-rev", "5"]);
  assert.equal(writes[1]!.headers["if-match"], '"5"');
  // --always drops the dates; dates alone change nothing else.
  await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--always"]);
  assert.equal("visibility" in writes[2]!.body, false);
  assert.deepEqual((writes[2]!.body.primitives as { selector: unknown }[])[0]!.selector, { by: "id", media_id: IMAGE, one_at_a_time: false });
  // A page the playlist does not hold is refused before the write.
  const missing = await invoke(["playlist", "page", "replace", PLAYLIST, "nowhere", "--media", VIDEO]);
  assert.equal(missing.code, ExitCode.Usage, missing.output);
  assert.equal(writes.length, 3);
});

const CLIENT = "scl_AAAAAAAAAAAAAAAAAAAAAAAA";
const AGENT = "agt_AAAAAAAAAAAAAAAAAAAAAAAA";
const PROJECT = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
const REPLACEMENT = "med_CCCCCCCCCCCCCCCCCCCCCCCC";
const supplier: ReviewProposer = { kind: "client", client_id: CLIENT };
const proposerToken = (client = true) => fakeSessionJwt({
  exp: Math.floor(Date.now() / 1000) + 3600, scope: "access:propose content playlists",
  ...(client ? { sub: `client:${CLIENT}`, client_id: CLIENT, prj: PROJECT } : { sub: AGENT, projects: { [PROJECT]: ["access:propose", "content", "playlists"] } }),
});
const pageReview = (page: Record<string, unknown>, proposer = supplier, op = "replace") => ({
  id: "rvw_TEST", state: "pending", kind: "playlist_change", proposer,
  subject: { type: "playlist", id: PLAYLIST, name: "Lobby" }, url: "https://screenrig.ai/dashboard/reviews/rvw_TEST",
  playlist_change: { operation: "update", base_revision: 7, proposed: {
    name: "Lobby", pages: [page], page_edits: [{ op, page_id: page.id, page }],
  } },
});

for (const client of [true, false]) {
  test(`successive ${client ? "supplier" : "multi-project agent"} page edits keep pending artwork and dates`, async (t) => {
    const proposer: ReviewProposer = client ? supplier : { kind: "agent", agent_id: AGENT };
    let review: unknown;
    const writes: Record<string, unknown>[] = [];
    const transport = new FakeTransport()
      .on("GET", `/api/media/${REPLACEMENT}`, () => media("image"))
      .on("GET", `/api/media/${VIDEO}`, () => media("video"))
      .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody() }))
      .on("GET", client ? "/api/reviews" : `/api/projects/${PROJECT}/reviews`, (request) => {
        assert.equal(request.query?.state, "pending");
        assert.equal(request.query?.kind, "playlist_change");
        return { status: 200, headers: {}, body: { items: review ? [review] : [], next_cursor: null, pending_count: review ? 1 : 0 } };
      })
      .on("PUT", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, (request) => {
        assert.equal(request.headers?.["if-match"], '"7"', "proposals keep the published revision guard");
        const page = structuredClone(request.body) as Record<string, unknown>;
        writes.push(page);
        review = pageReview(page, proposer);
        return { status: 202, headers: {}, body: { status: "pending_review", review } };
      });
    const invoke = await cli(t, transport, {}, proposerToken(client));
    for (const flags of [
      ["--media", REPLACEMENT, "--fit", "contain", "--seconds", "12"],
      ["--until", "2026-11-30"],
      ["--from", "2026-11-07"],
      ["--always"],
    ]) {
      const answer = await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", ...flags]);
      assert.equal(answer.code, ExitCode.Success, answer.output);
      assert.equal(JSON.parse(answer.output).data.status, "pending_review");
      const page = writes.at(-1)!;
      assert.deepEqual((page.primitives as Record<string, unknown>[])[0]!.selector, { by: "id", media_id: REPLACEMENT });
      assert.deepEqual(page.advance, { mode: "duration", after_ms: 12000 });
    }
    assert.deepEqual(writes[1]!.visibility, { enabled: true, until: "2026-12-01T00:00" });
    assert.deepEqual(writes[2]!.visibility, { enabled: true, from: "2026-11-07T00:00", until: "2026-12-01T00:00" });
    assert.equal("visibility" in writes[3]!, false);
    // Swapping the artwork after proposing dates keeps those proposed dates too.
    await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--until", "2026-11-30"]);
    const swapped = await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--media", VIDEO]);
    assert.equal(swapped.code, ExitCode.Success, swapped.output);
    assert.deepEqual(writes.at(-1)!.visibility, { enabled: true, until: "2026-12-01T00:00" });
    assert.deepEqual((writes.at(-1)!.primitives as Record<string, unknown>[])[0]!.selector, { by: "id", media_id: VIDEO });
  });
}

test("replace finds a newly proposed page through every page of the review list", async (t) => {
  const pending = storedImagePage({ id: "new-offer", visibility: { enabled: true, until: "2026-12-01T00:00" } });
  const writes: Record<string, unknown>[] = [];
  const transport = new FakeTransport()
    .on("GET", `/api/media/${REPLACEMENT}`, () => media("image"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody() }))
    .on("GET", "/api/reviews", request => ({ status: 200, headers: {}, body: {
      items: request.query?.cursor === "next" ? [pageReview(pending, supplier, "add")] : [],
      next_cursor: request.query?.cursor === "next" ? null : "next", pending_count: 1,
    } }))
    .on("PUT", `/api/playlists/${PLAYLIST}/pages/new-offer`, request => {
      writes.push(request.body as Record<string, unknown>);
      assert.equal(request.headers?.["if-match"], '"7"');
      return playlistAnswer();
    });
  const answer = await (await cli(t, transport, {}, proposerToken()))(["playlist", "page", "replace", PLAYLIST, "new-offer", "--media", REPLACEMENT]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  assert.deepEqual(writes[0]!.visibility, pending.visibility);
  assert.deepEqual((writes[0]!.primitives as Record<string, unknown>[])[0]!.selector, { by: "id", media_id: REPLACEMENT });
  assert.equal(transport.calls.filter(call => call.path === "/api/reviews").length, 2);
});

test("shortcut replacements exclude another proposer, stale or unrelated reviews and complete-playlist proposals", async (t) => {
  const proposed = storedImagePage({ visibility: { enabled: true, from: "2026-11-01T00:00" } });
  const own = pageReview(proposed);
  const cases = [
    { ...own, proposer: { kind: "client", client_id: "scl_BBBBBBBBBBBBBBBBBBBBBBBB" } },
    { ...own, playlist_change: { ...own.playlist_change, base_revision: 6 } },
    { ...own, subject: { ...own.subject, id: "pl_BBBBBBBBBBBBBBBBBBBBBBBB" } },
    { ...own, state: "superseded" },
    { ...own, playlist_change: { ...own.playlist_change, proposed: { name: "Lobby", pages: [proposed] } } },
  ];
  for (const review of cases) {
    let sent: Record<string, unknown> | undefined;
    const transport = new FakeTransport()
      .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody() }))
      .on("GET", "/api/reviews", () => ({ status: 200, headers: {}, body: { items: [review], next_cursor: null, pending_count: 1 } }))
      .on("PUT", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, request => { sent = request.body as Record<string, unknown>; return playlistAnswer(); });
    const answer = await (await cli(t, transport, {}, proposerToken()))(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--until", "2026-11-30"]);
    assert.equal(answer.code, ExitCode.Success, answer.output);
    assert.deepEqual(sent!.visibility, { enabled: true, until: "2026-12-01T00:00" }, "never adopt an unrelated proposal's start date");
  }
});

test("an unreadable review list or a page removed in the caller's proposal prevents a shortcut write", async (t) => {
  const removed = pageReview(storedImagePage());
  const responses = [
    { status: 503, headers: {}, body: { code: "not_ready", detail: "Reviews unavailable" } },
    { status: 200, headers: {}, body: {} },
    { status: 200, headers: {}, body: { items: [{ ...removed, playlist_change: { ...removed.playlist_change, proposed: {
      name: "Lobby", pages: [], page_edits: [{ op: "remove", page_id: "up-ab12cd34" }],
    } } }], next_cursor: null, pending_count: 1 } },
  ];
  for (const response of responses) {
    const transport = new FakeTransport()
      .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody() }))
      .on("GET", "/api/reviews", () => response);
    const answer = await (await cli(t, transport, {}, proposerToken()))(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--until", "2026-11-30"]);
    assert.notEqual(answer.code, ExitCode.Success, answer.output);
    assert.equal(transport.calls.filter(call => call.method !== "GET").length, 0);
  }
});

for (const [before, after] of [["image", "video"], ["video", "image"], ["image", "image"], ["video", "video"]] as const) {
  test(`playlist page replace keeps mixed-canvas geometry coherent for ${before} to ${after}`, async (t) => {
    const primitive = {
      id: "media", primitive: before, selector: { by: "id", media_id: before === "image" ? IMAGE : VIDEO },
      rect: { x: 0, y: 0, width: 640, height: 360 }, layer: 0, content_fit: "cover",
      ...(before === "video" ? { muted: true } : {}),
    };
    const stored = storedImagePage({
      canvas: { width: 640, height: 360, background: "#445566FF" }, primitives: [primitive],
      advance: before === "image" ? { mode: "duration", after_ms: 7000 } : { mode: "media_end" },
      visibility: { enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" },
    });
    const first = {
      ...stored, id: "first", canvas: { width: 1280, height: 720, background: "#112233FF" },
      transition: { type: "crossfade", duration_ms: 600 },
      primitives: [{ ...primitive, rect: { x: 0, y: 0, width: 1280, height: 720 } }],
    };
    const mediaId = "med_CCCCCCCCCCCCCCCCCCCCCCCC";
    const writes: Record<string, unknown>[] = [];
    const transport = new FakeTransport()
      .on("GET", `/api/media/${mediaId}`, () => ({ status: 200, headers: {}, body: { id: mediaId, primitive: after } }))
      .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([first, stored]) }))
      .on("PUT", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, (request) => { writes.push(request.body as Record<string, unknown>); return playlistAnswer(); });
    const answer = await (await cli(t, transport))(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--media", mediaId]);
    assert.equal(answer.code, ExitCode.Success, answer.output);
    assert.equal(writes.length, 1);
    const page = writes[0]!;
    assert.deepEqual(page.canvas, before === after ? stored.canvas : first.canvas);
    const replacement = (page.primitives as Record<string, unknown>[])[0]!;
    assert.equal(replacement.primitive, after);
    assert.deepEqual(replacement.selector, { by: "id", media_id: mediaId });
    assert.deepEqual(replacement.rect, before === after ? primitive.rect : first.primitives[0]!.rect);
    assert.equal(page.id, stored.id);
    assert.deepEqual(page.transition, stored.transition);
    assert.deepEqual(page.visibility, stored.visibility);
    assert.deepEqual(page.advance, after === "video" ? { mode: "media_end" } : { mode: "duration", after_ms: before === after ? 7000 : 10000 });
  });
}

test("playlist page replace date-only edits preserve every primitive and other visibility constraints", async (t) => {
  const { resolved_media: _resolved, ...primitive } = (storedImagePage().primitives as Record<string, unknown>[])[0]!;
  const primitives = [
    { ...primitive, id: "left", rect: { x: 0, y: 0, width: 1920, height: 2160 } },
    { ...primitive, id: "right", selector: { by: "id", media_id: "med_CCCCCCCCCCCCCCCCCCCCCCCC" }, rect: { x: 1920, y: 0, width: 1920, height: 2160 }, layer: 1 },
  ];
  const windows = [{ days: ["mon"], from: "09:00", until: "17:00" }];
  const data = { key: "open", path: "/value", equals: true };
  const visibility = { enabled: false, from: "2026-12-01T00:00", until: "2026-12-25T00:00", windows, data };
  const stored = storedImagePage({ id: "rich", visibility,
    primitives: primitives.map((value) => ({ ...value, resolved_media: [{ media_id: IMAGE }] })),
  });
  const snapshot = structuredClone(stored);
  const writes: { body: Record<string, unknown>; headers: Record<string, string | undefined> }[] = [];
  const transport = new FakeTransport()
    .on("GET", `/api/media/${IMAGE}`, () => media("image"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([storedImagePage(), stored]) }))
    .on("PUT", `/api/playlists/${PLAYLIST}/pages/rich`, (request) => { writes.push({ body: request.body as never, headers: request.headers ?? {} }); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const cases = [
    { flags: ["--until", "2026-12-31"], visibility: { ...visibility, until: "2027-01-01T00:00" }, revision: "7" },
    { flags: ["--from", "2026-12-02"], visibility: { ...visibility, from: "2026-12-02T00:00" }, revision: "7" },
    { flags: ["--from", "2026-12-02", "--until", "2026-12-31"], visibility: { ...visibility, from: "2026-12-02T00:00", until: "2027-01-01T00:00" }, revision: "7" },
    { flags: ["--always"], visibility: { enabled: false, windows, data }, revision: "7" },
    { flags: ["--always", "--expect-rev", "5"], visibility: { enabled: false, windows, data }, revision: "5" },
  ];
  for (const entry of cases) {
    const answer = await invoke(["playlist", "page", "replace", PLAYLIST, "rich", ...entry.flags]);
    assert.equal(answer.code, ExitCode.Success, answer.output);
    const write = writes.at(-1)!;
    assert.deepEqual(write.body, { id: "rich", canvas: stored.canvas, transition: stored.transition, advance: stored.advance,
      primitives, visibility: entry.visibility,
    }, entry.flags.join(" "));
    assert.equal(write.headers["if-match"], `"${entry.revision}"`);
  }
  assert.equal(writes.length, cases.length);

  for (const flags of [
    ["--media", IMAGE, "--until", "2026-12-31"],
    ["--fit", "contain", "--until", "2026-12-31"],
    ["--seconds", "12", "--always"],
  ]) {
    const answer = await invoke(["playlist", "page", "replace", PLAYLIST, "rich", ...flags]);
    assert.equal(answer.code, ExitCode.Usage, answer.output);
    assert.equal(JSON.parse(answer.output).error.code, "usage_error");
    assert.equal(writes.length, cases.length, "a media edit of a rich page still needs --file");
  }
  assert.deepEqual(stored, snapshot, "edits do not mutate the stored page");
});

test("playlist page replace and remove validate their input before any request", async (t) => {
  const transport = new FakeTransport();
  const invoke = await cli(t, transport);
  for (const argv of [
    ["playlist", "page", "replace", PLAYLIST, "up-ab12cd34"],
    ["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--media", VIDEO, "--file", "-"],
    ["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--always", "--from", "2026-12-01"],
    ["playlist", "page", "replace", PLAYLIST, "bad id", "--always"],
    ["playlist", "page", "replace", "not-a-playlist", "up-ab12cd34", "--always"],
    ["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--until", "next week"],
    ["playlist", "page", "remove", PLAYLIST, "1bad"],
    ["playlist", "page", "add", PLAYLIST],
    ["playlist", "page", "add", PLAYLIST, "--media", IMAGE, "--file", "-"],
    ["playlist", "page", "add", PLAYLIST, "--media", IMAGE, "--always"],
    ["playlist", "page", "add", PLAYLIST, "--media", "not-media"],
  ]) {
    const answer = await invoke(argv, "{}");
    assert.equal(answer.code, ExitCode.Usage, argv.join(" ") + " " + answer.output);
  }
  assert.equal(transport.calls.filter((call) => call.method !== "GET").length, 0);
});

test("playlist page remove sends a DELETE with the guard and the note; a page change under Propose is a pending review", async (t) => {
  const deletes: { headers: Record<string, string | undefined> }[] = [];
  const transport = new FakeTransport().on("DELETE", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, (request) => {
    deletes.push({ headers: request.headers ?? {} });
    return { status: 202, headers: {}, body: { status: "pending_review", review: { id: "rvw_TEST", state: "pending", kind: "playlist_change", subject: { id: PLAYLIST, type: "playlist", name: "Lobby" }, url: "https://screenrig.ai/dashboard/reviews/rvw_TEST" } } };
  });
  const answer = await (await cli(t, transport))(["playlist", "page", "remove", PLAYLIST, "up-ab12cd34", "--expect-rev", "7", "--note", "Done"]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  assert.equal(deletes[0]!.headers["if-match"], '"7"');
  assert.equal(deletes[0]!.headers["screenrig-review-note"], "Done");
  const envelope = JSON.parse(answer.output);
  assert.equal(envelope.data.review.id, "rvw_TEST");
  assert.equal(envelope.warnings[0].code, "pending_review");
});

test("outside_upload_scope exits 3, names the scope and says what to do", async (t) => {
  // The project problem document: the error is errors[0].
  const document = { request_id: "req_TEST", instance: "urn:screenrig:request:req_TEST", errors: [{ status: 403, code: "outside_upload_scope", type: "https://screenrig.ai/problems/outside-upload-scope",
    title: "Outside this uploader's playlists and folders", detail: "Playlist pl_OTHER is not one of this uploader's playlists.",
    hint: "This uploader works only in the playlists and media folders errors[0].upload_scope lists.",
    upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] } }] };
  const transport = new FakeTransport().on("DELETE", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, () => ({ status: 403, headers: { "content-type": "application/problem+json" }, body: document }));
  const answer = await (await cli(t, transport))(["playlist", "page", "remove", PLAYLIST, "up-ab12cd34"]);
  assert.equal(answer.code, ExitCode.Auth, answer.output);
  const error = JSON.parse(answer.output).error;
  assert.equal(error.code, "outside_upload_scope");
  assert.deepEqual(error.upload_scope, { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] });
  assert.match(error.hint, /upload_scope|playlists and media folders/);
  // The same document without a usable scope still normalizes.
  assert.equal(normalizeProblem({ ...document, errors: [{ ...document.errors[0], upload_scope: { playlist_ids: "x" } }] }).upload_scope, undefined);
});

test("invitations create --kind uploader sends the scope; its options need the kind", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  const transport = new FakeTransport().on("POST", "/api/invitations", (request) => {
    bodies.push(request.body as Record<string, unknown>);
    return { status: 201, headers: { "cache-control": "private, no-store" }, body: { invitations: [{
      id: "inv_TEST", kind: "project_member", delivery: "email", status: "queued", recipient_email: "designer@example.com", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
      created_at: "2026-10-28T12:00:00Z", expires_at: "2026-11-04T12:00:00Z", upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] },
    }] } };
  });
  const invoke = await cli(t, transport);
  const answer = await invoke(["invitations", "create", "--kind", "uploader", "--email", "designer@example.com", "--folder-id", FOLDER, "--playlist-id", PLAYLIST, "--access", "manage"]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  assert.deepEqual(bodies[0], { kind: "project_member", delivery: "email", emails: ["designer@example.com"], upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER], access: "manage" } });
  assert.deepEqual(JSON.parse(answer.output).data.invitations[0].upload_scope, { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] });
  const link = await invoke(["invitations", "create", "--kind", "uploader", "--link", "--folder-id", `${FOLDER}`]);
  assert.notEqual(link.code, ExitCode.Success, "the stub does not answer a link, but the request was built");
  assert.deepEqual(bodies[1], { kind: "project_member", delivery: "link", upload_scope: { playlist_ids: [], folder_ids: [FOLDER] } });
  const before = bodies.length;
  for (const argv of [
    ["invitations", "create", "--kind", "uploader", "--email", "a@example.com"],
    ["invitations", "create", "--kind", "uploader", "--email", "a@example.com", "--folder-id", "Menus"],
    ["invitations", "create", "--kind", "uploader", "--email", "a@example.com", "--folder-id", FOLDER, "--playlist-id", "pl"],
    ["invitations", "create", "--email", "a@example.com", "--folder-id", FOLDER],
    ["invitations", "create", "--kind", "uploader", "--email", "a@example.com", "--folder-id", FOLDER, "--access", "owner"],
  ]) {
    assert.equal((await invoke(argv)).code, ExitCode.Usage, argv.join(" "));
  }
  assert.equal(bodies.length, before);
});

test("service-client create --uploader sends the scope and holds the capabilities to content and playlists", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  const transport = new FakeTransport().on("POST", "/api/service-clients", (request) => {
    bodies.push(request.body as Record<string, unknown>);
    return { status: 201, headers: {}, body: { client: { id: "scl_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Agency", access: "propose", state: "active", capabilities: ["content", "playlists"], keys: [], secrets: [{ id: "css_AAAAAAAAA", hint: "abcd" }],
      upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] } }, secret: "sr_cs_thisSecretIsOnlyForTheFile" } };
  });
  const invoke = await cli(t, transport);
  const secretFile = path.join(invoke.directory, "agency.secret");
  const answer = await invoke(["service-client", "create", "--name", "Agency", "--uploader", "--folder-id", `${FOLDER}`, "--playlist-id", PLAYLIST, "--secret-file", secretFile]);
  assert.equal(answer.code, ExitCode.Success, answer.output);
  assert.deepEqual(bodies[0], { name: "Agency", secret: true, upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] } });
  assert.doesNotMatch(answer.output, /sr_cs_/);
  assert.deepEqual(JSON.parse(answer.output).data.client.upload_scope, { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] });
  const before = bodies.length;
  for (const argv of [
    ["service-client", "create", "--name", "A", "--uploader", "--secret-file", path.join(invoke.directory, "a.secret")],
    ["service-client", "create", "--name", "A", "--folder-id", FOLDER, "--secret-file", path.join(invoke.directory, "b.secret")],
    ["service-client", "create", "--name", "A", "--uploader", "--folder-id", FOLDER, "--capability", "screens", "--secret-file", path.join(invoke.directory, "c.secret")],
  ]) {
    assert.equal((await invoke(argv)).code, ExitCode.Usage, argv.join(" "));
  }
  assert.equal(bodies.length, before);
});

test("--always removes the dates and keeps what else the project set: switched off, weekly windows, a data condition", () => {
  assert.equal(withoutDates(undefined), undefined);
  assert.equal(withoutDates({ enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00" }), undefined, "only dates: always shown");
  assert.deepEqual(withoutDates({ enabled: false, from: "2026-12-01T00:00" }), { enabled: false }, "a page the project switched off stays off");
  const windows = [{ days: ["mon", "tue"], from: "09:00", until: "17:00" }];
  assert.deepEqual(withoutDates({ enabled: true, from: "2026-12-01T00:00", windows }), { enabled: true, windows });
  const data = { key: "open", equals: true };
  assert.deepEqual(withoutDates({ enabled: true, until: "2026-12-25T00:00", data }), { enabled: true, data });

  const playlist = playlistBody();
  const weekly = replaceMedia({ stored: storedImagePage({ visibility: { enabled: true, from: "2026-12-01T00:00", until: "2026-12-25T00:00", windows } }), playlist, always: true });
  assert.deepEqual(weekly.visibility, { enabled: true, windows }, "the dates go, the windows stay");
  const off = replaceMedia({ stored: storedImagePage({ visibility: { enabled: false, until: "2026-12-25T00:00" } }), mediaId: IMAGE, kind: "image", playlist, always: true });
  assert.deepEqual(off.visibility, { enabled: false }, "--always does not switch a page back on");
  const plain = replaceMedia({ stored: storedImagePage({ visibility: { enabled: true, from: "2026-12-01T00:00" } }), playlist, always: true });
  assert.equal("visibility" in plain, false);
});

test("playlist page replace --file --always drops the file page's dates alone", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  const transport = new FakeTransport().on("PUT", `/api/playlists/${PLAYLIST}/pages/custom`, (request) => { bodies.push(request.body as never); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  const windows = [{ days: ["sat", "sun"] }];
  const page = { id: "custom", canvas: { width: 1920, height: 1080, background: "#000000FF" }, transition: { type: "cut", duration_ms: 0 }, advance: { mode: "duration", after_ms: 5000 }, primitives: [],
    visibility: { enabled: false, from: "2026-12-01T00:00", until: "2026-12-25T00:00", windows } };
  assert.equal((await invoke(["playlist", "page", "replace", PLAYLIST, "custom", "--file", "-", "--always"], JSON.stringify(page))).code, ExitCode.Success);
  assert.deepEqual(bodies[0]!.visibility, { enabled: false, windows });
  const dated = { ...page, visibility: { enabled: true, from: "2026-12-01T00:00" } };
  assert.equal((await invoke(["playlist", "page", "replace", PLAYLIST, "custom", "--file", "-", "--always"], JSON.stringify(dated))).code, ExitCode.Success);
  assert.equal("visibility" in bodies[1]!, false);
});

const LOBBY_ONLY = { tag: "Lobby" };
const flags = (values: Record<string, string | boolean>) => ({ command: ["playlist", "page"], positionals: [], flags: values });

test("a stored screen rule is a bound: dates, --always and a media swap keep it", () => {
  assert.deepEqual(visibilityOf(undefined, undefined, undefined, LOBBY_ONLY), { enabled: true, screens: LOBBY_ONLY }, "a screen rule alone bounds the page");
  assert.deepEqual(visibilityOf({ enabled: true, screens: LOBBY_ONLY }, undefined, undefined), { enabled: true, screens: LOBBY_ONLY });
  assert.deepEqual(visibilityOf({ enabled: true, screens: LOBBY_ONLY }, "2026-12-01T00:00"), { enabled: true, screens: LOBBY_ONLY, from: "2026-12-01T00:00" });
  assert.equal(visibilityOf({ enabled: true, screens: LOBBY_ONLY }, undefined, undefined, null), undefined, "removing the only bound leaves no visibility");
  assert.deepEqual(visibilityOf({ enabled: true, from: "2026-12-01T00:00", screens: LOBBY_ONLY }, undefined, undefined, null), { enabled: true, from: "2026-12-01T00:00" });
  assert.deepEqual(withoutDates({ enabled: true, from: "2026-12-01T00:00", screens: LOBBY_ONLY }), { enabled: true, screens: LOBBY_ONLY }, "--always keeps the screen rule");

  const playlist = playlistBody();
  const stored = storedImagePage({ visibility: { enabled: true, until: "2026-12-25T00:00", screens: LOBBY_ONLY } });
  assert.deepEqual(replaceMedia({ stored, playlist, always: true }).visibility, { enabled: true, screens: LOBBY_ONLY });
  assert.deepEqual(replaceMedia({ stored, playlist, until: "2027-01-01T00:00", always: false }).visibility, { enabled: true, until: "2027-01-01T00:00", screens: LOBBY_ONLY });
  assert.deepEqual(replaceMedia({ stored, mediaId: VIDEO, kind: "video", playlist, always: false }).visibility, stored.visibility, "a rebuilt page keeps the rule");
  assert.deepEqual(replaceMedia({ stored, playlist, always: false, screens: { tag: "Cafe" } }).visibility, { enabled: true, until: "2026-12-25T00:00", screens: { tag: "Cafe" } }, "a screen flag replaces the rule");
  assert.deepEqual(replaceMedia({ stored, playlist, always: false, screens: null }).visibility, { enabled: true, until: "2026-12-25T00:00" }, "--every-screen removes the rule");
  assert.equal("visibility" in replaceMedia({ stored, playlist, always: true, screens: null }), false, "--always --every-screen leaves nothing to bound the page");
  assert.deepEqual(buildMediaPage({ id: "up-gggggggg", mediaId: IMAGE, kind: "image", fit: "contain", seconds: 10, playlist, screens: LOBBY_ONLY }).visibility, { enabled: true, screens: LOBBY_ONLY });
});

test("--screen-tag and --not-screen-tag make one screen rule, three deep at most; --every-screen removes it", () => {
  assert.equal(screenRule(flags({})), undefined);
  assert.deepEqual(screenRule(flags({ "screen-tag": "Lobby" })), { tag: "Lobby" });
  assert.deepEqual(screenRule(flags({ "screen-tag": "Cafe,Patio" })), { all: [{ tag: "Cafe" }, { tag: "Patio" }] });
  assert.deepEqual(screenRule(flags({ "not-screen-tag": "Kiosk" })), { not: { tag: "Kiosk" } });
  assert.deepEqual(screenRule(flags({ "not-screen-tag": "Kiosk,Lab" })), { not: { any: [{ tag: "Kiosk" }, { tag: "Lab" }] } });
  assert.deepEqual(screenRule(flags({ "screen-tag": "Cafe", "not-screen-tag": "Kiosk" })), { all: [{ tag: "Cafe" }, { not: { tag: "Kiosk" } }] });
  assert.deepEqual(screenRule(flags({ "screen-tag": "Cafe,Patio", "not-screen-tag": "Kiosk,Lab" })),
    { all: [{ tag: "Cafe" }, { tag: "Patio" }, { not: { any: [{ tag: "Kiosk" }, { tag: "Lab" }] } }] }, "the only-tags flatten into the all beside the not");
  assert.equal(screenRule(flags({ "every-screen": true })), null);
  assert.throws(() => screenRule(flags({ "every-screen": true, "screen-tag": "Cafe" })), /--every-screen removes the page's screen rule/);
});

test("playlist page add and replace send the screen rule; replace --always and a date change keep a stored rule", async (t) => {
  const posts: Record<string, unknown>[] = [];
  const puts: Record<string, unknown>[] = [];
  const stored = storedImagePage({ visibility: { enabled: true, from: "2026-12-01T00:00", screens: LOBBY_ONLY } });
  const transport = new FakeTransport()
    .on("GET", `/api/media/${IMAGE}`, () => media("image"))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([stored]) }))
    .on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { posts.push((request.body as { page: Record<string, unknown> }).page); return playlistAnswer(); })
    .on("PUT", `/api/playlists/${PLAYLIST}/pages/up-ab12cd34`, (request) => { puts.push(request.body as never); return playlistAnswer(); });
  const invoke = await cli(t, transport);

  const added = await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE, "--screen-tag", "Lobby", "--screen-tag", "Floor2", "--not-screen-tag", "Kiosk"]);
  assert.equal(added.code, ExitCode.Success, added.output);
  assert.deepEqual(posts[0]!.visibility, { enabled: true, screens: { all: [{ tag: "Lobby" }, { tag: "Floor2" }, { not: { tag: "Kiosk" } }] } });
  const page = { id: "custom", canvas: { width: 1920, height: 1080, background: "#000000FF" }, transition: { type: "crossfade", duration_ms: 600 }, advance: { mode: "duration", after_ms: 5000 }, primitives: [] };
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--file", "-", "--not-screen-tag", "Kiosk"], JSON.stringify(page))).code, ExitCode.Success);
  assert.deepEqual(posts[1]!.visibility, { enabled: true, screens: { not: { tag: "Kiosk" } } });

  for (const [argv, visibility] of [
    [["--always"], { enabled: true, screens: LOBBY_ONLY }],
    [["--until", "2026-12-31"], { enabled: true, from: "2026-12-01T00:00", until: "2027-01-01T00:00", screens: LOBBY_ONLY }],
    [["--screen-tag", "Cafe"], { enabled: true, from: "2026-12-01T00:00", screens: { tag: "Cafe" } }],
    [["--every-screen"], { enabled: true, from: "2026-12-01T00:00" }],
  ] as const) {
    const replaced = await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", ...argv]);
    assert.equal(replaced.code, ExitCode.Success, `${argv.join(" ")}: ${replaced.output}`);
    assert.deepEqual(puts.at(-1)!.visibility, visibility, argv.join(" "));
  }
  const filePage = { ...page, id: "up-ab12cd34", visibility: { enabled: true, until: "2026-12-25T00:00", screens: LOBBY_ONLY } };
  assert.equal((await invoke(["playlist", "page", "replace", PLAYLIST, "up-ab12cd34", "--file", "-", "--always"], JSON.stringify(filePage))).code, ExitCode.Success);
  assert.deepEqual(puts.at(-1)!.visibility, { enabled: true, screens: LOBBY_ONLY }, "--file --always keeps the file page's screen rule");

  const before = puts.length + posts.length;
  for (const argv of [
    ["replace", PLAYLIST, "up-ab12cd34", "--every-screen", "--screen-tag", "Cafe"],
    ["replace", PLAYLIST, "up-ab12cd34", "--not-screen-tag", "not a tag"],
    ["add", PLAYLIST, "--media", IMAGE, "--every-screen"],
    ["add", PLAYLIST, "--media", IMAGE, "--screen-tag", "Lobby,Lobby"],
  ]) {
    const refused = await invoke(["playlist", "page", ...argv]);
    assert.equal(refused.code, ExitCode.Usage, `${argv.join(" ")}: ${refused.output}`);
  }
  assert.equal(puts.length + posts.length, before, "a refused screen flag sends nothing");
});

const STINGER_LOGO = "med_LLLLLLLLLLLLLLLLLLLLLLLL";
const stingerPage = () => storedImagePage({ transition: { type: "stinger", duration_ms: 2500, stinger: { title: "Sale", logo: `media:${STINGER_LOGO}` } } });

test("a stinger's logo is the media it names", () => {
  assert.equal(stingerLogo({ type: "stinger", duration_ms: 2500, stinger: { logo: `media:${STINGER_LOGO}` } }), STINGER_LOGO);
  assert.equal(stingerLogo({ type: "stinger", duration_ms: 2500, stinger: { title: "Sale" } }), undefined);
  assert.equal(stingerLogo({ type: "dip", duration_ms: 300 }), undefined);
  assert.equal(stingerLogo(undefined), undefined);
});

test("playlist page add --media copies the first page's stinger when its logo can be read, and takes the crossfade when it is outside the uploader's scope", async (t) => {
  const writes: { page: Record<string, unknown> }[] = [];
  let logoRead: () => { status: number; headers: Record<string, string>; body: unknown } = () => ({ status: 200, headers: {}, body: { id: STINGER_LOGO, primitive: "image" } });
  const transport = new FakeTransport()
    .on("GET", `/api/media/${IMAGE}`, () => media("image"))
    .on("GET", `/api/media/${STINGER_LOGO}`, () => logoRead())
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ({ status: 200, headers: {}, body: playlistBody([stingerPage()]) }))
    .on("POST", `/api/playlists/${PLAYLIST}/pages`, (request) => { writes.push(request.body as never); return playlistAnswer(); });
  const invoke = await cli(t, transport);
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE])).code, ExitCode.Success);
  assert.deepEqual(writes[0]!.page.transition, { type: "stinger", duration_ms: 2500, stinger: { title: "Sale", logo: `media:${STINGER_LOGO}` } }, "a logo the caller can read is copied");

  const problem = (code: string, status: number) => ({ status, headers: { "content-type": "application/problem+json" }, body: { request_id: "req_TEST", instance: "urn:screenrig:request:req_TEST", errors: [{ status, code, type: `https://screenrig.ai/problems/${code.replaceAll("_", "-")}`, title: code, detail: "refused",
    ...(code === "outside_upload_scope" ? { upload_scope: { playlist_ids: [PLAYLIST], folder_ids: [FOLDER] } } : {}) }] } });
  logoRead = () => problem("outside_upload_scope", 403);
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE])).code, ExitCode.Success);
  assert.deepEqual(writes[1]!.page.transition, { type: "crossfade", duration_ms: 600 }, "a logo outside the uploader's folders is not carried");

  logoRead = () => problem("not_found", 404);
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE])).code, ExitCode.Success);
  assert.deepEqual(writes[2]!.page.transition, { type: "crossfade", duration_ms: 600 }, "a logo that is gone is not carried");

  // A credential that may not read media at all is no uploader: the playlist's transition stays.
  logoRead = () => problem("forbidden", 403);
  assert.equal((await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE])).code, ExitCode.Success);
  assert.equal((writes[3]!.page.transition as { type: string }).type, "stinger");

  // Any other failure is the caller's to see.
  logoRead = () => problem("internal_error", 500);
  assert.notEqual((await invoke(["playlist", "page", "add", PLAYLIST, "--media", IMAGE])).code, ExitCode.Success);
  assert.equal(writes.length, 4);
});

test("playlist init --sound writes video pages with sound and plain init keeps them silent", async (t) => {
  const record = { id: VIDEO, primitive: "video", state: "ready" };
  const transport = new FakeTransport().on("GET", `/api/media/${VIDEO}`, () => ({ status: 200, headers: {}, body: record }));
  const invoke = await cli(t, transport);
  const base = ["playlist", "init", VIDEO, "--name", "Lobby", "--target-width", "1920", "--target-height", "1080"];
  const loud = await invoke([...base, "--output", "loud.json", "--sound"]);
  assert.equal(loud.code, ExitCode.Success, loud.output);
  const quiet = await invoke([...base, "--output", "quiet.json"]);
  assert.equal(quiet.code, ExitCode.Success, quiet.output);
  const muted = async (file: string) => JSON.parse(await readFile(path.join(invoke.directory, file), "utf8")).pages[0].primitives[0].muted;
  assert.equal(await muted("loud.json"), false);
  assert.equal(await muted("quiet.json"), true);
});

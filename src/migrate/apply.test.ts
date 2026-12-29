import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OAuthSession } from "../oauth-session.js";
import { networkError } from "../problems.js";
import { testTemp } from "../test-temp.js";
import { listPage } from "../transport/fake.js";
import type { TransportRequest, TransportResponse } from "../transport/types.js";
import { fixtureRouter, FIXTURE_TOKEN, FIXTURE_URL, registerFixtureVendor } from "./fixture-vendor.test.js";
import { fakeProject, harness, PROJECT_ID, type FakeProject, type Harness } from "./project-fake.test.js";
import { MigrationDir, type MigrationMap } from "./state.js";

registerFixtureVendor();

const SIGNAGE = path.resolve(fileURLToPath(new URL("../../fixtures/migrate/files/signage/", import.meta.url)));
const APPLY = ["migrate", "apply", "--dir", "mig", "--no-transcode"];

interface World {
  project: FakeProject;
  h: Harness;
  cwd: string;
  dir: string;
  cleanup: () => Promise<unknown>;
}

async function world(options: Parameters<typeof fakeProject>[0] = {}): Promise<World> {
  const configDir = await testTemp("apply-cfg-");
  const cwd = await testTemp("apply-cwd-");
  const project = fakeProject(options);
  const h = await harness(project, configDir, cwd);
  return { project, h, cwd, dir: path.join(cwd, "mig"), cleanup: () => Promise.all([rm(configDir, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]) };
}

async function scanFiles(w: World): Promise<void> {
  const scan = await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE, "--dir", "mig"]);
  assert.equal(scan.code, 0, scan.stdout);
}

async function scanFixture(w: World, extra: string[] = []): Promise<void> {
  const scan = await w.h.invoke(["migrate", "scan", "--from", "fixture", "--url", FIXTURE_URL, "--dir", "mig", ...extra], { credentials: { FIXTURE_TOKEN }, vendorFetch: fixtureRouter().fetch });
  assert.equal(scan.code, 0, scan.stdout);
}

const readMap = async (w: World): Promise<any> => JSON.parse(await readFile(path.join(w.dir, "map.json"), "utf8"));
const applyFiles = (w: World, extra: string[] = []) => w.h.invoke([...APPLY, ...extra]);
const applyFixture = (w: World, extra: string[] = [], router = fixtureRouter()) => w.h.invoke([...APPLY, ...extra], { credentials: { FIXTURE_TOKEN }, vendorFetch: router.fetch });
const sorted = <T>(rows: Iterable<T>, by: (row: T) => string): T[] => [...rows].sort((a, b) => by(a).localeCompare(by(b)));
const writesTo = (project: FakeProject, route: string): number => project.writes().filter((write) => write === route).length;

test("a dry run reads the project and prints the plan; nothing is written on either side", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    const before = await readdir(w.dir);
    const result = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
    assert.equal(result.code, 0, result.stdout);
    const data = result.json.data;
    assert.equal(data.dry_run, true);
    assert.deepEqual(data.plan.media, { create: 4, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.plan.playlists, { create: 2, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.plan.screens, { create: 3, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.placeholders, { linked: 3, unlinked: 0, paired: 0, finished: 0 });
    assert.deepEqual(data.project, { fleet_links: { used: 0, max: 50 }, campaigns: { used: 0, max: 100 } });
    assert.ok(data.bytes > 0);
    assert.equal(data.items.length, 4 + 2 + 3);
    assert.deepEqual(data.tags, { "group:Lobby": "Lobby", "group:Ground floor": "GroundFloor" });
    assert.deepEqual(w.project.writes(), []);
    assert.deepEqual(await readdir(w.dir), before, "no map, lock or staging");
    assert.equal(w.project.transport.calls.every((call) => call.method === "GET"), true);
  } finally {
    await w.cleanup();
  }
});

test("the first apply makes the folder, media, playlists and waiting screens in order, and records every object", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    const result = await applyFiles(w);
    assert.equal(result.code, 0, result.stdout);
    const data = result.json.data;
    assert.deepEqual(data.applied.media, { create: 4, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.applied.playlists, { create: 2, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.applied.screens, { create: 3, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(data.failed, []);
    assert.deepEqual(data.placeholders.map((item: { source_id: string; state: string }) => [item.source_id, item.state]), [["Front desk", "linked"], ["Cafe wall", "linked"], ["Back office, east", "linked"]]);
    const firstWrite = (route: string): number => w.project.writes().indexOf(route);
    assert.ok(firstWrite("POST /api/media-folders") < firstWrite("POST /api/media/uploads"));
    assert.ok(firstWrite("POST /api/media/uploads") < firstWrite("POST /api/playlists"));
    assert.ok(firstWrite("POST /api/playlists") < firstWrite("POST /api/fleet-links"));
    assert.equal(writesTo(w.project, "POST /api/campaigns"), 0);

    const [folder] = [...w.project.folders.values()];
    assert.equal(folder!.name, "Imported from Files");
    assert.equal(w.project.media.size, 4);
    assert.ok([...w.project.media.values()].every((item) => item.folder_id === folder!.id));
    assert.deepEqual(sorted(w.project.media.values(), (item) => String(item.source_filename)).map((item) => [item.source_filename, item.content_type]), [
      ["intro.mp4", "video/mp4"], ["menu.png", "image/png"], ["theme.mp3", "audio/mpeg"], ["welcome.png", "image/png"],
    ]);

    const lobby = [...w.project.playlists.values()].find((playlist) => playlist.name === "Lobby")!;
    const pages = lobby.pages as Array<{ id: string; advance: unknown; primitives: Array<{ primitive: string; selector: { media_id: string } }> }>;
    assert.deepEqual(pages.map((page) => page.advance), [{ mode: "duration", after_ms: 12_000 }, { mode: "media_end" }, { mode: "duration", after_ms: 5000 }]);
    const mediaBySource = (name: string): string => [...w.project.media.values()].find((item) => item.source_filename === name)!.id;
    assert.deepEqual(pages.map((page) => page.primitives[0]!.selector.media_id), [mediaBySource("welcome.png"), mediaBySource("intro.mp4"), mediaBySource("menu.png")]);
    assert.deepEqual(lobby.audio, { tracks: [{ id: "track_1", media_id: mediaBySource("theme.mp3") }] });

    const links = sorted(w.project.links.values(), (link) => String(link.label));
    assert.deepEqual(links.map((link) => [link.label, link.tags, link.max_screens, link.fields, link.playlist_id !== undefined]), [
      ["Back office, east", [], 1, { migrated_from: "files:Back office, east" }, false],
      ["Cafe wall", ["GroundFloor"], 1, { migrated_from: "files:Cafe wall" }, true],
      ["Front desk", ["Lobby", "GroundFloor"], 1, { migrated_from: "files:Front desk" }, true],
    ]);
    assert.equal(links.find((link) => link.label === "Front desk")!.playlist_id, lobby.id);

    const map = await readMap(w);
    assert.equal(map.schema, "screenrig.migration-map/v1");
    assert.equal(map.api_url, "https://api.screenrig.ai");
    assert.equal(map.project_id, PROJECT_ID);
    assert.equal(map.vendor, "files");
    assert.equal(map.account, "files");
    assert.match(map.seed, /^[0-9a-f]{64}$/);
    assert.deepEqual(map.tags, { "group:Lobby": "Lobby", "group:Ground floor": "GroundFloor" });
    assert.deepEqual(Object.keys(map.items).sort(), [
      "folder:root", "media:audio/theme.mp3", "media:images/menu.png", "media:images/welcome.png", "media:video/intro.mp4",
      "playlist:Cafe", "playlist:Lobby", "screen:Back office, east", "screen:Cafe wall", "screen:Front desk",
    ]);
    assert.equal(map.items["playlist:Lobby"].id, lobby.id);
    assert.ok(map.items["screen:Front desk"].fleet_link_id.startsWith("flk_"));
    assert.equal((await stat(path.join(w.dir, "map.json"))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(w.dir)).sort(), ["map.json", "scan.json", "staging"], "the lock is gone");
    assert.deepEqual(await readdir(path.join(w.dir, "staging")), [], "downloads are deleted once the media is mapped");
    assert.ok(!result.stdout.includes("#fleet="), "a fleet link URL is never printed");
    assert.ok(!JSON.stringify([...w.project.transport.calls.map((call) => call.headers)]).includes("migration"), "no secret rides in a header");
  } finally {
    await w.cleanup();
  }
});

test("migration retries a commit and operation read without moving the file twice", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    let commits = 0, polls = 0, puts = 0;
    const waits: number[] = [];
    w.project.intercept = (req) => {
      if (req.path.endsWith("/commit") && ++commits === 1) {
        return { status: 429, headers: { "retry-after": "9" }, body: { status: 429, code: "rate_limited", detail: "Try later." } };
      }
      if (req.path.startsWith("/api/operations/") && ++polls === 1) {
        return { status: 503, headers: { "retry-after": "3" }, body: { status: 503, code: "dependency_unavailable", detail: "Try later." } };
      }
    };
    const result = await w.h.invoke([...APPLY, "--concurrency", "1"], {
      signedRawPut: async () => { puts++; return { status: 200 }; },
      sleep: async (ms) => { waits.push(ms); },
    });
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual([puts, commits, polls], [4, 5, 5]);
    assert.deepEqual(waits, [9000, 3000]);
    assert.equal(w.project.writes().filter((write) => write === "POST /api/media/uploads").length, 4);
    assert.equal(w.project.media.size, 4);
    assert.deepEqual(await readdir(path.join(w.dir, "staging")), []);
    assert.equal((await applyFiles(w)).json.data.applied.media.reuse, 4);
    assert.deepEqual((await readdir(w.dir)).sort(), ["map.json", "scan.json"]);
  } finally {
    await w.cleanup();
  }
});

for (const [status, attempts, puts] of [[400, 1, 1], [413, 1, 1], [403, 2, 2], [429, 2, 2], [503, 2, 8]] as const) {
  test(`migration storage retry budget for ${status}`, async (t) => {
    const w = await world();
    t.after(w.cleanup);
    await scanFiles(w);
    let offered = 0;
    const waits: number[] = [];
    const result = await w.h.invoke([...APPLY, "--concurrency", "1", "--only", "media"], {
      signedRawPut: async () => { offered++; return { status, retryAfterSeconds: status === 429 ? 11 : undefined }; },
      sleep: async (ms) => { waits.push(ms); },
    });
    assert.equal(result.json.data.stopped.code, "transport_error");
    assert.equal(offered, puts);
    assert.equal(writesTo(w.project, "POST /api/media/uploads"), attempts);
    assert.equal(waits.length, puts - 1);
    if (status === 429) assert.deepEqual(waits, [11_000]);
    assert.equal(w.project.media.size, 0);
  });
}

for (const mode of ["retry", "missing", "denied", "exhausted", "malformed"] as const) {
  test(`migration retries only the lookup after an already finished declaration (${mode})`, async (t) => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanFiles(w);
    const options = ["--concurrency", "1", "--only", "media"];
    assert.equal((await applyFiles(w, options)).code, 0);
    // Simulate interruption after commit but before this entry reached the map.
    const map = await readMap(w);
    const key = Object.keys(map.items).find((key) => key.startsWith("media:"))!;
    const id = map.items[key].id;
    delete map.items[key];
    if (mode === "missing") w.project.media.delete(id);
    await writeFile(path.join(w.dir, "map.json"), JSON.stringify(map));
    let declared = 0, lookups = 0, puts = 0;
    const waits: number[] = [];
    w.project.intercept = (req): TransportResponse | undefined => {
      if (req.path === "/api/media/uploads" && ++declared === 1) {
        return { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "This upload already finished." } };
      }
      if (declared && req.path === "/api/media") {
        lookups++;
        if (mode === "malformed") return { status: 200, headers: {}, body: {} };
        if (mode === "denied") return { status: 403, headers: {}, body: { status: 403, code: "insufficient_access", detail: "Access denied." } };
        if (lookups === 1) return { status: 429, headers: { "retry-after": "9" }, body: { status: 429, code: "rate_limited", detail: "Try later." } };
        if (mode === "exhausted" || lookups === 2) {
          return { status: 503, headers: { "retry-after": "3" }, body: { status: 503, code: "dependency_unavailable", detail: "Try later." } };
        }
      }
    };
    const result = await w.h.invoke([...APPLY, ...options], {
      signedRawPut: async () => { puts++; return { status: 200 }; },
      sleep: async (ms) => { waits.push(ms); },
    });
    assert.deepEqual([declared, puts, w.project.media.size], mode === "missing" ? [2, 1, 4] : [1, 0, 4]);
    const after = await readMap(w);
    if (mode === "retry" || mode === "missing") {
      assert.equal(result.code, 0);
      if (mode === "missing") {
        assert.ok(w.project.media.has(after.items[key].id));
        assert.notEqual(after.items[key].id, id);
      } else {
        assert.equal(after.items[key]?.id, id);
      }
      assert.equal(lookups, 3);
      assert.deepEqual(waits, [9000, 3000]);
    } else {
      const codes = { denied: "insufficient_access", malformed: "unexpected_response", exhausted: "dependency_unavailable" };
      assert.equal(result.json.data.stopped.code, codes[mode]);
      assert.equal(after.items[key], undefined);
      assert.equal(lookups, mode === "denied" ? 1 : 8);
      if (mode === "malformed") assert.equal(waits.length, 7);
      else assert.deepEqual(waits, mode === "denied" ? [] : [9000, ...Array(6).fill(3000)]);
    }
  });
}

for (const mode of [
  "derived", "unrelated first", "unrelated only", "root", "duplicate on another page", "moved before detail", "returned to root",
  "assigned to another entry", "typed owner", "commit owner", "denied owner", "library", "wrong owner", "video",
] as const) {
  test(`migration recovery verifies the original before touching its folder (${mode})`, async (t) => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanFiles(w);
    const options = ["--only", "media", "--concurrency", "1"];
    const atRoot = mode === "root" || mode === "typed owner" || mode === "commit owner";
    // Fail the original move before it records a successful idempotent answer.
    if (atRoot) w.project.intercept = req => {
      if (req.path !== "/api/media/move") return;
      const id = (req.body as { media_ids: string[] }).media_ids[0]!;
      if (w.project.media.get(id)?.source_filename === "menu.png") {
        return { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "Move refused." } };
      }
    };
    assert.equal((await applyFiles(w, options)).code === 0, !atRoot);
    assert.equal(w.project.transport.calls.filter(call => call.path === "/api/media").length, 0);
    const key = mode === "video" ? "media:video/intro.mp4" : "media:images/menu.png";
    const map = await readMap(w);
    const id = atRoot ? [...w.project.media.values()].find(item => item.source_filename === "menu.png")!.id : map.items[key].id;
    const row = w.project.media.get(id)!;
    const folder = map.items["folder:root"].id;
    assert.equal(row.folder_id, atRoot ? undefined : folder);
    const owner = row.operation_id;
    // Exercise replay of an older migration without a saved declaration.
    if (mode === "typed owner" || mode === "commit owner") delete map.pending_uploads;
    if (mode === "assigned to another entry") map.items["media:old/source.png"] = map.items[key];
    delete map.items[key];
    await writeFile(path.join(w.dir, "map.json"), JSON.stringify(map));
    if (mode === "derived") {
      const { filename, source_filename, sha256, content_type, bytes } = row;
      row.upload_source = { filename, source_filename, sha256, content_type, bytes };
      Object.assign(row, { filename: "menu.webp", content_type: "image/webp", sha256: "f".repeat(64), bytes: 76 });
    }
    if (mode === "library") row.library = true;
    if (mode === "wrong owner") row.operation_id = "op_another";
    const other = { ...row, id: "med_other", operation_id: "op_other" };
    if (mode === "unrelated first" || mode === "unrelated only") {
      w.project.media.delete(id);
      Object.assign(other, { filename: "elsewhere.png", source_filename: "elsewhere.png", folder_id: "mfd_other" });
      w.project.media.set(other.id, other);
      if (mode === "unrelated first") w.project.media.set(id, row);
    }
    if (mode === "duplicate on another page" || mode === "typed owner") w.project.media.set(other.id, other);
    const typed = mode === "typed owner" || mode === "denied owner" || mode === "wrong owner";
    let declarations = 0, puts = 0, lists = 0, operations = 0, details = 0;
    const moved: string[] = [];
    const conflict = {
      status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "This upload already finished.", ...(typed ? { operation_id: owner } : {}) },
    };
    const start = w.project.transport.calls.length;
    w.project.intercept = req => {
      if (req.path === "/api/media/uploads" && ++declarations === 1) {
        if (mode !== "commit owner") return conflict;
        return { status: 201, headers: { "cache-control": "private, no-store" }, body: {
          id: "upl_original", operation: { id: owner, kind: "media.upload", state: "running", stage: "commit_requested" },
          upload_url: "https://storage.example.invalid/upload", method: "PUT", headers: {}, expires_at: "2099-01-01T00:00:00.000Z",
        } };
      }
      if (req.path.endsWith("/commit") && mode === "commit owner") return conflict;
      if (req.path === "/api/media" && !req.query?.ids) {
        lists++;
        if (mode === "duplicate on another page") return listPage(req, [row, other], 1);
      }
      if (req.path === `/api/operations/${owner}`) {
        operations++;
        if (mode === "denied owner") return { status: 403, headers: {}, body: { status: 403, code: "insufficient_access", detail: "Access denied." } };
      }
      if (req.path === `/api/media/${id}`) {
        details++;
        if (mode === "moved before detail") return { status: 200, headers: {}, body: { ...row, folder_id: "mfd_other" } };
        if (mode === "returned to root") return { status: 200, headers: {}, body: { ...row, folder_id: undefined } };
        if (mode === "video" && details === 1) return { status: 429, headers: { "retry-after": "2" }, body: { status: 429, code: "rate_limited", detail: "Try later." } };
      }
      if (req.path === "/api/media/move") moved.push(...(req.body as { media_ids: string[] }).media_ids);
    };
    const waits: number[] = [];
    const result = await w.h.invoke([...APPLY, ...options], {
      signedRawPut: async () => { puts++; return { status: 200 }; },
      sleep: async ms => { waits.push(ms); },
    });
    const initial = w.project.transport.calls.slice(start).filter(call => call.path === "/api/media" && call.query?.ids);
    assert.equal(initial.length, 1);
    assert.equal(initial[0]!.query!.ids!.split(",").length, 3);
    assert.deepEqual([declarations, puts], [mode === "root" ? 0 : 1, 0]);
    const bound = typed || mode === "commit owner" || mode === "root";
    assert.equal(operations, bound ? 1 : 0);
    assert.equal(lists, bound ? 0 : mode === "duplicate on another page" ? 2 : 1);
    assert.deepEqual(waits, mode === "video" ? [2000] : []);
    const after = await readMap(w);
    const success = ["derived", "unrelated first", "root", "typed owner", "commit owner", "video"].includes(mode);
    assert.equal(result.code === 0, success, result.stdout);
    assert.equal(after.items[key]?.id, success ? id : undefined);
    assert.deepEqual(moved, atRoot ? [id] : []);
    if (success) {
      assert.equal(details, mode === "video" ? 2 : 1);
      assert.equal(row.folder_id, folder);
    }
  });
}

async function scanMenu(w: World, copies = 1): Promise<void> {
  await scanFiles(w);
  const file = path.join(w.dir, "scan.json");
  const scan = JSON.parse(await readFile(file, "utf8"));
  const menu = scan.catalog.media.find((item: { id: string }) => item.id === "images/menu.png");
  scan.catalog.media = copies === 1 ? [menu] : Array.from({ length: copies }, (_, i) => ({
    ...menu, id: `menu-${i}`, filename: `menu-${i}.png`, name: `menu-${i}`,
  }));
  await writeFile(file, JSON.stringify(scan));
}

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

for (const [copies, fail] of [[1, false], [4, false], [4, true]] as const) {
  test(`migration shares map writes for ${copies} simultaneous owners (${fail ? "write failed" : "saved"})`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w, copies);
    const request = w.project.transport.request.bind(w.project.transport);
    const declarations = barrier(), moves = barrier();
    let declared = 0, moved = 0;
    w.project.transport.request = async req => {
      const response = await request(req);
      if (req.path === "/api/media/uploads") {
        if (++declared === copies) declarations.release();
        await declarations.ready;
      } else if (!fail && req.path === "/api/media/move") {
        if (++moved === copies) moves.release();
        await moves.ready;
      }
      return response;
    };
    const write = MigrationDir.prototype.writeMap;
    let rejected = false;
    const writes = t.mock.method(MigrationDir.prototype, "writeMap", async function (this: MigrationDir, map: MigrationMap) {
      if (fail && map.pending_uploads && !rejected) {
        rejected = true;
        throw new Error("Could not write upload checkpoint.");
      }
      await write.call(this, map);
    });
    const ownersAtPut: number[] = [];
    const result = await w.h.invoke([...APPLY, "--only", "media", "--concurrency", String(copies)], {
      signedRawPut: async () => {
        ownersAtPut.push(Object.keys((await readMap(w)).pending_uploads).length);
        return { status: 200 };
      },
    });
    if (fail) {
      assert.equal(rejected, true);
      assert.notEqual(result.code, 0);
      assert.equal(result.json.data.failed.length, copies);
      assert.deepEqual(ownersAtPut, []);
      assert.equal(w.project.writes().some(route => route.endsWith("/commit") || route.endsWith("/move")), false);
      return;
    }
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(ownersAtPut, Array(copies).fill(copies));
    // Seed, tags, folder, one shared owner save, one shared move save, finish.
    assert.equal(writes.mock.callCount(), 6);
    const final = await readMap(w);
    assert.equal(final.pending_uploads, undefined);
    assert.equal(Object.keys(final.items).filter(key => key.startsWith("media:")).length, copies);
    assert.equal(w.project.media.size, copies);
    assert.equal(moved, copies);
  });
}

test("migration joins only queued saves and propagates a failed snapshot to all its writers", async t => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w);
  assert.equal((await applyFiles(w, ["--only", "media"])).code, 0);
  const dir = new MigrationDir(w.dir);
  const map = (await dir.readMap())!;
  const save = dir.mapWriter(map);
  const write = dir.writeMap.bind(dir);
  const started = [barrier(), barrier(), barrier()];
  const finish = [barrier(), barrier(), barrier()];
  const error = new Error("Map storage unavailable.");
  const snapshots: string[][] = [];
  t.mock.method(dir, "writeMap", async (current: MigrationMap) => {
    const snapshot = structuredClone(current);
    const i = snapshots.length;
    snapshots.push(Object.keys(snapshot.tags));
    started[i]!.release();
    await finish[i]!.ready;
    if (i === 1) throw error;
    await write(snapshot);
  });
  map.tags = { a: "A" };
  const first = save();
  await started[0]!.ready;
  map.tags.b = "B";
  const second = save();
  map.tags.c = "C";
  const third = save();
  const failed = Promise.allSettled([second, third]);
  assert.deepEqual(snapshots, [["a"]]);
  finish[0]!.release();
  await first;
  await started[1]!.ready;
  assert.deepEqual((await dir.readMap())!.tags, { a: "A" });
  map.tags.d = "D";
  const last = save();
  finish[1]!.release();
  assert.deepEqual(await failed, Array(2).fill({ status: "rejected", reason: error }));
  await started[2]!.ready;
  assert.deepEqual((await dir.readMap())!.tags, { a: "A" });
  finish[2]!.release();
  await last;
  assert.deepEqual(snapshots, [["a"], ["a", "b", "c"], ["a", "b", "c", "d"]]);
  assert.deepEqual((await dir.readMap())!.tags, map.tags);
});

test("migration owner must be durable before the PUT", async (t) => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w);
  const writeMap = MigrationDir.prototype.writeMap;
  let refused = false, puts = 0;
  t.mock.method(MigrationDir.prototype, "writeMap", async function (this: MigrationDir, map: MigrationMap) {
    if (map.pending_uploads && !refused) {
      refused = true;
      throw new Error("Could not write upload checkpoint.");
    }
    await writeMap.call(this, map);
  });
  const result = await w.h.invoke([...APPLY, "--only", "media"], {
    signedRawPut: async () => { puts++; return { status: 200 }; },
  });
  assert.notEqual(result.code, 0);
  assert.equal(refused, true);
  assert.equal(puts, 0);
  assert.equal(w.project.writes().some(route => route.endsWith("/commit") || route.endsWith("/move")), false);
});

test("migration owner lock stays held until peers finish after a checkpoint and its error save both fail", async t => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w, 2);
  let startPut!: () => void, finishPut!: () => void, saved!: () => void;
  const started = new Promise<void>(resolve => { startPut = resolve; });
  const failed = new Promise<void>(resolve => { finishPut = resolve; });
  const settled = new Promise<void>(resolve => { saved = resolve; });
  // Keep the second declaration out of the first shared write.
  let declarations = 0;
  const request = w.project.transport.request.bind(w.project.transport);
  w.project.transport.request = async req => {
    if (req.path === "/api/media/uploads" && ++declarations === 2) await started;
    return request(req);
  };
  const events: string[] = [];
  const { lock, writeMap } = MigrationDir.prototype;
  t.mock.method(MigrationDir.prototype, "lock", async function (this: MigrationDir) {
    const unlock = await lock.call(this);
    return async () => { events.push("unlock"); await unlock(); };
  });
  let writes = 0;
  t.mock.method(MigrationDir.prototype, "writeMap", async function (this: MigrationDir, map: MigrationMap) {
    if (map.pending_uploads && ++writes >= 2 && writes <= 3) {
      await started;
      events.push("write failed");
      if (writes === 3) finishPut();
      throw new Error("Could not write migration map.");
    }
    await writeMap.call(this, map);
    if (Object.keys(map.items).some(key => key.startsWith("media:"))) {
      events.push("saved");
      saved();
    }
  });
  const result = await w.h.invoke([...APPLY, "--only", "media", "--concurrency", "2"], {
    signedRawPut: async () => {
      startPut();
      await failed;
      // Give the rejected worker a turn to propagate the second failure.
      await new Promise<void>(resolve => setImmediate(resolve));
      events.push("transferred");
      return { status: 200 };
    },
  });
  await settled;
  assert.notEqual(result.code, 0);
  assert.deepEqual(events, ["write failed", "write failed", "transferred", "saved", "unlock"]);
});

const DAY_MS = 24 * 60 * 60 * 1000;

for (const mode of ["refused", "throttled", "denied replay", "legacy", "new upload", "expired owner"] as const) {
  test(`migration confirmed transfer survives a refused commit (${mode})`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const args = [...APPLY, "--only", "media"];
    const pending = async () => Object.values((await new MigrationDir(w.dir).readMap())!.pending_uploads!)[0]!;
    const refused = { status: 500, headers: {}, body: {
      status: 500, code: "internal_error", detail: "Commit refused.", retryable: false,
    } };
    const throttled = mode === "throttled";
    w.project.intercept = req => {
      if (req.path.endsWith("/commit")) return throttled
        ? { status: 429, headers: { "retry-after": "9" }, body: { status: 429, code: "rate_limited", detail: "Try later." } }
        : refused;
    };
    let puts = 0;
    const signedRawPut = async () => { puts++; return { status: 200 }; };
    const waits: number[] = [];
    const proofs: Array<string | undefined> = [];
    const first = await w.h.invoke(args, { signedRawPut, sleep: async ms => {
      waits.push(ms);
      proofs.push((await pending()).transferred);
    } });
    assert.equal(first.code, throttled ? 7 : 9, first.stdout);
    assert.equal(first.json.data.stopped.code, throttled ? "rate_limited" : "internal_error");
    assert.equal(first.json.data.stopped.detail, throttled ? "Try later. Retry-After is 9 seconds." : "Commit refused.");
    assert.equal(w.project.writes().filter(route => route.endsWith("/commit")).length, throttled ? 8 : 1);
    assert.deepEqual(waits, throttled ? Array(7).fill(9000) : []);
    assert.equal(puts, 1);
    assert.equal(w.project.media.size, 0);
    const saved = await pending();
    assert.match(saved.transferred ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(proofs, waits.map(() => saved.transferred));
    assert.doesNotMatch(JSON.stringify(saved), /storage\.example|content-type|upload_url|upl_/);
    if (mode === "legacy") {
      const map: MigrationMap = await readMap(w);
      delete Object.values(map.pending_uploads!)[0]!.transferred;
      await writeFile(path.join(w.dir, "map.json"), JSON.stringify(map));
    }
    if (mode === "expired owner") w.project.advance(DAY_MS);
    w.project.intercept = (req): TransportResponse | undefined => {
      if (mode === "expired owner" && req.path === `/api/operations/${saved.operation_id}`) return {
        status: 200, headers: {}, body: { id: saved.operation_id, state: "failed", kind: "media.upload" },
      };
      if (mode === "denied replay" && req.path === "/api/media/uploads") return {
        status: 403, headers: {}, body: { status: 403, code: "insufficient_access", detail: "Access denied." },
      };
      if (mode === "new upload" && req.path === "/api/media/uploads") return {
        status: 201, headers: { "cache-control": "private, no-store" }, body: {
          id: "upl_new", operation: { id: saved.operation_id, kind: "media.upload", state: "queued" },
          upload_url: "https://storage.example.invalid/changed", method: "PUT", headers: {}, expires_at: "2099-01-01T00:00:00.000Z",
        },
      };
      if (req.path === "/api/media/uploads/upl_new/commit") return refused;
    };
    const start = w.project.transport.calls.length;
    const replay = await w.h.invoke(args, { signedRawPut });
    const calls = w.project.transport.calls.slice(start);
    const declarations = w.project.transport.calls.filter(req => req.path === "/api/media/uploads");
    const commits = w.project.transport.calls.filter(req => req.path.endsWith("/commit"));
    const renewed = mode === "expired owner" || mode === "new upload";
    assert.equal(puts, renewed || mode === "legacy" ? 2 : 1);
    assert.equal(declarations.length, 2);
    assert.equal(declarations[0]!.headers?.["idempotency-key"] === declarations[1]!.headers?.["idempotency-key"], mode !== "expired owner");
    const ownerRead = calls.findIndex(req => req.path === `/api/operations/${saved.operation_id}`);
    assert.ok(ownerRead >= 0 && ownerRead < calls.indexOf(declarations[1]!));
    if (mode === "denied replay" || mode === "new upload") {
      assert.equal(replay.code, mode === "denied replay" ? 3 : 9);
      assert.equal(w.project.media.size, 0);
      if (mode === "denied replay") {
        assert.deepEqual(await pending(), saved);
        assert.equal(commits.length, 1);
      } else {
        assert.equal(commits.at(-1)!.path, "/api/media/uploads/upl_new/commit");
        assert.notEqual((await pending()).transferred, saved.transferred);
      }
      return;
    }
    assert.equal(replay.code, 0, replay.stdout);
    assert.equal(w.project.media.size, 1);
    assert.equal(writesTo(w.project, "POST /api/media/move"), 1);
    assert.equal(commits[0]!.headers?.["idempotency-key"] === commits.at(-1)!.headers?.["idempotency-key"], !renewed);
    const after = await readMap(w);
    assert.equal(after.pending_uploads, undefined);
    const row = w.project.media.get(after.items["media:images/menu.png"].id)!;
    assert.equal(row.operation_id === saved.operation_id, !renewed);
    assert.equal(row.folder_id, after.items["folder:root"].id);
  });
}

for (const mode of ["confirmed", "refused", "replacement", "different owner"] as const) {
  test(`migration verifies an already committing declaration before binding it (${mode})`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const args = [...APPLY, "--only", "media"];
    if (mode === "different owner") {
      const first = await w.h.invoke(args, { signedRawPut: async () => ({ status: 413 }) });
      assert.notEqual(first.code, 0);
    }
    const before = await new MigrationDir(w.dir).readMap();
    const request = w.project.transport.request.bind(w.project.transport);
    let puts = 0, commits = 0;
    let atCommit: MigrationMap | undefined, atMove: MigrationMap | undefined;
    w.project.transport.request = async req => {
      if (req.path.endsWith("/commit")) {
        commits++;
        atCommit = await readMap(w);
        if (mode === "refused") return { status: 409, headers: {}, body: {
          status: 409, code: "resource_conflict", detail: "This upload's commit was already requested.",
        } };
      }
      if (req.path === "/api/media/move") atMove = await readMap(w);
      const response = await request(req);
      if (req.path === "/api/media/uploads") {
        const body = response.body as { operation: { id: string } };
        const id = mode === "different owner" ? "op_another" : body.operation.id;
        return { ...response, body: { ...body, operation: { id, kind: "media.upload", stage: "commit_requested", state: "running" } } };
      }
      if (mode === "replacement" && req.path.startsWith("/api/operations/")) {
        const body = response.body as { result: object };
        return { ...response, body: { ...body, result: { ...body.result, version: 2 } } };
      }
      return response;
    };
    const replay = await w.h.invoke(args, { signedRawPut: async () => { puts++; return { status: 200 }; } });
    assert.equal(puts, 0);
    assert.equal(commits, mode === "different owner" ? 0 : 1);
    assert.equal(atCommit?.pending_uploads, undefined);
    assert.equal(replay.code === 0, mode === "confirmed", replay.stdout);
    const after = await readMap(w);
    assert.deepEqual(after.pending_uploads, before?.pending_uploads);
    if (mode === "confirmed") {
      const row = w.project.media.get(after.items["media:images/menu.png"].id)!;
      assert.equal(Object.values(atMove!.pending_uploads!)[0]!.operation_id, row.operation_id);
    } else {
      assert.equal(atMove, undefined);
      assert.equal(after.items["media:images/menu.png"], undefined);
      assert.equal(replay.json.data.failed[0].code, mode === "refused" ? "resource_conflict" : "idempotency_mismatch");
    }
  });
}

for (const elapsed of [DAY_MS - 1, DAY_MS]) {
  test(`migration retries a lost declaration reply only within its key lifetime (${elapsed}ms)`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const request = w.project.transport.request.bind(w.project.transport);
    let declares = 0, puts = 0, waits = 0;
    w.project.transport.request = async req => {
      const response = await request(req);
      if (req.path === "/api/media/uploads" && ++declares === 1) throw networkError("Connection closed.");
      return response;
    };
    const result = await w.h.invoke([...APPLY, "--only", "media"], {
      signedRawPut: async () => { puts++; return { status: 200 }; },
      sleep: async () => { waits++; w.project.advance(elapsed); },
    });
    const valid = elapsed < DAY_MS;
    assert.equal(waits, 1);
    assert.equal(declares, valid ? 2 : 1);
    assert.equal(puts, valid ? 1 : 0);
    assert.equal(result.code === 0, valid, result.stdout);
    if (!valid) assert.equal(result.json.data.stopped.code, "transport_error");
  });
}

for (const remaining of [1, 0, -1]) {
  test(`migration checks declaration expiry after credential renewal (${remaining}ms left)`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const args = [...APPLY, "--only", "media"];
    const first = await w.h.invoke(args, { signedRawPut: async () => ({ status: 403 }) });
    assert.notEqual(first.code, 0);
    const before = await readMap(w);
    assert.equal(Object.keys(before.pending_uploads).length, 1);
    w.project.advance(DAY_MS - 1000);
    const renew = t.mock.method(OAuthSession.prototype, "renewRejected", async () => {
      w.project.advance(1000 - remaining);
      return "renewed";
    });
    let sends = 0, puts = 0;
    w.project.intercept = req => {
      if (req.path === "/api/media/uploads" && ++sends === 1) {
        return { status: 401, headers: {}, body: { status: 401, code: "unauthenticated", detail: "Renew session." } };
      }
    };
    const replay = await w.h.invoke(args, { signedRawPut: async () => { puts++; return { status: 200 }; } });
    assert.equal(renew.mock.callCount(), 1);
    const valid = remaining > 0;
    assert.equal(sends, valid ? 2 : 1);
    assert.equal(replay.code === 0, valid, replay.stdout);
    assert.equal(puts, valid ? 1 : 0);
    assert.equal(w.project.media.size, puts);
    assert.deepEqual((await readMap(w)).pending_uploads, valid ? undefined : before.pending_uploads);
    if (!valid) assert.match(replay.stdout, /cannot be replayed safely/);
  });
}

test("migration owner is rechecked if storage backoff crosses declaration expiry", async t => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w);
  const waits: number[] = [];
  let puts = 0;
  const result = await w.h.invoke([...APPLY, "--only", "media"], {
    signedRawPut: async () => { puts++; return { status: 429, retryAfterSeconds: DAY_MS / 1000 }; },
    sleep: async ms => { waits.push(ms); w.project.advance(ms); },
  });
  assert.notEqual(result.code, 0);
  assert.deepEqual(waits, [DAY_MS]);
  assert.equal(puts, 1);
  assert.equal(writesTo(w.project, "POST /api/media/uploads"), 1);
  assert.equal(w.project.transport.calls.filter(req => req.path.startsWith("/api/operations/")).length, 1);
  assert.equal(Object.keys((await readMap(w)).pending_uploads).length, 1);
});

test("migration owner outlives deleted media and requires a fresh search before any new declaration", async (t) => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w);
  const args = [...APPLY, "--only", "media"];
  const keys: (string | undefined)[] = [];
  w.project.intercept = req => {
    if (req.path === "/api/media/uploads") keys.push(req.headers?.["idempotency-key"]);
    if (req.path === "/api/media/move") return { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "Move refused." } };
  };
  assert.notEqual((await w.h.invoke(args)).code, 0);
  const [original] = w.project.media.keys();
  assert.ok(original);
  w.project.media.delete(original);
  w.project.advance(DAY_MS);
  let pages = 0, puts = 0;
  w.project.intercept = req => {
    if (req.path === "/api/media") pages++;
    if (req.path === "/api/media/uploads") keys.push(req.headers?.["idempotency-key"]);
    return undefined;
  };
  const result = await w.h.invoke(args, { signedRawPut: async () => { puts++; return { status: 200 }; } });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual([keys.length, pages, puts], [2, 1, 1]);
  assert.ok(keys.every(Boolean));
  assert.notEqual(keys[0], keys[1]);
  const paths = w.project.transport.calls.map(call => call.path);
  assert.ok(paths.indexOf("/api/media") < paths.lastIndexOf("/api/media/uploads"));
  const after = await readMap(w);
  assert.ok(w.project.media.has(after.items["media:images/menu.png"].id));
  assert.equal(after.pending_uploads, undefined);
});

for (const mode of [
  "retagged", "moved away", "duplicate", "rekeyed", "denied", "throttled", "tampered", "malformed", "changed destination",
  "expired operation", "expired operation and deleted original",
  "legacy retagged", "legacy moved away", "legacy root only", "legacy unique",
] as const) {
  test(`migration owner survives a lost move reply and a new invocation (${mode})`, async (t) => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const args = [...APPLY, "--only", "media"];
    const key = "media:images/menu.png";
    const terminal = { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "This upload already finished." } };
    const request = w.project.transport.request.bind(w.project.transport);
    let rekey = mode === "rekeyed";
    w.project.transport.request = async req => {
      if (rekey && req.path === "/api/media/uploads") {
        rekey = false;
        return terminal;
      }
      const response = await request(req);
      if (req.path === "/api/media/move" && response.status === 200) {
        return { status: 503, headers: {}, body: { status: 503, code: "dependency_unavailable", detail: "Move reply lost." } };
      }
      return response;
    };
    let beforePut: MigrationMap | undefined;
    const first = await w.h.invoke(args, {
      signedRawPut: async () => { beforePut = await readMap(w); return { status: 200 }; },
    });
    w.project.transport.request = request;
    assert.notEqual(first.code, 0);
    const row = [...w.project.media.values()][0]!;
    const map = await readMap(w);
    assert.equal(map.items[key], undefined);
    assert.equal(row.folder_id, map.items["folder:root"].id);
    const legacy = mode.startsWith("legacy");
    const mapFile = path.join(w.dir, "map.json");
    if (legacy) {
      delete map.pending_uploads;
      await writeFile(mapFile, JSON.stringify(map));
    } else if (mode === "malformed") {
      map.pending_uploads = [];
      await writeFile(mapFile, JSON.stringify(map));
    } else if (mode === "tampered") {
      assert.ok(map.pending_uploads);
      Object.values<{ operation_id: string }>(map.pending_uploads)[0]!.operation_id = "op_other";
      await writeFile(mapFile, JSON.stringify(map));
    }
    const other: typeof row = { ...row, id: "med_other", operation_id: "op_other" };
    if (!legacy && mode !== "duplicate") delete other.folder_id;
    if (mode === "retagged" || mode === "legacy retagged") row.tag = "Edited";
    if (mode === "moved away" || mode === "legacy moved away") row.folder_id = "mfd_elsewhere";
    if (mode === "legacy root only") delete row.folder_id;
    if (mode === "legacy unique") other.source_filename = "another.png";
    if (mode === "changed destination") {
      w.project.folders.set("mfd_elsewhere", { id: "mfd_elsewhere" });
      args.push("--folder", "mfd_elsewhere");
    }
    if (mode !== "legacy root only") w.project.media.set(other.id, other);
    const expired = mode.startsWith("expired operation");
    if (expired) w.project.advance(34 * DAY_MS);
    if (mode === "expired operation and deleted original") w.project.media.delete(row.id);
    let declarations = 0, puts = 0, pages = 0, operations = 0, details = 0, moves = 0;
    w.project.intercept = req => {
      if (req.path === "/api/media/uploads") { declarations++; if (legacy) return terminal; }
      if (req.path === "/api/media/move") moves++;
      if (req.path === "/api/media") {
        pages++;
        return listPage(req, mode === "legacy moved away" || mode === "expired operation" ? [other, row] : [...w.project.media.values()], 1);
      }
      if (req.path === `/api/operations/${row.operation_id}`) {
        operations++;
        if (expired) return { status: 404, headers: {}, body: { status: 404, code: "not_found", detail: "No such operation." } };
        if (mode === "denied") return { status: 403, headers: {}, body: { status: 403, code: "insufficient_access", detail: "Access denied." } };
      }
      if (req.path === `/api/media/${row.id}`) {
        details++;
        if (mode === "throttled" && details === 1) return { status: 429, headers: { "retry-after": "2" }, body: { status: 429, code: "rate_limited", detail: "Try later." } };
      }
    };
    const waits: number[] = [];
    const result = await w.h.invoke(args, {
      signedRawPut: async () => { puts++; return { status: 200 }; },
      sleep: async ms => { waits.push(ms); },
    });
    const success = ["duplicate", "rekeyed", "throttled", "legacy unique", "expired operation"].includes(mode);
    const after = await readMap(w);
    assert.equal(after.items[key]?.id, success ? row.id : undefined);
    assert.equal(result.code === 0, success, result.stdout);
    assert.deepEqual([puts, moves], [0, 0]);
    assert.deepEqual([declarations, pages], [legacy ? 1 : 0, legacy || expired ? w.project.media.size : 0]);
    const invalid = mode === "tampered" || mode === "malformed" || mode === "changed destination";
    assert.equal(operations, legacy || invalid ? 0 : 1);
    const noDetail = invalid || mode === "denied" || ((legacy || expired) && !success);
    assert.equal(details, noDetail ? 0 : mode === "throttled" ? 2 : 1);
    assert.deepEqual(waits, mode === "throttled" ? [2000] : []);
    assert.deepEqual(after.pending_uploads, success ? undefined : map.pending_uploads);
    if (!legacy) {
      assert.equal(beforePut?.items[key], undefined);
      const saved = Object.values(beforePut?.pending_uploads ?? {});
      assert.equal(saved.length, 1);
      assert.deepEqual(Object.keys(saved[0]!).sort(), ["attempt", "operation_id", "request_hash"]);
      assert.equal(saved[0]!.operation_id, row.operation_id);
      assert.equal(saved[0]!.attempt, mode === "rekeyed" ? 1 : 0);
      assert.match(saved[0]!.request_hash, /^[a-f0-9]{64}$/);
    }
  });
}

for (const mode of [
  "failed", "cancelled", "missing", "denied", "truncated", "throttled", "failed with media",
  "awaiting expiry", "in flight", "fresh", "conflicting owner",
] as const) {
  test(`migration owner after an interrupted upload (${mode})`, async t => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanMenu(w);
    const args = [...APPLY, "--only", "media"];
    const request = w.project.transport.request.bind(w.project.transport);
    // In one case the commit reached the service and its answer did not
    // reach the caller. The other cases stopped before commit.
    if (mode === "in flight") w.project.transport.request = async req => {
      const response = await request(req);
      if (req.path.endsWith("/commit")) return { status: 503, headers: {}, body: {
        status: 503, code: "dependency_unavailable", detail: "Commit reply lost.", retryable: false,
      } };
      return response;
    };
    const first = await w.h.invoke(args, { signedRawPut: async () => ({ status: mode === "in flight" ? 200 : 413 }) });
    w.project.transport.request = request;
    assert.notEqual(first.code, 0);
    const map = await readMap(w);
    const owner = Object.values<{ operation_id: string }>(map.pending_uploads)[0]!.operation_id;
    const original = w.project.transport.calls.find(req => req.path === "/api/media/uploads")!;
    const op = { id: owner, kind: "media.upload", created_at: w.project.now().toISOString() };
    const active = mode === "fresh" || mode === "conflicting owner";
    w.project.advance(active ? 60_000 : mode === "missing" ? 34 * DAY_MS : DAY_MS);
    if (mode === "failed with media") w.project.media.set("med_existing", {
      ...original.body as object, id: "med_existing", operation_id: owner, state: "ready",
    });
    const start = w.project.transport.calls.length;
    let operations = 0, pages = 0;
    w.project.intercept = req => {
      if (req.path === `/api/operations/${owner}`) {
        operations++;
        if (active || mode === "awaiting expiry") return;
        if (mode === "in flight") {
          if (operations === 1) return { status: 200, headers: {}, body: { ...op, state: "running", stage: "commit_requested" } };
          return;
        }
        if (mode === "missing") return { status: 404, headers: {}, body: { status: 404, code: "not_found", detail: "No such operation." } };
        return { status: 200, headers: {}, body: { ...op, state: mode === "cancelled" ? "cancelled" : "failed" } };
      }
      if (req.path === "/api/media/uploads" && mode === "conflicting owner") return {
        status: 201, headers: { "cache-control": "private, no-store" }, body: {
          id: "upl_other", operation: { ...op, id: "op_other", state: "queued", stage: "accepted" },
          upload_url: "https://storage.example.invalid/upload", method: "PUT", headers: {}, expires_at: "2099-01-01T00:00:00.000Z",
        },
      };
      if (req.path === "/api/media") {
        pages++;
        if (mode === "denied") return { status: 403, headers: {}, body: { status: 403, code: "insufficient_access", detail: "Access denied." } };
        if (mode === "truncated") return { status: 200, headers: {}, body: { items: [], total: 1 } };
        if (mode === "throttled") {
          if (pages === 2) return { status: 429, headers: { "retry-after": "2" }, body: { status: 429, code: "rate_limited", detail: "Try later." } };
          return listPage(req, ["a", "b"].map(letter => ({ id: `med_${letter}`, sha256: letter.repeat(64) })), 1);
        }
      }
    };
    const waits: number[] = [];
    const persisted: string[] = [];
    const result = await w.h.invoke(args, {
      signedRawPut: async () => {
        const pending = (await readMap(w)).pending_uploads;
        persisted.push(Object.values<{ operation_id: string }>(pending)[0]!.operation_id);
        return { status: 200 };
      },
      sleep: async ms => { waits.push(ms); },
    });
    const calls = w.project.transport.calls.slice(start);
    const declarations = calls.filter(req => req.path === "/api/media/uploads");
    const after = await readMap(w);
    const replace = ["failed", "cancelled", "missing", "throttled"].includes(mode);
    const success = replace || mode === "fresh" || mode === "in flight";
    assert.equal(result.code === 0, success, result.stdout);
    assert.equal(declarations.length, replace || active ? 1 : 0);
    assert.equal(operations, mode === "fresh" || mode === "in flight" ? 2 : 1);
    assert.equal(pages, active || mode === "awaiting expiry" || mode === "in flight" ? 0 : mode === "throttled" ? 3 : 1);
    assert.equal(persisted.length, replace || mode === "fresh" ? 1 : 0);
    assert.deepEqual(waits, mode === "throttled" ? [2000] : []);
    if (replace) {
      assert.ok(calls.findIndex(req => req.path === "/api/media") < calls.indexOf(declarations[0]!));
      assert.notEqual(declarations[0]!.headers?.["idempotency-key"], original.headers?.["idempotency-key"]);
      assert.notEqual(persisted[0], owner);
    }
    if (success) {
      const id = after.items["media:images/menu.png"].id;
      assert.equal(w.project.media.get(id)?.operation_id, persisted[0] ?? owner);
      assert.equal(after.pending_uploads, undefined);
    } else {
      assert.deepEqual(after.pending_uploads, map.pending_uploads);
      assert.equal(after.items["media:images/menu.png"], undefined);
      assert.ok(!calls.some(req => req.path === "/api/media/move" || req.path.endsWith("/commit")));
    }
  });
}

test("migration owner checks for 24 expired operations share pages and verify each original", async t => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w, 24);
  const args = ["--only", "media", "--concurrency", "4"];
  w.project.intercept = req => {
    if (req.path === "/api/media/move") return { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "Move refused." } };
  };
  assert.notEqual((await applyFiles(w, args)).code, 0);
  assert.equal(Object.keys((await readMap(w)).pending_uploads).length, 24);
  w.project.advance(34 * DAY_MS);
  w.project.intercept = req => {
    if (req.path.startsWith("/api/operations/")) return { status: 404, headers: {}, body: { status: 404, code: "not_found", detail: "No such operation." } };
  };
  const start = w.project.transport.calls.length;
  const result = await applyFiles(w, args);
  assert.equal(result.code, 0, result.stdout);
  const calls = w.project.transport.calls.slice(start);
  assert.equal(calls.filter(call => call.path === "/api/media").length, 1);
  assert.equal(calls.filter(call => call.path.startsWith("/api/media/med_")).length, 24);
  assert.equal(calls.filter(call => call.path === "/api/media/uploads").length, 0);
  assert.equal(w.project.media.size, 24);
  assert.equal((await readMap(w)).pending_uploads, undefined);
});

test("migration recovery shares one search for 24 lost receipts", async (t) => {
  const w = await world();
  t.after(async () => { await w.cleanup(); });
  await scanMenu(w, 24);
  const options = ["--only", "media", "--concurrency", "4"];
  assert.equal((await applyFiles(w, options)).code, 0);
  const map = await readMap(w);
  const expected = new Map<string, string>();
  for (const key of Object.keys(map.items).filter(key => key.startsWith("media:"))) {
    expected.set(key, map.items[key].id);
    delete map.items[key];
  }
  await writeFile(path.join(w.dir, "map.json"), JSON.stringify(map));
  let pages = 0, details = 0;
  w.project.intercept = req => {
    if (req.path === "/api/media/uploads") return { status: 409, headers: {}, body: { status: 409, code: "resource_conflict", detail: "This upload already finished." } };
    if (req.path === "/api/media") pages++;
    if (req.path.startsWith("/api/media/med_")) details++;
  };
  const result = await applyFiles(w, options);
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual([pages, details], [1, 24]);
  const after = await readMap(w);
  for (const [key, id] of expected) assert.equal(after.items[key].id, id);
});

for (const mode of ["all on first page", "dense", "sparse", "long IDs"] as const) {
  test(`migration recovery bounds project reads to the mapped IDs (${mode})`, async (t) => {
    const w = await world();
    t.after(async () => { await w.cleanup(); });
    await scanFiles(w);
    assert.equal((await applyFiles(w, ["--only", "media"])).code, 0);
    const map = await readMap(w);
    const scanPath = path.join(w.dir, "scan.json");
    const scan = JSON.parse(await readFile(scanPath, "utf8"));
    const rows = Array.from({ length: 220 }, (_, index) => ({
      id: `med_${String(index).padStart(mode === "long IDs" ? 24 : 6, "A")}`,
    }));
    scan.catalog.media = rows.map((row, i) => {
      const id = `file-${i}.png`;
      map.items[`media:${id}`] = { id: row.id };
      return { ...scan.catalog.media[0], id };
    });
    await writeFile(scanPath, JSON.stringify(scan));
    await writeFile(path.join(w.dir, "map.json"), JSON.stringify(map));
    const requests: TransportRequest[] = [];
    w.project.intercept = req => {
      if (req.path !== "/api/media") return;
      requests.push(req);
      const ids = req.query?.ids?.split(",");
      if (ids) return listPage(req, rows.filter(item => ids.includes(item.id)), 1000);
      if (req.query?.after === "next") return { status: 200, headers: {}, body: { items: rows.slice(1) } };
      const total = mode === "dense" ? 1219 : 50001;
      return { status: 200, headers: {}, body: { items: mode === "all on first page" ? rows : rows.slice(0, 1), total, next_cursor: "next" } };
    };
    const result = await applyFiles(w, ["--dry-run", "--only", "media"]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.json.data.plan.media.reuse, 220);
    assert.equal(requests.length, mode === "all on first page" ? 1 : mode === "dense" ? 2 : 3);
    if (mode === "dense") assert.equal(requests[1]?.query?.after, "next");
    if (mode === "sparse" || mode === "long IDs") {
      const groups = requests.slice(1).map(req => req.query!.ids!);
      assert.ok(groups.every(ids => ids.length <= 4096 && ids.split(",").length <= 200));
      assert.deepEqual(groups.flatMap(ids => ids.split(",")), rows.slice(1).map(row => row.id));
    }
  });
}

test("a rerun reuses everything it made and writes nothing; edits made in screenRIG survive", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await applyFiles(w);
    const writes = w.project.writes().length;
    const lobby = [...w.project.playlists.values()].find((playlist) => playlist.name === "Lobby")!;
    lobby.name = "Lobby, edited by a person";
    const again = await applyFiles(w);
    assert.equal(again.code, 0, again.stdout);
    assert.deepEqual(again.json.data.applied.media, { create: 0, reuse: 4, recreate: 0, waiting: 0, fail: 0 });
    assert.deepEqual(again.json.data.applied.screens, { create: 0, reuse: 3, recreate: 0, waiting: 0, fail: 0 });
    assert.equal(w.project.writes().length, writes, "not one more write");
    assert.equal(lobby.name, "Lobby, edited by a person");
  } finally {
    await w.cleanup();
  }
});

test("an object deleted in screenRIG is made again, and nothing else is touched", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await applyFiles(w);
    const map = await readMap(w);
    const menuId = map.items["media:images/menu.png"].id;
    const cafeId = map.items["playlist:Cafe"].id;
    const linkId = map.items["screen:Cafe wall"].fleet_link_id;
    const lobbyId = map.items["playlist:Lobby"].id;
    w.project.media.delete(menuId);
    w.project.playlists.delete(cafeId);
    w.project.links.delete(linkId);
    const before = w.project.writes().length;
    const again = await applyFiles(w);
    assert.equal(again.code, 0, again.stdout);
    assert.equal(again.json.data.applied.media.recreate, 1);
    assert.equal(again.json.data.applied.playlists.recreate, 1);
    assert.equal(again.json.data.applied.screens.recreate, 1);
    const after = await readMap(w);
    assert.notEqual(after.items["media:images/menu.png"].id, menuId);
    assert.notEqual(after.items["playlist:Cafe"].id, cafeId);
    assert.notEqual(after.items["screen:Cafe wall"].fleet_link_id, linkId);
    assert.equal(after.items["playlist:Lobby"].id, lobbyId);
    assert.deepEqual(w.project.writes().slice(before).map((write) => write.replace(/\/\w+\/commit$/, "/commit")).sort(), [
      "POST /api/fleet-links", "POST /api/media/move", "POST /api/media/uploads", "POST /api/media/uploads/commit", "POST /api/playlists",
    ].sort());
    // The recreated playlist points at the recreated media.
    const cafe = w.project.playlists.get(after.items["playlist:Cafe"].id)!;
    assert.equal((cafe.pages as Array<{ primitives: Array<{ selector: { media_id: string } }> }>)[0]!.primitives[0]!.selector.media_id, after.items["media:images/menu.png"].id);
    // Lobby still shows the media it was made with, and the old menu is gone: it was never rewritten.
    assert.ok(w.project.playlists.has(lobbyId));
  } finally {
    await w.cleanup();
  }
});

test("one item failing does not stop the rest: its dependents wait, the exit code follows the failure, and a rerun finishes", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    w.project.intercept = (req: TransportRequest) => (req.method === "POST" && req.path === "/api/media/uploads" && (req.body as { filename?: string }).filename === "intro.mp4"
      ? { status: 400, headers: { "content-type": "application/problem+json" }, body: { status: 400, code: "invalid_request", title: "Request refused", detail: "That video cannot be read." } }
      : undefined);
    const result = await applyFiles(w);
    assert.equal(result.code, 8);
    assert.equal(result.json.ok, true);
    assert.deepEqual(result.json.warnings.map((warning: { code: string }) => warning.code), ["migration_items_failed"]);
    assert.deepEqual(result.json.data.failed.map((item: { key: string; code: string; status: number }) => [item.key, item.code, item.status]), [["media:video/intro.mp4", "invalid_request", 400]]);
    assert.deepEqual(result.json.data.applied.media, { create: 3, reuse: 0, recreate: 0, waiting: 0, fail: 1 });
    assert.deepEqual(result.json.data.waiting.map((item: { key: string }) => item.key).sort(), ["playlist:Lobby", "screen:Front desk"]);
    assert.match(result.json.data.waiting[0].reason, /Its (media|playlist) has not been imported/);
    assert.equal(result.json.data.applied.playlists.create, 1, "Cafe does not use the video");
    assert.equal(result.json.data.applied.screens.create, 2);
    const map = await readMap(w);
    assert.equal(map.failed["media:video/intro.mp4"].code, "invalid_request");
    assert.equal(result.json.data.stopped, undefined);

    w.project.intercept = undefined;
    const again = await applyFiles(w);
    assert.equal(again.code, 0, again.stdout);
    assert.deepEqual(again.json.data.failed, []);
    assert.equal(again.json.data.applied.media.create, 1);
    assert.equal(again.json.data.applied.playlists.create, 1);
    assert.equal(again.json.data.applied.screens.create, 1);
    assert.equal(again.json.data.applied.media.reuse, 3);
    assert.deepEqual((await readMap(w)).failed, {});
  } finally {
    await w.cleanup();
  }
});

test("quota_exceeded stops the run with the same command to run again; the rest waits, and a resume completes", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    let declared = 0;
    w.project.intercept = (req: TransportRequest) => {
      if (req.method !== "POST" || req.path !== "/api/media/uploads") return undefined;
      declared += 1;
      return declared > 2 ? { status: 413, headers: { "content-type": "application/problem+json" }, body: { status: 413, code: "quota_exceeded", title: "Storage limit reached", detail: "The upload would exceed the plan's storage." } } : undefined;
    };
    const result = await w.h.invoke([...APPLY, "--concurrency", "1"]);
    assert.equal(result.code, 8, result.stdout);
    assert.equal(result.json.ok, true);
    const stopped = result.json.data.stopped;
    assert.equal(stopped.code, "quota_exceeded");
    assert.match(stopped.detail, /exceed the plan/);
    assert.match(stopped.next.command, /^screenrig migrate apply --dir \S+\/mig --concurrency 1 --no-transcode$/);
    assert.match(stopped.next.reason, /billing usage/);
    assert.equal(result.json.data.applied.media.create, 2);
    assert.equal(result.json.data.applied.playlists.create, 0, "nothing after the stop is written");
    assert.equal(w.project.playlists.size, 0);
    assert.equal(w.project.links.size, 0);
    assert.ok(result.json.data.waiting.some((item: { key: string; reason: string }) => item.key === "playlist:Lobby" && /stopped|not imported/.test(item.reason)));
    assert.deepEqual(result.json.data.failed, [], "a stop is not a per-item failure");

    w.project.intercept = undefined;
    const resumed = await w.h.invoke([...APPLY, "--concurrency", "1"]);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(resumed.json.data.applied.media.reuse, 2);
    assert.equal(resumed.json.data.applied.media.create, 2);
    assert.equal(w.project.media.size, 4, "no media was uploaded twice");
    assert.equal(w.project.links.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("a pending review (a Propose sign-in) stops the run and points at Manage access", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    w.project.intercept = (req: TransportRequest) => (req.method === "POST" && req.path === "/api/playlists"
      ? { status: 202, headers: {}, body: { status: "pending_review", review: { id: "rvw_X", url: "https://screenrig.ai/dashboard/reviews/rvw_X", kind: "playlist_change", subject: { id: "pl_x" } } } }
      : undefined);
    const result = await applyFiles(w);
    assert.equal(result.json.data.stopped.code, "pending_review");
    assert.equal(result.json.data.stopped.next.command, "screenrig login --access manage");
    assert.equal(w.project.links.size, 0);
  } finally {
    await w.cleanup();
  }
});

test("a map made for another project, API URL or vendor is migration_dir_mismatch and nothing is written", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    const base = { schema: "screenrig.migration-map/v1", api_url: "https://api.screenrig.ai", project_id: PROJECT_ID, vendor: "files", account: "files", seed: "s".repeat(64), tags: {}, items: {}, failed: {} };
    for (const [field, value, aspect] of [["project_id", "prj_OTHER", "project"], ["api_url", "https://api.stage.example.com", "API URL"], ["vendor", "xibo", "vendor"], ["account", "https://cms.example.com", "source account"]] as const) {
      await writeFile(path.join(w.dir, "map.json"), JSON.stringify({ ...base, [field]: value }));
      const dry = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
      assert.equal(dry.code, 2, field);
      assert.equal(dry.json.error.code, "migration_dir_mismatch");
      assert.match(dry.json.error.detail, new RegExp(`another ${aspect}`));
      const real = await applyFiles(w);
      assert.equal(real.json.error.code, "migration_dir_mismatch", field);
    }
    assert.deepEqual(w.project.writes(), []);
    assert.deepEqual((await readdir(w.dir)).sort(), ["map.json", "scan.json"], "no lock file is left");
  } finally {
    await w.cleanup();
  }
});

test("a lock held by a running process refuses the run; a lock whose process has ended is taken over", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await writeFile(path.join(w.dir, "map.json.lock"), String(process.pid));
    const held = await applyFiles(w);
    assert.equal(held.code, 2);
    assert.equal(held.json.error.code, "usage_error");
    assert.match(held.json.error.detail, new RegExp(`process ${process.pid}`));
    assert.deepEqual(w.project.writes(), []);
    const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    await writeFile(path.join(w.dir, "map.json.lock"), ended.stdout);
    const taken = await applyFiles(w);
    assert.equal(taken.code, 0, taken.stdout);
    await writeFile(path.join(w.dir, "map.json.lock"), "not a pid");
    assert.equal((await applyFiles(w)).code, 0, "a lock that holds no pid is stale");
    await assert.rejects(stat(path.join(w.dir, "map.json.lock")), { code: "ENOENT" });
  } finally {
    await w.cleanup();
  }
});

test("beyond the project's fleet link cap, placeholders stay unlinked, and each finished placeholder frees a slot", async () => {
  const w = await world({ linkCap: 2 });
  try {
    await scanFiles(w);
    const result = await applyFiles(w);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(result.json.data.placeholders.map((item: { source_id: string; state: string }) => [item.source_id, item.state]), [["Front desk", "linked"], ["Cafe wall", "linked"], ["Back office, east", "unlinked"]]);
    assert.equal(result.json.data.applied.screens.create, 3);
    assert.equal(w.project.links.size, 2);
    const map = await readMap(w);
    assert.equal(map.items["screen:Back office, east"], undefined, "an unlinked placeholder has no map entry yet");
    // A device opens the first link; the next apply finishes that screen and frees its slot for the third.
    const screen = w.project.openLink(map.items["screen:Front desk"].fleet_link_id, "ASSET-001");
    const freed = await applyFiles(w);
    assert.equal(freed.code, 0, freed.stdout);
    assert.deepEqual(freed.json.data.placeholders.map((item: { source_id: string; state: string }) => [item.source_id, item.state]), [["Front desk", "finished"], ["Cafe wall", "linked"], ["Back office, east", "linked"]]);
    assert.equal(w.project.links.size, 2);
    assert.equal(w.project.screens.get(screen.id)!.label, "Front desk");
  } finally {
    await w.cleanup();
  }
});

test("a dry run counts the project's 50 fleet links and says which placeholders will wait for a Player code", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    for (let n = 0; n < 49; n += 1) w.project.links.set(`flk_other${n}`, { id: `flk_other${n}`, label: `Other ${n}`, tags: [] });
    const dry = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
    assert.deepEqual(dry.json.data.placeholders, { linked: 1, unlinked: 2, paired: 0, finished: 0 });
    assert.deepEqual(dry.json.data.project.fleet_links, { used: 49, max: 50 });
    assert.deepEqual(w.project.writes(), []);
  } finally {
    await w.cleanup();
  }
});

test("a screen that opened its link is finished once: old name, time zone, map entry, and the used link deleted", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await applyFiles(w);
    const map = await readMap(w);
    const linkId = map.items["screen:Front desk"].fleet_link_id;
    const screen = w.project.openLink(linkId, "ASSET-001");
    const before = w.project.writes().length;
    const result = await applyFiles(w);
    assert.equal(result.code, 0, result.stdout);
    const stored = w.project.screens.get(screen.id)!;
    assert.equal(stored.label, "Front desk");
    assert.equal(stored.timezone, "America/Toronto");
    assert.equal(w.project.links.has(linkId), false, "the used link is deleted");
    assert.equal(w.project.links.size, 2);
    const after = await readMap(w);
    assert.deepEqual({ ...after.items["screen:Front desk"], at: undefined }, { fleet_link_id: linkId, screen_id: screen.id, finished: true, at: undefined });
    assert.deepEqual(result.json.data.placeholders[0], { source_id: "Front desk", name: "Front desk", screen_id: screen.id, state: "finished", fleet_link_id: linkId });
    assert.deepEqual(w.project.writes().slice(before), [`PATCH /api/screens/${screen.id}`, `DELETE /api/fleet-links/${linkId}`]);

    // Once: an edit made afterwards is not undone, and nothing is written again.
    stored.label = "Reception";
    const writes = w.project.writes().length;
    const again = await applyFiles(w);
    assert.equal(again.code, 0);
    assert.equal(w.project.writes().length, writes);
    assert.equal(stored.label, "Reception");
    assert.equal(again.json.data.placeholders[0].state, "finished");
  } finally {
    await w.cleanup();
  }
});

test("finishing a screen that fails on its last step is retried by the next apply, not marked finished", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await applyFiles(w);
    const linkId = (await readMap(w)).items["screen:Front desk"].fleet_link_id;
    const screen = w.project.openLink(linkId, "ASSET-001");
    w.project.intercept = (req: TransportRequest) => (req.method === "DELETE" && req.path === `/api/fleet-links/${linkId}`
      ? { status: 400, headers: { "content-type": "application/problem+json" }, body: { status: 400, code: "invalid_request", title: "Request refused", detail: "Not now." } }
      : undefined);
    const first = await applyFiles(w);
    assert.equal(first.code, 8);
    assert.deepEqual(first.json.data.failed.map((item: { key: string }) => item.key), ["screen:Front desk"]);
    assert.equal(w.project.screens.get(screen.id)!.label, "Front desk", "the name was already set");
    const mid = await readMap(w);
    assert.equal(mid.items["screen:Front desk"].finished, undefined);
    assert.equal(mid.items["screen:Front desk"].screen_id, undefined, "only a pair claim records a screen before the screen is finished");
    w.project.intercept = undefined;
    const second = await applyFiles(w);
    assert.equal(second.code, 0, second.stdout);
    assert.equal(w.project.links.has(linkId), false);
    assert.equal((await readMap(w)).items["screen:Front desk"].finished, true);
    assert.equal(second.json.data.placeholders[0].state, "finished");
  } finally {
    await w.cleanup();
  }
});

test("a group tag never equals a tag an existing screen already carries", async () => {
  const w = await world();
  try {
    w.project.addScreen("scr_existing", { tags: ["lobby", "Cafe"] });
    await scanFiles(w);
    const dry = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
    assert.deepEqual(dry.json.data.tags, { "group:Lobby": "Lobby2", "group:Ground floor": "GroundFloor" });
    await applyFiles(w);
    const front = [...w.project.links.values()].find((link) => link.label === "Front desk")!;
    assert.deepEqual(front.tags, ["Lobby2", "GroundFloor"]);
    assert.deepEqual((await readMap(w)).tags, { "group:Lobby": "Lobby2", "group:Ground floor": "GroundFloor" });
    // Allocations never change after the first apply, even when the other screen's tags do.
    w.project.screens.get("scr_existing")!.tags = [];
    await applyFiles(w);
    assert.equal((await readMap(w)).tags["group:Lobby"], "Lobby2");
  } finally {
    await w.cleanup();
  }
});

test("--only limits the kinds; dependents of an unselected kind wait until it exists", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    const first = await applyFiles(w, ["--only", "playlists,screens"]);
    assert.equal(first.code, 0, first.stdout);
    assert.equal(first.json.data.applied.media.create, 0);
    assert.deepEqual(first.json.data.applied.playlists, { create: 0, reuse: 0, recreate: 0, waiting: 2, fail: 0 });
    assert.equal(w.project.media.size, 0);
    assert.equal(w.project.playlists.size, 0);
    assert.equal(first.json.data.placeholders.filter((item: { state: string }) => item.state === "waiting").length, 2);
    assert.equal(first.json.data.placeholders.filter((item: { state: string }) => item.state === "linked").length, 1, "a screen with no default playlist does not wait");
    const media = await applyFiles(w, ["--only", "media"]);
    assert.equal(media.json.data.applied.media.create, 4);
    assert.equal(w.project.playlists.size, 0);
    const rest = await applyFiles(w, ["--only", "playlists,screens"]);
    assert.equal(rest.json.data.applied.playlists.create, 2);
    assert.equal(rest.json.data.applied.screens.create, 2);
    assert.equal(rest.json.data.applied.screens.reuse, 1);
    const bad = await applyFiles(w, ["--only", "media,nonsense"]);
    assert.equal(bad.code, 2);
    assert.match(bad.json.error.detail, /--only takes a comma-separated list of media, playlists, screens, schedules/);
  } finally {
    await w.cleanup();
  }
});

test("--folder uses an existing folder, --canvas sets plain playlists, --concurrency is bounded", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    w.project.folders.set("mfd_EXISTING", { id: "mfd_EXISTING", name: "Mine" });
    const result = await applyFiles(w, ["--folder", "mfd_EXISTING", "--canvas", "1280x720", "--concurrency", "2"]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(w.project.folders.size, 1);
    assert.ok([...w.project.media.values()].every((item) => item.folder_id === "mfd_EXISTING"));
    assert.equal(result.json.data.folder_id, "mfd_EXISTING");
    const cafe = [...w.project.playlists.values()].find((playlist) => playlist.name === "Cafe")!;
    assert.deepEqual((cafe.pages as Array<{ canvas: { width: number; height: number } }>)[0]!.canvas.width, 1280);
    assert.equal((await applyFiles(w, ["--concurrency", "9"])).json.error.code, "usage_error");
    assert.equal((await applyFiles(w, ["--canvas", "wide"])).json.error.code, "usage_error");
    const missing = await w.h.invoke([...APPLY, "--folder", "mfd_MISSING"]);
    assert.equal(missing.code, 4, "a folder that is not there is the server's not_found");
  } finally {
    await w.cleanup();
  }
});

test("apply with no scan names migrate scan; an unreadable choice of directory is explained", async () => {
  const w = await world();
  try {
    const none = await w.h.invoke(["migrate", "apply", "--dir", "nowhere"]);
    assert.equal(none.code, 2);
    assert.match(none.json.error.detail, /There is no scan in .*nowhere\. Run migrate scan first\./);
    assert.equal(none.json.error.next.command, "screenrig migrate scan --from VENDOR");
    const unknown = await w.h.invoke(["migrate", "apply"]);
    assert.match(unknown.json.error.detail, /There is no migration directory here/);
    await scanFiles(w);
    const found = await w.h.invoke(["migrate", "apply", "--dry-run"]);
    assert.equal(found.code, 2, "the directory is not the default name, so it is not found");
    await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE]);
    await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE, "--dir", "screenrig-migration-other"]);
    assert.match((await w.h.invoke(["migrate", "apply", "--dry-run"])).json.error.detail, /More than one migration directory/);
  } finally {
    await w.cleanup();
  }
});

// ---- a system with an API: downloads, groups, layouts and schedules -----------------------------------------

test("a vendor's media is downloaded with its key, uploaded, and the key leaves no trace in the directory", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const router = fixtureRouter();
    const result = await applyFixture(w, [], router);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(w.project.media.size, 3);
    assert.deepEqual(router.requests.map((request) => request.path).sort(), ["/api/library/download/1", "/api/library/download/2", "/api/library/download/4"]);
    assert.ok(router.requests.every((request) => request.authorization === `Bearer ${FIXTURE_TOKEN}`));
    for (const name of ["scan.json", "map.json"]) {
      const text = await readFile(path.join(w.dir, name), "utf8");
      assert.ok(!text.includes(FIXTURE_TOKEN), `${name} holds no key`);
    }
    assert.ok(!result.stdout.includes(FIXTURE_TOKEN));
    assert.ok(!result.stderr.includes(FIXTURE_TOKEN));
    assert.ok(!JSON.stringify(w.project.transport.calls).includes(FIXTURE_TOKEN), "nothing sent to screenRIG carries the key");
    // A rerun downloads nothing.
    const again = fixtureRouter();
    await applyFixture(w, [], again);
    assert.deepEqual(again.requests, []);
    // And with every media mapped, the key is not even needed.
    const keyless = await w.h.invoke(APPLY);
    assert.equal(keyless.code, 0, keyless.stdout);
  } finally {
    await w.cleanup();
  }
});

test("schedules become campaigns on the group tags, with exact windows, priority and bounds; what cannot is not made", async () => {
  const w = await world();
  try {
    w.project.addScreen("scr_existing", { tags: ["Cafe"] });
    await scanFixture(w);
    const result = await applyFixture(w);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(result.json.data.applied.schedules, { create: 3, reuse: 0, recreate: 0, waiting: 0, fail: 0 });
    const tags = (await readMap(w)).tags;
    assert.deepEqual(tags, { "group:g1": "LobbyScreens", "group:g2": "Cafe2", "screen:s3": "BackOffice" });
    const campaigns = sorted(w.project.campaigns.values(), (campaign) => String(campaign.name));
    const playlistId = (await readMap(w)).items["playlist:11"].id;
    assert.deepEqual(campaigns.map(({ id: _id, revision: _revision, paused: _paused, ...rest }) => rest), [
      { name: "Always at the café", playlist_id: playlistId, audience: { tag: "Cafe2" }, priority: 5 },
      { name: "Holiday", playlist_id: playlistId, audience: { tag: "BackOffice" }, from: "2026-12-24T09:00", until: "2026-12-26T09:00", priority: 20 },
      {
        name: "Weekday mornings", playlist_id: playlistId, audience: { tag: "LobbyScreens" }, from: "2026-11-02T00:00", until: "2026-12-19T00:00",
        windows: [{ days: ["mon", "tue", "wed", "thu", "fri"], start: "07:00", end: "11:00" }], priority: 10,
      },
    ]);
    // The screen that a schedule names alone carries its own tag, and the café screen got the collision-free one.
    const links = sorted(w.project.links.values(), (link) => String(link.label));
    assert.deepEqual(links.map((link) => [link.label, link.tags]), [["Back office", ["BackOffice"]], ["Café wall", ["Cafe2"]], ["Front desk", ["LobbyScreens"]]]);
    assert.ok(!campaigns.some((campaign) => campaign.name === "Monthly report"));
    const second = await applyFixture(w);
    assert.deepEqual(second.json.data.applied.schedules, { create: 0, reuse: 3, recreate: 0, waiting: 0, fail: 0 });
    assert.equal(w.project.campaigns.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("layouts become playlists and a screen showing one is placed with it", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    await applyFixture(w);
    const layout = [...w.project.playlists.values()].find((playlist) => playlist.name === "Split")!;
    const pages = layout.pages as Array<{ advance: unknown; primitives: Array<{ id: string; rect: unknown; primitive: string }> }>;
    assert.equal(pages.length, 2);
    assert.deepEqual(pages.map((page) => page.advance), [{ mode: "duration", after_ms: 6000 }, { mode: "duration", after_ms: 9000 }]);
    assert.deepEqual(pages[0]!.primitives.map((item) => [item.id, item.primitive]), [["zone_1", "image"], ["zone_2", "iframe"]]);
    const cafe = [...w.project.links.values()].find((link) => link.label === "Café wall")!;
    assert.equal(cafe.playlist_id, layout.id);
  } finally {
    await w.cleanup();
  }
});

test("campaign_limit_reached stops the run at the campaigns; the playlists and screens before it stand", async () => {
  const w = await world({ campaignCap: 1 });
  try {
    await scanFixture(w);
    const result = await applyFixture(w);
    assert.equal(result.json.data.stopped.code, "campaign_limit_reached");
    assert.equal(result.code, 5);
    assert.match(result.json.data.stopped.next.reason, /campaign delete/);
    assert.equal(w.project.campaigns.size, 1);
    assert.equal(result.json.data.applied.schedules.create, 1);
    assert.equal(result.json.data.applied.schedules.waiting, 2, "the refused one and the one after it");
    assert.equal(w.project.links.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("a plan without campaigns (feature_not_in_plan) stops the run at the campaigns; the playlists and screens before it stand", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    w.project.intercept = (req: TransportRequest) => (req.method === "POST" && req.path === "/api/campaigns"
      ? { status: 402, headers: { "content-type": "application/problem+json" }, body: { status: 402, code: "feature_not_in_plan", title: "This feature is not in the project's plan", detail: "Campaigns are part of Plus. This project is on Standard.", feature: "campaigns", plan: "standard", required_plan: "plus" } }
      : undefined);
    const result = await applyFixture(w);
    assert.equal(result.json.data.stopped.code, "feature_not_in_plan");
    assert.equal(result.code, 8);
    assert.equal(result.json.data.stopped.next.command, "screenrig project capabilities");
    assert.equal(w.project.campaigns.size, 0);
    assert.equal(w.project.links.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("the vendor refusing the key mid-run ends the run as vendor_refused with the command to run again", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const result = await applyFixture(w, [], fixtureRouter({ downloadStatus: { "2": 401 } }));
    assert.equal(result.code, 3, result.stdout);
    assert.equal(result.json.data.stopped.code, "vendor_refused");
    assert.match(result.json.data.stopped.detail, /Check FIXTURE_TOKEN/);
    assert.match(result.json.data.stopped.next.command, /^screenrig migrate apply --dir /);
    const resumed = await applyFixture(w);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(w.project.media.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("a file the vendor no longer has fails that media alone", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const result = await applyFixture(w, [], fixtureRouter({ downloadStatus: { "4": 404 } }));
    assert.equal(result.code, 8, "the exit code follows the failure, as media upload-batch does");
    assert.deepEqual(result.json.data.failed.map((item: { key: string; code: string }) => [item.key, item.code]), [["media:4", "vendor_not_found"]]);
    assert.equal(result.json.data.stopped, undefined);
    assert.equal(w.project.media.size, 2);
    assert.ok(result.json.data.waiting.some((item: { key: string }) => item.key === "playlist:10"));
  } finally {
    await w.cleanup();
  }
});

test("apply needs the vendor key only when a download is due", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const dry = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stdout);
    const missing = await w.h.invoke(APPLY);
    assert.equal(missing.code, 2);
    assert.match(missing.json.error.detail, /Fixture CMS needs a FIXTURE_TOKEN line/);
    const fromFile = path.join(w.cwd, "fixture.env");
    await writeFile(fromFile, `# fixture\nFIXTURE_TOKEN="${FIXTURE_TOKEN}"\n`);
    const ok = await w.h.invoke([...APPLY, "--credentials", fromFile], { vendorFetch: fixtureRouter().fetch });
    assert.equal(ok.code, 0, ok.stdout);
    assert.ok(!ok.stdout.includes(FIXTURE_TOKEN));
  } finally {
    await w.cleanup();
  }
});

test("originals the API cannot hand out come from --files by file name, with no vendor key at all", async () => {
  const w = await world();
  try {
    const bare = await w.h.invoke(["migrate", "scan", "--from", "fixture-local", "--dir", "bare"]);
    assert.equal(bare.code, 0, bare.stdout);
    assert.equal(bare.json.data.importable.media, 0);
    assert.deepEqual(bare.json.data.not_imported.filter((entry: { kind: string }) => entry.kind === "media").map((entry: { source_id: string }) => entry.source_id), ["a", "b", "c"]);
    assert.equal(bare.json.data.not_imported[0].next, "Download welcome.png from Local CMS into a folder and rerun migrate scan with --files DIR.");
    assert.equal(bare.json.data.importable.playlists, 0, "a playlist with no media is not importable");

    const scan = await w.h.invoke(["migrate", "scan", "--from", "fixture-local", "--files", SIGNAGE, "--dir", "mig"]);
    assert.equal(scan.code, 0, scan.stdout);
    assert.deepEqual(scan.json.data.importable.media, 2);
    assert.deepEqual(scan.json.data.not_imported.map((entry: { source_id: string; reason: string }) => [entry.source_id, entry.reason]), [
      ["c", "Local CMS does not hand out this file, and no file of that name is in --files."],
    ]);
    assert.ok(scan.json.data.lossy.some((entry: { kind: string; change: string }) => entry.kind === "playlist" && /1 item was left out because its media did not come over/.test(entry.change)));
    const stored = JSON.parse(await readFile(path.join(w.dir, "scan.json"), "utf8"));
    assert.deepEqual(stored.catalog.media.map((media: { id: string; local: string }) => [media.id, media.local]), [["a", "images/welcome.png"], ["b", "video/intro.mp4"]]);

    const result = await applyFiles(w);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(w.project.media.size, 2);
    assert.equal(w.project.playlists.size, 1);
    assert.deepEqual(sorted(w.project.media.values(), (item) => String(item.source_filename)).map((item) => item.source_filename), ["Intro.MP4", "Welcome.png"]);
  } finally {
    await w.cleanup();
  }
});

// ---- more than one import into one project ---------------------------------------------------------------------

test("a second import of the same names into one project leaves the first import's screens alone", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    await applyFiles(w);
    const first = await readMap(w);
    // A device opens the first import's link and is not finished yet.
    const firstScreen = w.project.openLink(first.items["screen:Front desk"].fleet_link_id, "ASSET-001");
    const writesBefore = w.project.writes().length;

    // A second directory imports an account that has a screen of the same name (Anthias calls its only screen "device").
    const scan = await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE, "--dir", "mig2"]);
    assert.equal(scan.code, 0, scan.stdout);
    const second = await w.h.invoke(["migrate", "apply", "--dir", "mig2", "--no-transcode"]);
    assert.equal(second.code, 0, second.stdout);

    const stored = w.project.screens.get(firstScreen.id)!;
    assert.equal(stored.label, "ASSET-001", "the first import's screen keeps the name its device gave it");
    assert.equal(stored.timezone, undefined);
    assert.ok(!w.project.writes().slice(writesBefore).some((write) => write === `PATCH /api/screens/${firstScreen.id}`), "nothing was written to the first import's screen");
    assert.equal(w.project.links.has(first.items["screen:Front desk"].fleet_link_id), true, "the first import's link is still there");

    const other = JSON.parse(await readFile(path.join(w.cwd, "mig2", "map.json"), "utf8"));
    assert.notEqual(other.items["screen:Front desk"].fleet_link_id, first.items["screen:Front desk"].fleet_link_id);
    assert.equal(other.items["screen:Front desk"].screen_id, undefined, "the second import's screen is still waiting");
    assert.equal(other.items["screen:Front desk"].finished, undefined);
    assert.deepEqual(second.json.data.placeholders.map((item: { source_id: string; state: string }) => [item.source_id, item.state]), [["Front desk", "linked"], ["Cafe wall", "linked"], ["Back office, east", "linked"]]);

    // The second import's own device pairs through the second link; the first import finishes its screen later.
    const secondScreen = w.project.openLink(other.items["screen:Front desk"].fleet_link_id, "ASSET-002");
    assert.equal((await w.h.invoke(["migrate", "apply", "--dir", "mig2", "--no-transcode"])).code, 0);
    assert.equal(w.project.screens.get(secondScreen.id)!.label, "Front desk");
    assert.equal(w.project.screens.get(firstScreen.id)!.label, "ASSET-001", "still untouched by the second import");
    assert.equal((await applyFiles(w)).code, 0);
    assert.equal(w.project.screens.get(firstScreen.id)!.label, "Front desk");
    assert.equal((await readMap(w)).items["screen:Front desk"].screen_id, firstScreen.id);
  } finally {
    await w.cleanup();
  }
});

test("a second import never reuses a tag that another import's screens or links carry", async () => {
  const w = await world();
  try {
    await scanFiles(w);
    // Screens and links that another import made carry migrated_from, and still keep their tags.
    w.project.addScreen("scr_other", { tags: ["Lobby"], fields: { migrated_from: "xibo:12" }, fleet_link_id: "flk_gone" });
    w.project.links.set("flk_other", { id: "flk_other", label: "Waiting", tags: ["GroundFloor"], fields: { migrated_from: "xibo:13" } });
    const dry = await w.h.invoke(["migrate", "apply", "--dir", "mig", "--dry-run"]);
    assert.deepEqual(dry.json.data.tags, { "group:Lobby": "Lobby2", "group:Ground floor": "GroundFloor2" });

    // The tags this import made stay its own on a rerun, even once its devices have paired with them.
    await applyFiles(w);
    const map = await readMap(w);
    const screen = w.project.openLink(map.items["screen:Front desk"].fleet_link_id, "ASSET-001");
    assert.deepEqual(screen.tags, ["Lobby2", "GroundFloor2"]);
    await applyFiles(w);
    assert.deepEqual((await readMap(w)).tags, { "group:Lobby": "Lobby2", "group:Ground floor": "GroundFloor2" });
    const third = await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE, "--dir", "mig3"]);
    assert.equal(third.code, 0);
    const later = await w.h.invoke(["migrate", "apply", "--dir", "mig3", "--dry-run"]);
    assert.deepEqual(later.json.data.tags, { "group:Lobby": "Lobby3", "group:Ground floor": "GroundFloor3" }, "the first import's screens and links reserve their tags from a third");
  } finally {
    await w.cleanup();
  }
});

// ---- a file that fails alone, and what ends the run -------------------------------------------------------------

test("one file address that no longer works fails that media alone, with the way back; a rerun finishes it", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const result = await applyFixture(w, [], fixtureRouter({ downloadRedirect: ["2"], cdnStatus: 403 }));
    assert.equal(result.code, 8, result.stdout);
    assert.equal(result.json.data.stopped, undefined, "an expired address is not a refusal of the key");
    assert.deepEqual(result.json.data.failed.map((item: { key: string; code: string }) => [item.key, item.code]), [["media:2", "vendor_file_gone"]]);
    assert.match(result.json.data.failed[0].detail, /sent no key.*migrate scan again to refresh the file addresses/);
    assert.equal(result.json.data.failed[0].next.command, "screenrig migrate scan --from fixture");
    assert.equal(w.project.media.size, 2, "the other two files came over");
    assert.ok(result.json.data.waiting.some((item: { key: string }) => item.key === "playlist:10"), "what needs the file waits");
    assert.equal(result.json.data.applied.screens.create >= 1, true, "the run went on past the media: the screen with no playlist was made");
    const resumed = await applyFixture(w);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(w.project.media.size, 3);
  } finally {
    await w.cleanup();
  }
});

test("an answer that is not a file fails that media alone", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const result = await applyFixture(w, [], fixtureRouter({ emptyDownloads: ["4"] }));
    assert.equal(result.json.data.stopped, undefined);
    assert.deepEqual(result.json.data.failed.map((item: { key: string; code: string }) => [item.key, item.code]), [["media:4", "vendor_bad_response"]]);
    assert.equal(result.code, 9, "the exit code follows the failure");
    assert.equal(w.project.media.size, 2);
    assert.equal(result.json.data.applied.playlists.create >= 1, true, "the run went on past the media");
  } finally {
    await w.cleanup();
  }
});

test("a lost network still ends the run, and a rerun continues", async () => {
  const w = await world();
  try {
    await scanFixture(w);
    const result = await applyFixture(w, ["--concurrency", "1"], fixtureRouter({ networkDown: ["2"] }));
    assert.equal(result.json.data.stopped.code, "vendor_unavailable");
    assert.match(result.json.data.stopped.detail, /\(ECONNREFUSED\)/);
    assert.equal(result.code, 10);
    assert.equal(w.project.playlists.size, 0, "nothing after the stop is written");
    const resumed = await applyFixture(w);
    assert.equal(resumed.code, 0, resumed.stdout);
    assert.equal(w.project.media.size, 3);
  } finally {
    await w.cleanup();
  }
});

// ---- the same original file for two media -------------------------------------------------------------------------

test("two media that name the same original file upload together and leave the original untouched", async () => {
  const w = await world();
  try {
    const scan = await w.h.invoke(["migrate", "scan", "--from", "fixture-shared", "--files", SIGNAGE, "--dir", "mig"]);
    assert.equal(scan.code, 0, scan.stdout);
    assert.equal(scan.json.data.importable.media, 2, JSON.stringify(scan.json.data.not_imported));
    const original = path.join(SIGNAGE, "images", "welcome.png");
    const before = await stat(original);
    const result = await applyFiles(w, ["--concurrency", "2"]);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(result.json.data.failed, []);
    assert.equal(w.project.media.size, 2);
    const after = await stat(original);
    assert.deepEqual([after.ctimeMs, after.mtimeMs, after.nlink], [before.ctimeMs, before.mtimeMs, before.nlink], "the original's inode was never linked, so its change time never moved");
  } finally {
    await w.cleanup();
  }
});

test("dashboard summaries keep source data local and match the scan through plan and import", async () => {
  const w = await world();
  try {
    const scan = await w.h.invoke(["migrate", "scan", "--from", "files", "--files", SIGNAGE, "--dir", "mig", "--summary"]);
    assert.equal(scan.code, 0, scan.stdout);
    const inventory = scan.json.data;
    assert.equal(inventory.schema, "screenrig.migration-summary/v1");
    assert.equal(inventory.step, "scan");
    assert.equal(inventory.importable.media, 4);
    assert.deepEqual(Object.keys(inventory).sort(), ["changed", "found", "importable", "omitted", "scanned_at", "schema", "step", "vendor"]);
    const plan = await applyFiles(w, ["--dry-run", "--summary"]);
    assert.equal(plan.code, 0, plan.stdout);
    assert.deepEqual(w.project.writes(), []);
    assert.equal(plan.json.data.step, "plan");
    assert.ok(plan.json.data.bytes > 0);
    assert.ok(plan.json.data.totals.create > 0);
    assert.equal(plan.json.data.pairing.pending, 3);
    const imported = await applyFiles(w, ["--summary"]);
    assert.equal(imported.code, 0, imported.stdout);
    assert.equal(imported.json.data.step, "apply");
    assert.ok(imported.json.data.totals.create > 0);
    assert.ok(imported.json.data.project_id);
    assert.equal(plan.json.data.project_id, imported.json.data.project_id);
    for (const result of [scan, plan, imported]) {
      assert.deepEqual(Object.keys(result.json).sort(), ["data", "ok", "warnings"]);
      assert.equal(result.json.data.scanned_at, inventory.scanned_at);
      assert.deepEqual(result.json.data.importable, inventory.importable);
      assert.doesNotMatch(result.stdout, /Lobby|Ground floor|\.mp4|\.png|scan\.json|fleet_link_id|source_id|https?:\/\//);
      assert.ok(!result.stdout.includes(w.cwd));
    }
  } finally {
    await w.cleanup();
  }
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApiClient } from "./client.js";
import { networkError } from "./problems.js";
import { processRuntime } from "./runtime.js";
import { publishScreen } from "./screen-publish.js";
import { FakeTransport, fakeSessionJwt } from "./transport/fake.js";

const response = (body: unknown) => ({ status: 200, headers: {}, body });
const alreadyPublished = (result: Awaited<ReturnType<typeof publishScreen>>) => "already_published" in result ? result.already_published : undefined;
type Failure = "create" | "assign" | "verify";

async function fixture(t: TestContext, prefix = "", failure?: Failure, count = 2) {
  const dir = await mkdtemp(path.join(tmpdir(), "publish-saved-cards-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = count === 2 ? ["FIRST", "SECOND"] : Array.from({ length: count }, (_, i) => String(i).padStart(3, "0"));
  const cards = names.map(name => ({
    id: `${prefix}crd_${name}`, revision: 1, params: { title: "Office", showTitles: true },
  }));
  const document = {
    name: "Rooms",
    pages: [...cards, cards[0]!].map((card, index) => ({
      id: `page-${index}`, canvas: { width: 1920, height: 1080, background: "#000000FF" },
      transition: { type: "crossfade", duration_ms: 200 }, advance: { mode: "duration", after_ms: 8000 }, primitives: [
        { id: "board", primitive: "card", card: card.id, layout: "full", content_fit: "fill" },
      ],
    })),
  };
  let screen = { id: `${prefix}scr_TEST`, revision: 7, playlist_id: undefined as string | undefined };
  let failed = false;
  const created = new Map<string, { id: string; revision: number; params: typeof cards[number]["params"][] }>();
  const control = { cardFailure: "" };
  const transport = new FakeTransport()
    .on("GET", "/api/project", () => response({ id: `${prefix}prj_TEST` }))
    .on("GET", `/api/screens/${screen.id}`, () => {
      if (failure === "verify" && screen.playlist_id && !failed) { failed = true; throw networkError("Verification interrupted"); }
      return response(screen);
    })
    .on("GET", /^\/api\/cards\//, req => {
      if (control.cardFailure === "network") throw networkError("Card read interrupted");
      if (control.cardFailure === "missing") return { status: 404, headers: {}, body: { code: "not_found", title: "Not found", status: 404 } };
      const card = cards.find(card => req.path === `/api/cards/${card.id}`)!;
      return response({ ...card, ...(control.cardFailure === "identity" ? { id: "crd_OTHER" } : {}), ...(control.cardFailure === "revision" ? { revision: 0 } : {}) });
    })
    .on("POST", "/api/playlists", req => {
      assert.deepEqual(req.body, document, "the backend still owns resolving card params");
      const key = req.headers!["idempotency-key"]!;
      if (!created.has(key)) created.set(key, {
        id: `${prefix}pl_TEST${created.size + 1}`, revision: 1, params: cards.map(card => structuredClone(card.params)),
      });
      if (failure === "create" && !failed) { failed = true; throw networkError("Create response lost"); }
      return response(created.get(key));
    })
    .on("PATCH", `/api/screens/${screen.id}`, req => {
      screen = { ...screen, revision: screen.revision + 1, playlist_id: (req.body as { playlist_id: string }).playlist_id };
      if (failure === "assign" && !failed) { failed = true; throw networkError("Assign response lost"); }
      return response(screen);
    });
  const options = {
    client: new ApiClient({ transport }), runtime: processRuntime(), configPath: path.join(dir, "config.json"),
    apiUrl: "https://api.screenrig.ai", screenId: screen.id, document,
  };
  return { options, cards, created, control, transport };
}

for (const prefix of ["", "development_", "qa_", "stage_"]) test(`republishing edited ${prefix || "production "}saved cards refreshes params without changing the document`, async t => {
  const f = await fixture(t, prefix);
  const input = JSON.stringify(f.options.document);
  const first = await publishScreen(f.options);
  assert.equal(alreadyPublished(await publishScreen(f.options)), true);
  assert.equal(f.created.size, 1, "unchanged saved cards reuse the completed publish");

  // The edited instance is on another page; the first instance occurs twice.
  Object.assign(f.cards[1]!, { revision: 2, params: { title: "Private rooms", showTitles: false } });
  const reads = f.transport.calls.filter(call => call.path.startsWith("/api/cards/")).length;
  const fresh = await publishScreen(f.options);
  assert.notEqual(fresh.playlist_id, first.playlist_id);
  assert.equal(alreadyPublished(fresh), undefined);
  assert.equal(fresh.assignment_verified, true);
  assert.equal(f.created.size, 2);
  assert.deepEqual([...f.created.values()].at(-1)!.params[1], { title: "Private rooms", showTitles: false });
  assert.equal(JSON.stringify(f.options.document), input);
  assert.equal(f.transport.calls.filter(call => call.path.startsWith("/api/cards/")).length - reads, 2, "one read per distinct saved card");
  assert.equal(alreadyPublished(await publishScreen(f.options)), true);
  assert.equal(f.created.size, 2);
  const journal = await readFile(fresh.journal, "utf8");
  assert.doesNotMatch(journal, /Private rooms|Office|showTitles/, "journals retain identities and revisions, never card settings");
});

test("completed journals from older CLIs reauthor saved cards once", async t => {
  const f = await fixture(t);
  const first = await publishScreen(f.options);
  const journal = JSON.parse(await readFile(first.journal, "utf8"));
  delete journal.cards;
  await writeFile(first.journal, JSON.stringify(journal), { mode: 0o600 });
  const fresh = await publishScreen(f.options);
  assert.notEqual(fresh.playlist_id, first.playlist_id);
  assert.equal(alreadyPublished(await publishScreen(f.options)), true);
  assert.equal(f.created.size, 2);
});

for (const failure of ["create", "assign", "verify"] as const) test(`saved-card publishes recover a lost ${failure} response without duplicating writes`, async t => {
  const f = await fixture(t, "", failure);
  await assert.rejects(() => publishScreen(f.options));
  // Even a separate edit must not change an incomplete write's recovery keys.
  if (failure !== "verify") f.cards[1]!.revision++;
  const resumed = await publishScreen(f.options);
  assert.equal(resumed.playlist_id, "pl_TEST1");
  assert.equal(f.created.size, 1);
  assert.equal(f.transport.calls.filter(call => call.method === "PATCH").length, 1);
  assert.equal(new Set(f.transport.calls.filter(call => call.method === "POST").map(call => call.headers!["idempotency-key"])).size, 1);
  if (failure === "verify") f.cards[1]!.revision++;
  assert.equal((await publishScreen(f.options)).playlist_id, "pl_TEST2", "the next completed-publish check detects the edit");
});

for (const cardFailure of ["network", "missing", "identity", "revision"]) test(`a ${cardFailure} card read cannot report a completed publish as current`, async t => {
  const f = await fixture(t);
  const first = await publishScreen(f.options);
  const journal = await readFile(first.journal, "utf8");
  const writes = f.transport.calls.filter(call => call.method !== "GET").length;
  f.control.cardFailure = cardFailure;
  await assert.rejects(() => publishScreen(f.options));
  assert.equal(f.transport.calls.filter(call => call.method !== "GET").length, writes);
  assert.equal(await readFile(first.journal, "utf8"), journal);
  f.control.cardFailure = "";
  assert.equal(alreadyPublished(await publishScreen(f.options)), true);
});

test("saved-card edits still require the intended screen revision before creating a fresh playlist", async t => {
  const f = await fixture(t);
  const options = { ...f.options, revision: "7" };
  await publishScreen(options);
  assert.equal(alreadyPublished(await publishScreen(options)), true);
  f.cards[1]!.revision++;
  await assert.rejects(() => publishScreen(options), (error: any) => error.problem.code === "revision_conflict" && error.problem.status === 412);
  assert.equal(f.created.size, 1);
  assert.equal(f.transport.calls.filter(call => call.method === "PATCH").length, 1);
});

test("a large saved-card publish and each replay check one fresh page of revisions", async t => {
  const f = await fixture(t, "", undefined, 60);
  f.transport.on("GET", "/api/cards", req => {
    assert.equal(req.query, undefined);
    return response({ items: f.cards.map(card => ({ ...card, project_id: "prj_TEST" })).reverse(), next_cursor: "more" });
  });
  const first = await publishScreen(f.options);
  const journal = JSON.parse(await readFile(first.journal, "utf8"));
  assert.deepEqual(journal.cards, f.cards.map(({ id, revision }) => ({ id, revision })));
  assert.equal(alreadyPublished(await publishScreen(f.options)), true);
  f.cards[59]!.revision++;
  assert.notEqual((await publishScreen(f.options)).playlist_id, first.playlist_id);
  assert.equal(f.transport.calls.filter(req => req.path === "/api/cards").length, 3);
  assert.equal(f.transport.calls.filter(req => req.path.startsWith("/api/cards/")).length, 0);
  assert.equal(f.created.size, 2);
});

test("unresolved, ambiguous or invalid card rows use ordered detail reads and preserve the completed journal on failure", async t => {
  const f = await fixture(t, "", undefined, 8);
  const items = f.cards.map(card => ({ ...card, project_id: "prj_TEST" }));
  items[2]!.project_id = "prj_OTHER";
  items[3]!.revision = 0;
  items.pop();
  items.push({ ...items[6]!, revision: 2 });
  f.transport.on("GET", "/api/cards", () => response({ items, next_cursor: "more" }));
  const first = await publishScreen(f.options);
  assert.deepEqual(f.transport.calls.filter(req => req.path.startsWith("/api/cards/")).map(req => req.path),
    [2, 3, 6, 7].map(i => "/api/cards/" + f.cards[i]!.id));
  const before = await readFile(first.journal, "utf8");
  f.control.cardFailure = "missing";
  await assert.rejects(() => publishScreen(f.options), (error: any) => error.problem.status === 404);
  assert.equal(await readFile(first.journal, "utf8"), before);
  assert.equal(f.created.size, 1);
});

test("small sets and ambiguous project grants only read saved cards by id", async t => {
  for (const count of [7, 8]) {
    const f = await fixture(t, "", undefined, count);
    if (count === 8) f.options.client = new ApiClient({ transport: f.transport,
      token: fakeSessionJwt({ exp: 4_000_000_000, projects: { prj_TEST: [], prj_OTHER: [] } }) });
    await publishScreen(f.options);
    assert.equal(f.transport.calls.filter(req => req.path.startsWith("/api/cards/")).length, count);
  }
});

test("a refused card summary can wait once before a safe read with no journal writes on repeated refusal", async t => {
  const f = await fixture(t, "", undefined, 8);
  const sleeps: number[] = [];
  let calls = 0;
  f.options.runtime.sleep = async ms => { sleeps.push(ms); };
  f.transport.on("GET", "/api/cards", () => ({
    status: 429, headers: { "retry-after": String(++calls) }, body: { status: 429, code: "rate_limited", title: "Rate limited" },
  }));
  await assert.rejects(() => publishScreen(f.options), (error: any) => error.problem.retry_after_seconds === 2);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(f.created.size, 0);
  assert.equal(f.transport.calls.every(req => req.method === "GET"), true);
});

test("card reads leave room for publish without replaying writes or bypassing a revision guard", async t => {
  for (const mode of ["wait", "stale", "timeout", "verify"]) {
    const f = await fixture(t, "", undefined, 8);
    f.transport.on("GET", "/api/cards", () => response({ items: [], next_cursor: "unrelated" }));
    const request = f.transport.request.bind(f.transport);
    const waits: number[] = [];
    let now = Date.now(), verify = 0;
    f.options.runtime.now = () => new Date(now);
    f.options.runtime.sleep = async ms => { waits.push(ms); now += ms; };
    f.transport.request = async req => {
      if (req.path === "/api/screens/scr_TEST" && req.method === "GET") {
        if (mode === "stale" && waits.length) return response({ id: "scr_TEST", revision: 8 });
        if (mode === "verify" && f.created.size && ++verify === 1) {
          return { status: 429, headers: { "retry-after": "3" }, body: { code: "rate_limited", status: 429, title: "Rate limited" } };
        }
      }
      const result = await request(req);
      if (mode !== "verify" && req.path === "/api/cards/crd_007") result.headers.ratelimit = '"api-request-org-minute";r=2;t=3';
      return result;
    };
    const publish = () => publishScreen({ ...f.options, revision: "7", timeoutMs: mode === "timeout" ? 2000 : undefined });
    if (mode === "stale" || mode === "timeout") {
      await assert.rejects(publish, (err: any) => err.problem.code === (mode === "timeout" ? "timeout" : "revision_conflict"));
      assert.equal(f.transport.calls.every(req => req.method === "GET"), true);
    } else {
      assert.equal((await publish()).assignment_verified, true);
      assert.equal(f.transport.calls.filter(req => req.method === "POST").length, 1);
      assert.equal(f.transport.calls.filter(req => req.method === "PATCH").length, 1);
    }
    assert.deepEqual(waits, mode === "timeout" ? [] : [3000]);
  }
});

test("publish pacing keeps a near-empty budget that answers before the other card reads", async t => {
  const f = await fixture(t, "", undefined, 8);
  f.transport.on("GET", "/api/cards", () => response({ items: [], next_cursor: "unrelated" }));
  const request = f.transport.request.bind(f.transport);
  const waits: number[] = [];
  let now = Date.now();
  f.options.runtime.now = () => new Date(now);
  f.options.runtime.sleep = async ms => { waits.push(ms); now += ms; };
  // The other card reads answer only after the low-budget answer has been handled.
  let release!: () => void;
  const lowAnswered = new Promise<void>(resolve => { release = resolve; });
  f.transport.request = async req => {
    if (req.path === "/api/cards/crd_000") {
      const result = await request(req);
      result.headers.ratelimit = '"api-request-org-minute";r=2;t=3';
      setTimeout(release, 20);
      return result;
    }
    if (req.path.startsWith("/api/cards/")) await lowAnswered;
    return request(req);
  };
  assert.equal((await publishScreen(f.options)).assignment_verified, true);
  assert.deepEqual(waits, [3000]);
});

test("playback polling retries a short refusal once within the remaining wait, without replaying writes", async t => {
  for (const mode of ["ready", "at deadline", "last poll", "repeated", "long"]) {
    const f = await fixture(t);
    const request = f.transport.request.bind(f.transport);
    const sleeps: number[] = [];
    let now = Date.now(), reads = 0;
    f.options.runtime.now = () => new Date(now);
    f.options.runtime.sleep = async ms => { sleeps.push(ms); now += ms; };
    f.transport.request = async req => {
      if (req.method !== "GET" || req.path !== "/api/screens/scr_TEST" || ++reads === 1) return request(req);
      if (reads === 3 || mode === "repeated" && reads === 4) {
        const seconds = mode === "long" ? 61 : reads === 3 ? 4 : 2;
        return { status: 429, headers: { "retry-after": String(seconds) }, body: { status: 429, code: "rate_limited", title: "Rate limited" } };
      }
      const playlist = { id: "pl_TEST1", revision: 1 };
      return response({ id: "scr_TEST", playlist_id: playlist.id, revision: 8, online: true,
        manifest_upgrade: reads === 2 ? { state: "preparing" }
          : { state: "current", active_playlist: playlist, desired_revision: "man_1", active_revision: "man_1" } });
    };
    const timeoutMs = mode === "at deadline" ? 6000 : mode === "last poll" ? 2000 : 120_000;
    const publish = () => publishScreen({ ...f.options, wait: { timeoutMs, pollMs: 2000 } });
    if (mode === "ready") {
      const result = await publish();
      assert.equal(result.playback_verified, true);
      assert.ok("playback" in result);
      assert.equal(result.playback.waited_ms, 6000);
    } else {
      await assert.rejects(publish, (error: any) => error.problem.retry_after_seconds === (mode === "repeated" ? 2 : mode === "long" ? 61 : 4));
    }
    assert.deepEqual(sleeps, mode === "ready" || mode === "repeated" ? [2000, 4000] : [2000]);
    assert.deepEqual(f.transport.calls.filter(req => req.method !== "GET").map(req => req.method), ["POST", "PATCH"]);
  }
});

test("publish reserves one catalogue read per distinct inline type alongside saved-card details", async t => {
  for (const mode of ["wait", "exact", "stale", "timeout"]) {
    // One screen, one unrelated first page and 55 older cards leave three
    // requests. The two schemas would put assignment at request 61.
    const f = await fixture(t, "", undefined, mode === "exact" ? 53 : 55);
    const pages = f.options.document.pages;
    for (const card of ["text", "clock", "text"]) {
      const page = structuredClone(pages[0]!);
      page.id = "page-" + pages.length;
      page.primitives[0]!.card = card;
      pages.push(page);
    }
    f.transport.on("GET", "/api/cards", () => response({ items: [], next_cursor: "more" }));
    f.transport.on("GET", /^\/api\/card-types\//, req => response({
      id: req.path.split("/").at(-1), major: 1, layouts: ["full"], params_schema: { type: "object" },
    }));
    const request = f.transport.request.bind(f.transport);
    const waits: number[] = [];
    let spent = 0, now = Date.now();
    f.options.runtime.now = () => new Date(now);
    f.options.runtime.sleep = async ms => { waits.push(ms); now += ms; spent = 0; };
    f.transport.request = async req => {
      if (req.path === "/api/project") return request(req);
      if (++spent > 60) return { status: 429, headers: { "retry-after": "4" }, body: { code: "rate_limited", status: 429, title: "Rate limited" } };
      if (mode === "stale" && waits.length && req.path === "/api/screens/scr_TEST") return response({ id: "scr_TEST", revision: 8 });
      const result = await request(req);
      result.headers.ratelimit = `"api-request-org-minute";r=${60 - spent};t=4, "api-request-org";r=75;t=800`;
      return result;
    };
    const publish = () => publishScreen({ ...f.options, revision: "7", timeoutMs: mode === "timeout" ? 4000 : undefined });
    if (mode === "timeout" || mode === "stale") {
      await assert.rejects(publish, (error: any) => error.problem.code === (mode === "timeout" ? "timeout" : "revision_conflict"));
      assert.equal(f.created.size, 0);
    } else {
      assert.equal((await publish()).assignment_verified, true);
      assert.deepEqual(f.transport.calls.filter(req => req.method !== "GET").map(req => req.method), ["POST", "PATCH"]);
      assert.equal(f.transport.calls.filter(req => req.path.startsWith("/api/card-types/")).length, 2);
    }
    assert.deepEqual(waits, mode === "timeout" || mode === "exact" ? [] : [4000]);
  }
});

test("publish reads its saved cards together, then its inline card types together", async t => {
  const f = await fixture(t, "", undefined, 3);
  const pages = f.options.document.pages;
  for (const card of ["text", "clock"]) {
    const page = structuredClone(pages[0]!);
    page.id = "page-" + pages.length;
    page.primitives[0]!.card = card;
    pages.push(page);
  }
  f.transport.on("GET", /^\/api\/card-types\//, req => response({
    id: req.path.split("/").at(-1), major: 1, layouts: ["full"], params_schema: { type: "object" },
  }));
  // Each read of a group answers once the whole group has started, or after a second: a read that waited marks the group as sequential.
  const groups = { "/api/cards/": { expected: 3, started: 0, waited: false, all: () => {}, ready: Promise.resolve() },
    "/api/card-types/": { expected: 2, started: 0, waited: false, all: () => {}, ready: Promise.resolve() } };
  for (const group of Object.values(groups)) group.ready = new Promise<void>(resolve => { group.all = resolve; });
  const request = f.transport.request.bind(f.transport);
  f.transport.request = async req => {
    const group = Object.entries(groups).find(([prefix]) => req.path.startsWith(prefix))?.[1];
    if (group) {
      if (++group.started === group.expected) group.all();
      const timedOut = await Promise.race([group.ready.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), 1000))]);
      group.waited ||= timedOut;
    }
    return request(req);
  };
  const result = await publishScreen(f.options);
  assert.equal(result.assignment_verified, true);
  assert.deepEqual(Object.values(groups).map(({ started, waited }) => ({ started, waited })), [{ started: 3, waited: false }, { started: 2, waited: false }]);
  const journal = JSON.parse(await readFile(result.journal, "utf8"));
  assert.deepEqual(journal.cards, f.cards.map(({ id, revision }) => ({ id, revision })), "the journal keeps the cards in id order");
});

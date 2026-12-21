import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { Ajv } from "ajv";
import { ApiClient } from "./client.js";
import { cardProperties, validatePlaylistCards, type CardDetails } from "./cards.js";
import { commandHelp } from "./help-tree.js";
import { parseArgv } from "./argv.js";
import { run } from "./main.js";
import { processRuntime } from "./runtime.js";
import { FakeTransport, fakeSessionJwt } from "./transport/fake.js";
import { networkError } from "./problems.js";
import { publishScreen } from "./screen-publish.js";
import { editablePlaylist } from "./playlist-authoring.js";
import { validatePlaylistWriteSemantics } from "./generated/playlist-write-semantics.js";

const details: CardDetails = {
  id: "menu", major: 1, version: "1.0.0", tier: "core", layouts: ["full", "free", "center", "wide", "header", "footer", "corner", "chip", "strip"], feed: "",
  params_schema: { type: "object", additionalProperties: false, required: ["sections"],
    $defs: { rows: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", additionalProperties: false, required: ["title"], properties: { title: { type: "string", maxLength: 30 } } } } },
    properties: { theme: { type: "string", enum: ["neomustard"], default: "neomustard" }, title: { type: "string", maxLength: 40, default: "Menu" }, sections: { $ref: "#/$defs/rows", dynamic: true } } },
  data_schema: { type: "object", additionalProperties: false, required: ["sections"], properties: { sections: { type: "array", minItems: 1, maxItems: 3 } } },
  example: { id: "menu", primitive: "card", card: "menu", params: { title: "Menu", sections: [{ title: "Lunch" }] }, layout: "center", content_fit: "fill" },
};
const ok = (body: unknown, headers: Record<string, string> = {}) => ({ status: 200, headers, body });
const summary = (id: string, category = "food", tags = ["menu"]) => ({ id, title: id, short: "Live details", category, tags, tier: "core", layouts: ["full", "center"], majors: [1] });

async function fixture(t: TestContext, enrolled = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "screenrig-cards-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = dir + "/config.json";
  if (enrolled) await writeFile(config, JSON.stringify({ api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example", token: "test-token" }), { mode: 0o600 });
  const transport = new FakeTransport();
  async function invoke(argv: string[], input?: string) {
    let stdout = "", stderr = "";
    const code = await run({ ...processRuntime(), argv: ["--config", config, ...argv], settings: {}, cwd: () => dir, transport,
      now: () => new Date("2026-10-15T12:00:00Z"), sleep: async () => { throw new Error("Feed must not loop or sleep"); },
      stdin: input === undefined ? undefined : Readable.from([input]), isStdinTty: () => input === undefined,
      stdout: new Writable({ write(chunk, _encoding, done) { stdout += chunk; done(); } }),
      stderr: new Writable({ write(chunk, _encoding, done) { stderr += chunk; done(); } }),
    });
    return { code, stdout, stderr, body: argv.includes("--human") ? undefined : JSON.parse(stdout) };
  }
  return { dir, config, transport, invoke };
}

test("cards list returns catalogue metadata and combines local tag/category filters", async t => {
  const f = await fixture(t);
  const cards = [summary("menu"), summary("clock", "information", ["time"]), summary("specials", "food", ["menu", "daily"])];
  f.transport.on("GET", "/api/card-types", request => { assert.equal(request.query, undefined); return ok({ cards }); });
  assert.deepEqual((await f.invoke(["cards", "list"])).body.data.cards, cards);
  assert.deepEqual((await f.invoke(["cards", "list", "--tag", "daily", "--category", "food"])).body.data.cards, [cards[2]]);
  assert.deepEqual((await f.invoke(["cards", "list", "--category", "missing"])).body.data.cards, []);
});

test("cards show preserves schemas, splits properties and prints limits/defaults and placement", async t => {
  const f = await fixture(t);
  f.transport.on("GET", "/api/card-types/menu", () => ok(details));
  const result = await f.invoke(["cards", "show", "menu"]);
  assert.equal(result.code, 0);
  assert.deepEqual(result.body.data.params_schema, details.params_schema);
  assert.deepEqual(result.body.data.data_schema, details.data_schema);
  assert.equal(result.body.data.tier, "core");
  assert.deepEqual(result.body.data.layouts, details.layouts);
  assert.deepEqual(result.body.data.example, details.example);
  assert.equal(result.body.data.properties.static.title.schema.default, "Menu");
  assert.equal(result.body.data.properties.dynamic.sections.schema.maxItems, 3);
  assert.equal(result.body.data.properties.dynamic.sections.required, true);
  const human = await f.invoke(["--human", "cards", "show", "menu"]);
  assert.match(human.stdout, /static properties:[\s\S]*dynamic properties:[\s\S]*maxItems[\s\S]*example placement:/);
  const feed = { ...details, feed: "screenrig.weather/v1" };
  assert.equal(cardProperties(feed).static.theme.schema.default, "neomustard");
});

test("unknown cards preserve card_not_found and exit 4", async t => {
  const f = await fixture(t);
  f.transport.on("GET", "/api/card-types/unknown", () => ({ status: 404, headers: {}, body: { code: "card_not_found", title: "Card not found", status: 404 } }));
  const result = await f.invoke(["cards", "show", "unknown"]);
  assert.equal(result.code, 4); assert.equal(result.body.error.code, "card_not_found");
});

test("feeds get covers each family, maps query names and returns fetchedAt/attribution", async t => {
  const f = await fixture(t);
  const doc = { schema: "screenrig.weather/v1", fetchedAt: "2026-10-15T11:58:00Z", attribution: { text: "Data provider" } };
  const cases: Array<[string, string[], Record<string, string>]> = [
    ["weather", ["--lat", "49.25", "--lon", "-123"], { lat: "49.25", lon: "-123" }],
    ["airquality", ["--lat", "0", "--lon", "0"], { lat: "0", lon: "0" }],
    ["alerts", ["--lat", "-90", "--lon", "180"], { lat: "-90", lon: "180" }],
    ["rates", ["--base", "EUR"], { base: "EUR" }],
    ["crypto", ["--symbols", "btc,eth", "--currency", "usd"], { symbols: "btc,eth", currency: "usd" }],
    ["earthquakes", ["--lat", "49", "--lon", "-123", "--radius-km", "500"], { lat: "49", lon: "-123", radius_km: "500" }],
    ["headlines", ["--url", "https://example.com/rss.xml"], { url: "https://example.com/rss.xml" }],
  ];
  for (const [family, flags, query] of cases) {
    f.transport.on("GET", `/api/feeds/${family}`, request => { assert.deepEqual(request.query, query); return ok(doc, { "screenrig-feed-key": `feed:${family}.v1:example` }); });
    const result = await f.invoke(["feeds", "get", family, ...flags]);
    assert.equal(result.code, 0, result.stdout); assert.equal(result.body.data.fetchedAt, doc.fetchedAt); assert.deepEqual(result.body.data.attribution, doc.attribution);
  }
});

test("feeds get sends earthquake, cyclone and CAP filters, repeating the repeatable flags", async t => {
  const f = await fixture(t);
  const doc = { schema: "screenrig.cap/v1", fetchedAt: "2026-10-15T11:58:00Z", attribution: { text: "Data provider" } };
  const cases: Array<[string, string[], Record<string, string>, Record<string, string[]> | undefined]> = [
    ["earthquakes", ["--lat", "49", "--lon", "-123", "--min-magnitude", "4.5", "--hours", "72"], { lat: "49", lon: "-123", min_magnitude: "4.5", hours: "72" }, undefined],
    ["cyclones", [], {}, undefined],
    ["cyclones", ["--basins", "at,EP"], { basins: "at,EP" }, undefined],
    ["cyclones", ["--lat", "25", "--lon", "-80", "--radius-km", "800", "--basins", "at"], { lat: "25", lon: "-80", radius_km: "800", basins: "at" }, undefined],
    ["cap", ["--lat", "49.25", "--lon", "-123"], { lat: "49.25", lon: "-123" }, undefined],
    ["cap", ["--url", "https://example.com/a.xml?bbox=1,2", "--url", "https://example.com/b.xml"], {}, { url: ["https://example.com/a.xml?bbox=1,2", "https://example.com/b.xml"] }],
    ["cap", ["--url", "https://example.com/a.xml", "--public", "--lat", "49.25", "--lon", "-123"], { public: "true", lat: "49.25", lon: "-123" }, { url: ["https://example.com/a.xml"] }],
    [
      "cap",
      [
        "--lat", "47.6", "--lon", "-122.3", "--geocode", "UGC:WAC033", "--geocode", "SAME:053033",
        "--min-severity", "moderate", "--max-severity", "extreme", "--min-urgency", "expected", "--min-certainty", "likely",
        "--event", "*Warning", "--event", "Flood Watch", "--exclude-event", "Test*", "--sender", "w-nws.webmaster@noaa.gov",
        "--status", "Actual", "--status", "Exercise", "--scope", "Public", "--language", "fr-CA", "--language", "en", "--area-unknown", "show",
      ],
      { lat: "47.6", lon: "-122.3", min_severity: "moderate", max_severity: "extreme", min_urgency: "expected", min_certainty: "likely", area_unknown: "show" },
      {
        geocode: ["UGC:WAC033", "SAME:053033"], event: ["*Warning", "Flood Watch"], exclude_event: ["Test*"], sender: ["w-nws.webmaster@noaa.gov"],
        status: ["Actual", "Exercise"], scope: ["Public"], language: ["fr-CA", "en"],
      },
    ],
  ];
  let expected: { query: Record<string, string>; repeated: Record<string, string[]> | undefined } = { query: {}, repeated: undefined };
  for (const family of ["earthquakes", "cyclones", "cap"]) {
    f.transport.on("GET", `/api/feeds/${family}`, request => {
      assert.deepEqual(request.query, expected.query);
      assert.deepEqual(request.queryRepeated, expected.repeated);
      return ok(doc, { "screenrig-feed-key": `feed:${family}:example` });
    });
  }
  for (const [family, flags, query, repeated] of cases) {
    expected = { query, repeated };
    const result = await f.invoke(["feeds", "get", family, ...flags]);
    assert.equal(result.code, 0, `${family} ${flags.join(" ")}: ${result.stdout}`);
    assert.equal(result.body.data.fetchedAt, doc.fetchedAt);
  }
  assert.equal(f.transport.calls.length, cases.length);
});

test("feeds get refuses CAP, cyclone and earthquake flags that break their rules before any request", async t => {
  const f = await fixture(t);
  const refused: Array<[string[], RegExp]> = [
    [["cap"], /cap requires --url, or --lat and --lon/],
    [["cap", "--public"], /--public requires --lat and --lon/],
    [["cap", "--url", "https://example.com/a.xml", "--public"], /--public requires --lat and --lon/],
    [["cap", "--url", "https://example.com/a.xml", "--geocode", "UGC:WAC033"], /--geocode requires --lat and --lon/],
    [["cap", "--lat", "1", "--lon", "1", "--geocode", "WAC033"], /--geocode takes NAME:VALUE/],
    [["cap", "--lat", "1", "--lon", "1", "--geocode", ":WAC033"], /--geocode takes NAME:VALUE/],
    [["cap", "--lat", "1", "--lon", "1", "--geocode", "UGC:"], /--geocode takes NAME:VALUE/],
    [["cap", ...Array.from({ length: 6 }, (_, index) => ["--url", `https://example.com/${index}.xml`]).flat()], /at most 5 CAP source URLs/],
    [["cap", "--lat", "1", "--lon", "1", "--min-severity", "catastrophic"], /min-severity/],
    [["cap", "--lat", "1", "--lon", "1", "--status", "Draft"], /--status must be one of Actual, Exercise, Test, System/],
    [["cap", "--lat", "1", "--lon", "1", "--scope", "Secret"], /--scope must be one of Public, Restricted, Private/],
    [["cap", "--lat", "1", "--lon", "1", "--area-unknown", "maybe"], /area-unknown/],
    [["cap", "--lat", "1", "--lon", "1", "--event", "x".repeat(121)], /--event takes values of at most 120 characters/],
    [["cap", "--lat", "1", "--lon", "1", "--radius-km", "100"], /--radius-km does not apply to cap/],
    [["cap", "--url", "https://example.com/a.xml", "--min-magnitude", "3"], /--min-magnitude does not apply to cap/],
    [["weather", "--lat", "1", "--lon", "1", "--min-severity", "minor"], /--min-severity does not apply to weather/],
    [["weather", "--lat", "1", "--lon", "1", "--hours", "5"], /--hours does not apply to weather/],
    [["headlines", "--url", "https://example.com/a.xml", "--url", "https://example.com/b.xml"], /headlines takes one --url/],
    [["cyclones", "--lat", "25", "--lon", "-80"], /cyclones takes --lat, --lon and --radius-km together/],
    [["cyclones", "--radius-km", "800"], /--radius-km requires --lat and --lon/],
    [["cyclones", "--basins", "xx"], /--basins takes a comma-separated list of at, ep, cp, wp/],
    [["cyclones", "--basins", "all"], /--basins takes a comma-separated list/],
    [["cyclones", "--url", "https://example.com/a.xml"], /--url does not apply to cyclones/],
    [["earthquakes", "--lat", "1", "--lon", "1", "--min-magnitude", "10"], /--min-magnitude must be a number from 0 to 9/],
    [["earthquakes", "--lat", "1", "--lon", "1", "--hours", "0"], /--hours must be a number from 1 to 168/],
    [["earthquakes", "--lat", "1", "--lon", "1", "--hours", "169"], /--hours must be a number from 1 to 168/],
    [["earthquakes", "--lat", "1", "--lon", "1", "--basins", "at"], /--basins does not apply to earthquakes/],
  ];
  for (const [argv, message] of refused) {
    const result = await f.invoke(["feeds", "get", ...argv]);
    assert.equal(result.code, 2, `${argv.join(" ")}: ${result.stdout}`);
    assert.match(result.body.error.detail, message, argv.join(" "));
  }
  assert.equal(f.transport.calls.length, 0);
});

test("feeds get help names the new families, choices, repeatable flags and relationships", () => {
  const help = commandHelp(["feeds", "get"]);
  const option = (name: string) => help.options.find(candidate => candidate.name === name);
  assert.deepEqual(help.arguments[0]!.choices, ["weather", "airquality", "alerts", "rates", "crypto", "earthquakes", "cyclones", "headlines", "cap",
    "tides", "launches", "drugalerts", "respiratory", "almanac", "outdoorsafety", "departures", "bikeshare"]);
  for (const name of ["--min-magnitude", "--hours", "--basins", "--public", "--geocode", "--min-severity", "--max-severity", "--min-urgency", "--min-certainty",
    "--event", "--exclude-event", "--sender", "--status", "--scope", "--language", "--area-unknown"]) assert.ok(option(name), name);
  assert.deepEqual(option("--min-severity")!.choices, ["minor", "moderate", "severe", "extreme"]);
  assert.deepEqual(option("--status")!.choices, ["Actual", "Exercise", "Test", "System"]);
  assert.deepEqual(option("--scope")!.choices, ["Public", "Restricted", "Private"]);
  assert.deepEqual(option("--area-unknown")!.choices, ["hide", "show"]);
  assert.ok(help.relationships.some(group => group.kind === "requires" && group.options.join() === "--public,--lat,--lon"));
  assert.ok(help.relationships.some(group => group.kind === "requires" && group.options.join() === "--geocode,--lat,--lon"));
  assert.throws(() => parseArgv(["feeds", "get", "cap", "--lat", "1", "--lon", "1", "--public", "--public"]), /only once/);
  assert.throws(() => parseArgv(["feeds", "get", "cap", "--lat", "1", "--lon", "1", "--min-severity", "minor", "--min-severity", "severe"]), /only once/);
});

test("feeds get reads tides, launches, drug alerts, respiratory activity, the almanac, outdoor safety, departures and bike share", async t => {
  const f = await fixture(t);
  const doc = { schema: "screenrig.tides/v1", fetchedAt: "2026-10-15T11:58:00Z", attribution: { text: "Data provider" } };
  const cases: Array<[string, string[], Record<string, string>]> = [
    ["tides", ["--station", "9414290"], { station: "9414290" }],
    ["tides", ["--lat", "37.8", "--lon", "-122.4"], { lat: "37.8", lon: "-122.4" }],
    ["launches", [], {}],
    ["drugalerts", ["--country", "us"], { country: "us" }],
    ["drugalerts", ["--country", "GB", "--category", "food"], { country: "GB", category: "food" }],
    ["respiratory", ["--country", "us", "--region", "WA"], { country: "us", region: "WA" }],
    ["respiratory", ["--country", "gb"], { country: "gb" }],
    ["almanac", [], {}],
    ["almanac", ["--country", "US", "--language", "fr", "--lat", "49.25", "--lon", "-123", "--date", "2026-12-25"], { country: "US", language: "fr", lat: "49.25", lon: "-123", date: "2026-12-25" }],
    ["outdoorsafety", ["--lat", "33.4", "--lon", "-112"], { lat: "33.4", lon: "-112" }],
    ["departures", ["--provider", "tfl", "--stops", "940GZZLUOXC, 940GZZLUVIC"], { provider: "tfl", stops: "940GZZLUOXC,940GZZLUVIC" }],
    ["departures", ["--provider", "entur", "--stops", "NSR:StopPlace:337"], { provider: "entur", stops: "NSR:StopPlace:337" }],
    ["bikeshare", ["--lat", "49.28", "--lon", "-123.12"], { lat: "49.28", lon: "-123.12" }],
    ["bikeshare", ["--lat", "49.28", "--lon", "-123.12", "--system", "Mobibikes_CA_Vancouver"], { lat: "49.28", lon: "-123.12", system: "Mobibikes_CA_Vancouver" }],
  ];
  let expected: Record<string, string> = {};
  for (const family of ["tides", "launches", "drugalerts", "respiratory", "almanac", "outdoorsafety", "departures", "bikeshare"]) {
    f.transport.on("GET", `/api/feeds/${family}`, request => {
      assert.deepEqual(request.query, expected, family);
      assert.equal(request.queryRepeated, undefined, `${family} repeats nothing`);
      return ok(doc, { "screenrig-feed-key": `feed:${family}.v1:example` });
    });
  }
  for (const [family, flags, query] of cases) {
    expected = query;
    const result = await f.invoke(["feeds", "get", family, ...flags]);
    assert.equal(result.code, 0, `${family} ${flags.join(" ")}: ${result.stdout}`);
    assert.equal(result.body.data.fetchedAt, doc.fetchedAt);
    assert.equal(result.body.data.key, `feed:${family}.v1:example`);
  }
  assert.equal(f.transport.calls.length, cases.length);
});

test("feeds get refuses a flag its family does not use, and a family without what it needs, before any request", async t => {
  const f = await fixture(t);
  const refused: Array<[string[], RegExp]> = [
    [["tides"], /tides requires --station, or --lat and --lon/],
    [["tides", "--station", "941429"], /--station takes a NOAA tide prediction station id of seven letters or digits/],
    [["tides", "--station", "9414290", "--country", "us"], /--country does not apply to tides/],
    [["launches", "--lat", "1", "--lon", "1"], /--lat does not apply to launches/],
    [["launches", "--station", "9414290"], /--station does not apply to launches/],
    [["drugalerts"], /drugalerts requires --country/],
    [["drugalerts", "--country", "fr"], /--country takes us, ca, gb for drugalerts/],
    [["drugalerts", "--country", "us", "--region", "WA"], /--region does not apply to drugalerts/],
    [["drugalerts", "--country", "us", "--category", "wine"], /category/],
    [["respiratory"], /respiratory requires --country/],
    [["respiratory", "--country", "ca"], /--country takes us, gb for respiratory/],
    [["respiratory", "--country", "usa"], /--country takes us, gb for respiratory/],
    [["respiratory", "--country", "us", "--category", "food"], /--category does not apply to respiratory/],
    [["respiratory", "--country", "us", "--region", "x".repeat(49)], /--region takes at most 48 characters/],
    [["almanac", "--date", "2026-02-30"], /--date takes one day as YYYY-MM-DD/],
    [["almanac", "--date", "12/25/2026"], /--date takes one day as YYYY-MM-DD/],
    [["almanac", "--country", "USA"], /--country takes an ISO 3166-1 alpha-2 country code/],
    [["almanac", "--language", "en", "--language", "fr"], /almanac takes one --language/],
    [["almanac", "--lat", "49"], /--lat and --lon together/],
    [["almanac", "--provider", "tfl"], /--provider does not apply to almanac/],
    [["outdoorsafety"], /outdoorsafety requires --lat/],
    [["outdoorsafety", "--lat", "1", "--lon", "1", "--station", "9414290"], /--station does not apply to outdoorsafety/],
    [["departures", "--stops", "X"], /departures requires --provider/],
    [["departures", "--provider", "tfl"], /departures requires --stops/],
    [["departures", "--provider", "tfl", "--stops", "a,b,c,d,e"], /--stops takes one to 4 stop ids/],
    [["departures", "--provider", "tfl", "--stops", "a,,b"], /--stops takes one to 4 stop ids/],
    [["departures", "--provider", "tfl", "--stops", "a b"], /--stops takes one to 4 stop ids/],
    [["departures", "--provider", "rail", "--stops", "x"], /provider/],
    [["bikeshare"], /bikeshare requires --lat/],
    [["bikeshare", "--lat", "1", "--lon", "1", "--system", "x".repeat(65)], /--system takes a bike share system id of at most 64 characters/],
    [["weather", "--lat", "1", "--lon", "1", "--system", "x"], /--system does not apply to weather/],
    [["weather", "--lat", "1", "--lon", "1", "--country", "us"], /--country does not apply to weather/],
    [["cap", "--lat", "1", "--lon", "1", "--provider", "tfl"], /--provider does not apply to cap/],
    [["rates", "--stops", "a"], /--stops does not apply to rates/],
  ];
  for (const [argv, message] of refused) {
    const result = await f.invoke(["feeds", "get", ...argv]);
    assert.equal(result.code, 2, `${argv.join(" ")}: ${result.stdout}`);
    assert.match(result.body.error.detail, message, argv.join(" "));
  }
  assert.equal(f.transport.calls.length, 0);
});

test("feeds get help names every new family, its flags and an example of each", () => {
  const help = commandHelp(["feeds", "get"]);
  const option = (name: string) => help.options.find(candidate => candidate.name === name);
  for (const name of ["--station", "--country", "--category", "--region", "--date", "--provider", "--stops", "--system"]) assert.ok(option(name), name);
  assert.deepEqual(option("--category")!.choices, ["drug", "food"]);
  assert.deepEqual(option("--provider")!.choices, ["tfl", "entur", "digitransit"]);
  for (const family of ["tides", "almanac", "outdoorsafety", "bikeshare"]) assert.ok(option("--lat")!.description.includes(family), `--lat names ${family}`);
  assert.match(option("--language")!.description, /Almanac: the On This Day edition/);
  assert.match(option("--country")!.description, /Drugalerts: us, ca or gb \(required\)/);
  assert.match(option("--stops")!.description, /one to four stop ids/);
  for (const family of ["tides", "launches", "drugalerts", "respiratory", "almanac", "outdoorsafety", "departures", "bikeshare"]) {
    assert.ok(help.examples.some(example => example.startsWith(`screenrig feeds get ${family}`)), `an example of ${family}`);
  }
  const notes = help.notes.join("\n");
  for (const text of ["Tides takes --station", "Launches takes no flag", "Drugalerts requires --country", "respiratory requires --country", "Almanac takes", "Outdoorsafety requires --lat and --lon", "Departures requires --provider", "Bikeshare requires --lat and --lon", "A flag a family does not use is refused before any request"]) {
    assert.ok(notes.includes(text), text);
  }
  assert.throws(() => parseArgv(["feeds", "get", "almanac", "--language", "en", "--language", "fr", "--language", "fr", "--date", "2026-12-25", "--date", "2026-12-26"]), /only once/);
  assert.equal(parseArgv(["feeds", "get", "almanac", "--language", "en", "--language", "fr"]).flags.language, "en\nfr", "the almanac check is the command's, not a parse error");
});

test("pending feed returns retry seconds/time with one read and no polling", async t => {
  const f = await fixture(t);
  f.transport.on("GET", "/api/feeds/rates", () => ({ status: 202, headers: { "retry-after": "60" }, body: { key: "feed:rates.v1:EUR", state: "pending", retry_after_seconds: 60 } }));
  const result = await f.invoke(["feeds", "get", "rates"]);
  assert.equal(result.code, 0); assert.equal(result.body.data.state, "pending"); assert.equal(result.body.data.retry_after_seconds, 60);
  assert.equal(result.body.data.retry_at, "2026-10-15T12:01:00.000Z"); assert.equal(f.transport.calls.length, 1);
});

test("pending feed honors Retry-After dates and body fallback, and refuses missing retry metadata", async t => {
  const f = await fixture(t);
  for (const [family, headers, body, retry] of [
    ["rates", { "retry-after": "Thu, 15 Oct 2026 12:02:00 GMT" }, { state: "pending" }, 120],
    ["crypto", {}, { state: "pending", retry_after_seconds: 15 }, 15],
    ["headlines", {}, { state: "pending" }, undefined],
  ] as const) {
    f.transport.on("GET", `/api/feeds/${family}`, () => ({ status: 202, headers: headers as Record<string, string>, body }));
    const flags = family === "crypto" ? ["--symbols", "btc"] : family === "headlines" ? ["--url", "https://example.com/rss"] : [];
    const result = await f.invoke(["feeds", "get", family, ...flags]);
    assert.equal(result.code, retry === undefined ? 1 : 0);
    if (retry !== undefined) assert.equal(result.body.data.retry_after_seconds, retry);
    else assert.equal(result.body.error.code, "unexpected_response");
  }
});

test("family and revision validation/discovery agree; invalid feed input never reaches the API", async t => {
  const f = await fixture(t);
  for (const argv of [
    ["feeds", "get", "weather"], ["feeds", "get", "weather", "--lat", "91", "--lon", "0"],
    ["feeds", "get", "weather", "--base", "EUR"], ["feeds", "get", "crypto"], ["feeds", "get", "headlines"],
    ["feeds", "get", "earthquakes", "--lat", "0", "--lon", "0", "--radius-km", "1"],
  ]) assert.equal((await f.invoke(argv)).code, 2);
  assert.equal(f.transport.calls.length, 0);
  for (const argv of [["cards", "show", "../bad"], ["card", "data", "get", "key"], ["feeds", "get", "unknown"], ["feeds", "get", "weather", "--lat", "0"]]) assert.throws(() => parseArgv(argv));
  assert.ok(commandHelp(["card", "data", "put"]).options.some(option => option.name === "--file"));
  assert.ok(commandHelp(["feeds", "get"]).relationships.some(group => group.kind === "together"));
});

test("card commands without enrollment fail not_enrolled and never enroll implicitly", async t => {
  const f = await fixture(t, false);
  for (const argv of [["cards", "list"], ["cards", "show", "menu"], ["card", "list"], ["feeds", "get", "rates"]]) {
    const result = await f.invoke(argv); assert.equal(result.code, 3); assert.equal(result.body.error.code, "not_enrolled");
  }
  assert.equal(f.transport.calls.length, 0);
});

function playlist(params: object, data?: string, major?: number) {
  return { name: "Menu", pages: [{ id: "lobby", canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 }, advance: { mode: "duration", after_ms: 8000 }, primitives: [
      { id: "menu", primitive: "card", card: "menu", ...(major === undefined ? {} : { major }), params, ...(data ? { data } : {}),
        layout: "full", content_fit: "fill" },
    ] }] };
}

test("playlist create/update validate schemas before uploading card JSON", async t => {
  const f = await fixture(t);
  f.transport.on("GET", "/api/card-types/menu", () => ok(details));
  f.transport.on("GET", "/api/screens", () => ok({ items: [], next_cursor: null }));
  f.transport.on("POST", "/api/playlists", request => ok({ ...(request.body as object), id: "pl_MENU", revision: 1 }));
  f.transport.on("PUT", "/api/playlists/pl_MENU", request => ok({ ...(request.body as object), id: "pl_MENU", revision: 2 }));
  const bound = playlist({ title: "Lunch", theme: "neomustard" }, "menu-main");
  const created = await f.invoke(["playlist", "create", "--context", "Test context.", "-"], JSON.stringify(bound));
  assert.equal(created.code, 0, created.stdout); assert.deepEqual(created.body.data.pages, bound.pages);
  assert.equal((await f.invoke(["playlist", "update", "pl_MENU", "-"], JSON.stringify(bound))).code, 0);
  const writes = f.transport.calls.filter(call => ["POST", "PUT"].includes(call.method)).length;
  for (const doc of [playlist({ title: 5 }, "menu-main"), playlist({ sections: [{ title: "Lunch" }] }, "menu-main"), playlist({}), playlist({ sections: [{ title: "x".repeat(31) }] }), playlist({ sections: [{ title: "Lunch" }], extra: true })]) {
    const result = await f.invoke(["playlist", "create", "--context", "Test context.", "-"], JSON.stringify(doc)); assert.equal(result.code, 2, result.stdout);
  }
  assert.equal(f.transport.calls.filter(call => ["POST", "PUT"].includes(call.method)).length, writes);
  assert.equal((await f.invoke(["playlist", "validate", "-"], JSON.stringify(bound))).code, 0);
});

test("playlist writes refuse a layout the card's tier does not take, and local semantics check placement shape", async () => {
  const transport = new FakeTransport().on("GET", "/api/card-types/menu", () => ok({ ...details, tier: "fullscreen", layouts: ["full"] }));
  const doc = playlist({ sections: [{ title: "Lunch" }] });
  Object.assign(doc.pages[0]!.primitives[0]!, { layout: "corner", anchor: "top-left" });
  await assert.rejects(() => validatePlaylistCards(new ApiClient({ transport }), doc), /fullscreen tier\) takes full, not corner/);
  const issues = (primitive: object) => validatePlaylistWriteSemantics({ pages: [{ id: "p", primitives: [{ id: "a", primitive: "card", card: "menu", ...primitive }] }] }).map(issue => issue.path);
  assert.deepEqual(issues({ layout: "full" }), []);
  assert.deepEqual(issues({ layout: "corner", anchor: "bottom-left" }), []);
  assert.deepEqual(issues({ layout: "strip", anchor: "left" }), []);
  assert.deepEqual(issues({ layout: "free", rect: {}, layer: 3 }), []);
  assert.deepEqual(issues({}), ["/pages/0/primitives/0/layout"]);
  assert.deepEqual(issues({ layout: "corner" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "chip", anchor: "top" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "center", anchor: "top" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "wide" }), []);
  assert.deepEqual(issues({ layout: "wide", anchor: "top" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "header" }), []);
  assert.deepEqual(issues({ layout: "footer" }), []);
  assert.deepEqual(issues({ layout: "header", anchor: "top" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "footer", anchor: "bottom" }), ["/pages/0/primitives/0/anchor"]);
  assert.deepEqual(issues({ layout: "free" }), ["/pages/0/primitives/0/rect", "/pages/0/primitives/0/layer"]);
});

test("a page holds one header and one footer, and a card takes them only when its layouts list them", async () => {
  const card = (id: string, layout: string, anchor?: string) => ({ id, primitive: "card", card: "menu", layout, ...(anchor ? { anchor } : {}) });
  const conflicts = (...primitives: object[]) => validatePlaylistWriteSemantics({ pages: [{ id: "p", primitives }] })
    .filter(issue => issue.message.includes("a page holds one header card") || issue.message.includes("a page holds one footer card")).map(issue => issue.path);
  assert.deepEqual(conflicts(card("a", "header"), card("b", "footer"), card("c", "wide"), card("d", "chip", "top-left"), card("e", "corner", "bottom-right")), []);
  assert.deepEqual(conflicts(card("a", "header"), card("b", "header")), ["/pages/0/primitives/1/layout"]);
  assert.deepEqual(conflicts(card("a", "footer"), card("b", "footer")), ["/pages/0/primitives/1/layout"]);
  assert.deepEqual(conflicts(card("a", "header"), card("b", "footer"), card("c", "footer"), card("d", "header")), ["/pages/0/primitives/2/layout", "/pages/0/primitives/3/layout"]);
  const transport = new FakeTransport().on("GET", "/api/card-types/menu", () => ok({ ...details, layouts: ["full", "free", "center", "wide", "corner", "chip", "strip"] }));
  const doc = playlist({ sections: [{ title: "Lunch" }] });
  for (const layout of ["header", "footer"]) {
    Object.assign(doc.pages[0]!.primitives[0]!, { layout });
    await assert.rejects(() => validatePlaylistCards(new ApiClient({ transport }), doc), new RegExp(`takes full, free, center, wide, corner, chip, strip, not ${layout}`));
    await validatePlaylistCards(new ApiClient({ transport: new FakeTransport().on("GET", "/api/card-types/menu", () => ok(details)) }), doc);
  }
});

test("a page holds one full, center or wide card, and a card takes wide only when its layouts list it", async () => {
  const card = (id: string, layout: string, anchor?: string) => ({ id, primitive: "card", card: "menu", layout, ...(anchor ? { anchor } : {}) });
  const conflicts = (...primitives: object[]) => validatePlaylistWriteSemantics({ pages: [{ id: "p", primitives }] })
    .filter(issue => issue.message.includes("a page holds one full, center or wide card")).map(issue => issue.path);
  assert.deepEqual(conflicts(card("a", "wide"), card("b", "chip", "top-left"), card("c", "corner", "bottom-right"), card("d", "strip", "bottom")), []);
  assert.deepEqual(conflicts(card("a", "wide"), card("b", "full")), ["/pages/0/primitives/1/layout"]);
  assert.deepEqual(conflicts(card("a", "center"), card("b", "wide")), ["/pages/0/primitives/1/layout"]);
  assert.deepEqual(conflicts(card("a", "wide"), card("b", "wide")), ["/pages/0/primitives/1/layout"]);
  const transport = new FakeTransport().on("GET", "/api/card-types/menu", () => ok({ ...details, layouts: ["full", "free", "center", "corner", "chip", "strip"] }));
  const doc = playlist({ sections: [{ title: "Lunch" }] });
  Object.assign(doc.pages[0]!.primitives[0]!, { layout: "wide" });
  await assert.rejects(() => validatePlaylistCards(new ApiClient({ transport }), doc), /takes full, free, center, corner, chip, strip, not wide/);
  await validatePlaylistCards(new ApiClient({ transport: new FakeTransport().on("GET", "/api/card-types/menu", () => ok(details)) }), doc);
});

test("card checks cache one schema per card, accept inline dynamic data and defer older majors", async () => {
  const transport = new FakeTransport().on("GET", "/api/card-types/menu", () => ok(details));
  const doc = playlist({ sections: [{ title: "Lunch" }] });
  doc.pages.push(structuredClone(doc.pages[0]!));
  await validatePlaylistCards(new ApiClient({ transport }), doc);
  assert.equal(transport.calls.length, 1);
  await validatePlaylistCards(new ApiClient({ transport }), playlist({ legacy: true }, undefined, 2));
});

test("each card compiles once per binding mode per command and still checks every placement", async t => {
  const compile = t.mock.method(Ajv.prototype, "compile");
  const transport = new FakeTransport().on("GET", "/api/card-types/menu", () => ok(details));
  const client = new ApiClient({ transport });
  const original = structuredClone(details);
  const inline = playlist({ sections: [{ title: "Lunch" }] }).pages[0]!;
  const bound = playlist({ title: "{screen.name}" }, "menu-{screen.field.store}").pages[0]!;
  const pages = [inline, bound, inline, bound];
  await validatePlaylistCards(client, { pages });
  assert.equal(compile.mock.callCount(), 2);
  assert.equal(transport.calls.length, 1);
  await assert.rejects(() => validatePlaylistCards(client, { pages: [...pages, ...playlist({}).pages] }),
    /pages\[4\]\.primitives\[0\]\.params: .*required property 'sections'/);
  assert.equal(compile.mock.callCount(), 4);
  await assert.rejects(() => validatePlaylistCards(client, { pages: [...pages, ...playlist({ title: 5 }, "menu").pages] }),
    /pages\[4\]\.primitives\[0\]\.params\/title: must be string/);
  await assert.rejects(() => validatePlaylistCards(client, { pages: [...pages, ...playlist({ sections: [] }, "menu").pages] }),
    /pages\[4\]\.primitives\[0\]\.params\.sections is dynamic/);
  await assert.rejects(() => validatePlaylistCards(client, { pages: [...pages, ...playlist({}, "feed:test").pages] }), /data key/);
  assert.deepEqual(details, original);
});

test("editable card placements preserve static params, data and major while stripping server-derived fields", () => {
  const authored = playlist({ title: "Lunch" }, "menu-main", 1);
  const resource = structuredClone(authored);
  Object.assign(resource.pages[0]!.primitives[0]!, { controller: false, feed: "feed:weather.v1:49.25:-123.00", resolved_media: [] });
  assert.deepEqual(editablePlaylist(resource), authored);
  assert.equal((resource.pages[0]!.primitives[0] as any).feed, "feed:weather.v1:49.25:-123.00");
});

test("playlist show --output keeps card instance placements, so show, edit and update round trip without the inline form", async t => {
  const f = await fixture(t);
  const placement = { id: "clock", primitive: "card", card: "crd_INSTANCE", layout: "corner", anchor: "top-left", content_fit: "fill", data: "feed-key" };
  // A read expands instance metadata and derived geometry while retaining the selected key.
  const stored = { id: "pl_MENU", revision: 4, name: "Menu", pages: [{ id: "lobby", canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 }, advance: { mode: "duration", after_ms: 8000 }, primitives: [
      { ...placement, type: "clock", major: 1, params: { title: "Stored" }, rect: { x: 30, y: 30, width: 270, height: 270 }, layer: 40, controller: false },
    ] }] };
  f.transport.on("GET", "/api/playlists/pl_MENU", () => ok(stored));
  let put: any;
  f.transport.on("PUT", "/api/playlists/pl_MENU", request => { put = request.body; return ok({ ...(request.body as object), id: "pl_MENU", revision: 5 }); });
  f.transport.on("GET", "/api/screens", () => ok({ items: [], next_cursor: null }));
  const file = path.join(f.dir, "menu.json");
  assert.equal((await f.invoke(["playlist", "show", "pl_MENU", "--output", file])).code, 0);
  const exported = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(exported.pages[0].primitives, [placement]);
  exported.pages[0].primitives[0].anchor = "bottom-right";
  await writeFile(file, JSON.stringify(exported));
  const updated = await f.invoke(["playlist", "update", "pl_MENU", file, "--expect-rev", "4"]);
  assert.equal(updated.code, 0, updated.stdout);
  assert.deepEqual(put.pages[0].primitives, [{ ...placement, anchor: "bottom-right" }]);
  assert.deepEqual(updated.body.warnings ?? [], []);
  // The read-only display still shows what the server expanded.
  assert.equal((await f.invoke(["playlist", "show", "pl_MENU"])).body.data.pages[0].primitives[0].params.title, "Stored");
});

test("screen publish checks cards before its create, preserves replay and refuses invalid params without writes", async t => {
  const f = await fixture(t);
  const screenId = "scr_AAAAAAAAAAAAAAAAAAAAAAAA", playlistId = "pl_AAAAAAAAAAAAAAAAAAAAAAAA";
  let assigned = false;
  f.transport.on("GET", "/api/project", () => ok({ id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" }));
  f.transport.on("GET", `/api/screens/${screenId}`, () => ok({ id: screenId, revision: 1, ...(assigned ? { playlist_id: playlistId } : {}) }));
  f.transport.on("GET", "/api/card-types/menu", () => ok({ ...details, params_schema: { ...details.params_schema, $schema: "https://json-schema.org/draft/2020-12/schema" } }));
  f.transport.on("POST", "/api/playlists", request => {
    assert.equal((request.body as any).pages[0].primitives[0].card, "menu");
    assert.ok(f.transport.calls.some(call => call.path === "/api/card-types/menu"));
    return ok({ id: playlistId, revision: 1 });
  });
  f.transport.on("PATCH", `/api/screens/${screenId}`, () => { assigned = true; return ok({ id: screenId, revision: 1 }); });
  const options = { client: new ApiClient({ transport: f.transport }), runtime: processRuntime(), configPath: f.config, apiUrl: "https://api.screenrig.ai", screenId, document: playlist({ title: "Lunch" }, "menu-main") };
  assert.equal((await publishScreen(options)).stage, "assigned");
  const calls = f.transport.calls.length;
  assert.equal((await publishScreen(options)).stage, "assigned");
  assert.ok(f.transport.calls.slice(calls).every(call => call.method === "GET" && call.path !== "/api/card-types/menu"));
  const writes = f.transport.calls.filter(call => call.method !== "GET").length;
  await assert.rejects(() => publishScreen({ ...options, document: playlist({ title: 5 }, "menu-main") }), /Invalid card params/);
  assert.equal(f.transport.calls.filter(call => call.method !== "GET").length, writes);
});

async function subsetFixture(t: TestContext) {
  const f = await fixture(t);
  const stored = JSON.parse(await readFile(f.config, "utf8"));
  stored.token = fakeSessionJwt({ exp: 4102444800, sid: "grant", scope: "identity", projects: { prj_AAAAAAAAAAAAAAAAAAAAAAAA: ["access:manage", "content"] } });
  await writeFile(f.config, JSON.stringify(stored), { mode: 0o600 });
  return f;
}
const instanceId = "crd_INSTANCE";
const instancePath = `/api/cards/${instanceId}`;
const selectedPath = "/api/projects/prj_AAAAAAAAAAAAAAAAAAAAAAAA";

test("card create uses an explicit project parent, stdin params and a saved replay key", async t => {
  const f = await subsetFixture(t);
  const keys: string[] = [];
  f.transport.on("POST", `${selectedPath}/cards`, req => {
    assert.deepEqual(req.body, { type: "menu", major: 1, params: { title: "Lunch" }, context: "Test context." });
    assert.equal(req.headers?.["screenrig-project"], undefined);
    keys.push(req.headers!["idempotency-key"]!);
    if (keys.length === 1) throw networkError("lost response");
    return ok({ id: instanceId, revision: 1 });
  });
  const argv = ["card", "create", "--context", "Test context.", "--type", "menu", "--major", "1", "--file", "-"];
  assert.notEqual((await f.invoke(argv, '{"title":"Lunch"}')).code, 0);
  assert.equal((await f.invoke(argv, '{"title":"Lunch"}')).body.data.id, instanceId);
  assert.equal(keys[0], keys[1]);
});

test("card list completes every page and narrows with project query; show uses a global ID", async t => {
  const f = await subsetFixture(t);
  f.transport.on("GET", "/api/cards", req => {
    assert.equal(req.query?.project, "prj_AAAAAAAAAAAAAAAAAAAAAAAA");
    return ok(req.query?.after ? { items: [{ id: "crd_SECOND" }], next_cursor: null } : { items: [{ id: instanceId }], next_cursor: "next" });
  });
  f.transport.on("GET", instancePath, req => { assert.equal(req.query, undefined); return ok({ id: instanceId, revision: 1 }); });
  assert.equal((await f.invoke(["card", "list"])).body.data.items.length, 2);
  assert.equal((await f.invoke(["card", "show", instanceId])).body.data.id, instanceId);
});

test("card params replaces static params and card delete surfaces in-use refusal", async t => {
  const f = await subsetFixture(t);
  f.transport.on("PATCH", instancePath, req => { assert.deepEqual(req.body, { params: { title: "Dinner" } }); return ok({ id: instanceId, revision: 2 }); });
  let used = true;
  f.transport.on("DELETE", instancePath, req => {
    assert.ok(req.headers?.["idempotency-key"]);
    return used ? { status: 409, headers: {}, body: { code: "resource_conflict", status: 409, title: "Card in use" } } : { status: 204, headers: {}, body: undefined };
  });
  assert.equal((await f.invoke(["card", "params", instanceId, "--file", "-"], '{"title":"Dinner"}')).body.data.revision, 2);
  assert.equal((await f.invoke(["card", "delete", instanceId])).body.error.code, "resource_conflict");
  used = false;
  assert.equal((await f.invoke(["card", "delete", instanceId])).code, 0);
});

test("card instance data reads revisions and writes with If-Match and replay recovery", async t => {
  const f = await subsetFixture(t);
  f.transport.on("GET", `${instancePath}/data`, () => ok({ document: { sections: [] }, revision: 3 }));
  assert.equal((await f.invoke(["card", "data", "get", instanceId])).body.data.revision, 3);
  const keys: string[] = [];
  f.transport.on("PUT", `${instancePath}/data`, req => {
    assert.deepEqual(req.body, { document: { sections: [] } });
    assert.equal(req.headers?.["if-match"], '"3"');
    keys.push(req.headers!["idempotency-key"]!);
    if (keys.length === 1) throw networkError("lost response");
    return ok({ revision: 4 });
  });
  const argv = ["card", "data", "put", instanceId, "--file", "-", "--expect-rev", "3"];
  assert.notEqual((await f.invoke(argv, '{"sections":[]}')).code, 0);
  assert.equal((await f.invoke(argv, '{"sections":[]}')).body.data.revision, 4);
  assert.equal(keys[0], keys[1]);
});

test("instance data preserves revision refusals and rejects nonobject input before writes", async t => {
  const f = await subsetFixture(t);
  f.transport.on("PUT", `${instancePath}/data`, () => ({ status: 409, headers: {}, body: { code: "revision_conflict", status: 409, title: "Revision conflict" } }));
  assert.equal((await f.invoke(["card", "data", "put", instanceId, "--file", "-", "--expect-rev", "3"], "{}")).body.error.code, "revision_conflict");
  for (const argv of [["card", "create", "--context", "Test context.", "--type", "menu"], ["card", "params", instanceId], ["card", "data", "put", instanceId]]) {
    const count = f.transport.calls.length;
    assert.notEqual((await f.invoke([...argv, "--file", "-"], "[]")).code, 0);
    assert.equal(f.transport.calls.length, count);
  }
});

test("card commands surface server warning headers", async t => {
  const f = await subsetFixture(t);
  f.transport.on("GET", `${instancePath}/data`, () => ok({ revision: 1 }, { warning: '299 screenrig "Use card instance data"', deprecation: "true" }));
  const result = await f.invoke(["card", "data", "get", instanceId]);
  assert.equal(result.code, 0);
  assert.match(result.body.warnings[0].message, /Use card instance data/);
});

test("UID placements defer validation to the server without a catalogue fetch", async () => {
  const transport = new FakeTransport();
  await validatePlaylistCards(new ApiClient({ transport, token: "test" }), { pages: [{ primitives: [{ primitive: "card", card: instanceId }] }] });
  assert.equal(transport.calls.length, 0);
});


test("editable instance placements preserve per-screen data selection", () => {
  const input = playlist({});
  const item = input.pages[0]!.primitives[0]!;
  Object.assign(item, { card: "crd_ROOMS", data: "room-{screen.field.room}", type: "text", major: 1, params: { title: "Rooms" } });
  const output = editablePlaylist(input).pages[0].primitives[0];
  assert.equal(output.card, "crd_ROOMS");
  assert.equal(output.data, "room-{screen.field.room}");
  assert.equal(output.params, undefined);
  assert.equal(output.major, undefined);
  assert.equal(output.type, undefined);
});

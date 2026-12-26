import assert from "node:assert/strict";
import { test } from "node:test";
import { CliError } from "./problems.js";
import { validatePlaylistWrite } from "./playlist-write-validation.js";
import { playlistIssues } from "./playlist-validate.js";

function iframePrimitive(id: string, src: string) {
  return {
    id,
    primitive: "iframe",
    src,
    title: "Example",
    rect: { x: 0, y: 0, width: 100, height: 100 },
    layer: 0,
    content_fit: "fill",
  };
}

function playlistWithPrimitives(primitives: unknown[]) {
  return {
    name: "Lobby",
    pages: [{
      id: "page",
      canvas: { width: 1920, height: 1080, background: "#000000FF" },
      transition: { type: "crossfade", duration_ms: 200 },
      advance: { mode: "duration", after_ms: 1000 },
      primitives,
    }],
  };
}

const TWO_IFRAMES = [
  iframePrimitive("web_a", "https://example.com/"),
  iframePrimitive("web_b", "https://example.org/"),
];

function playlistWithVisibility(visibility: unknown) {
  const value = playlistWithPrimitives(TWO_IFRAMES);
  return { ...value, pages: [...value.pages, { ...value.pages[0], id: "conditional", visibility }] };
}

test("bundle selectors accept the authoring contract's full 1024-media range without changing order", () => {
  for (const primitive of ["image", "video"] as const) {
    for (const count of [32, 33, 40, 1024]) {
      const ids = Array.from({ length: count }, (_, index) => `med_${count - index}`);
      const value = playlistWithPrimitives([{
        id: "slideshow", primitive,
        selector: { by: "ids", media_ids: ids, one_at_a_time: true },
        rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "contain",
      }]);
      const original = structuredClone(value);
      assert.deepEqual(playlistIssues(value), [], `${primitive}: ${count}`);
      assert.deepEqual(validatePlaylistWrite(value, new Map(ids.map(id => [id, primitive]))), new Set(ids));
      assert.deepEqual(value, original);
    }
  }
});

test("bundle selectors still reject empty, oversized, duplicate and invalid media ids", () => {
  const ids = Array.from({ length: 1025 }, (_, index) => `med_${index}`);
  for (const media_ids of [[], ids, [...ids.slice(0, 39), ids[0]], [...ids.slice(0, 39), "invalid"]]) {
    const value = playlistWithPrimitives([{
      id: "slideshow", primitive: "image",
      selector: { by: "ids", media_ids, one_at_a_time: true },
      rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "contain",
    }]);
    assert.throws(
      () => validatePlaylistWrite(value, new Map(ids.map(id => [id, "image" as const]))),
      (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" &&
        /media_ids must contain 1 to 1024 unique media ids/.test(error.problem.detail),
    );
  }
});

test("authoring and bundle validators accept data-only and mixed visibility without changing predicates", () => {
  for (const data of [{ key: "agenda" }, { key: "agenda", path: "/a~1b/~0c", equals: true }, { key: "agenda", equals: false }, { key: "agenda", equals: null }, { key: "agenda", equals: 0 }]) {
    for (const bounds of [{}, { from: "2026-10-27T09:00" }]) {
      const value = playlistWithVisibility({ enabled: true, data, ...bounds });
      const original = structuredClone(value);
      assert.deepEqual(playlistIssues(value), [], JSON.stringify(data));
      assert.deepEqual(validatePlaylistWrite(value, new Map()), new Set());
      assert.deepEqual(value, original);
    }
  }
  assert.throws(() => validatePlaylistWrite(playlistWithVisibility({ enabled: true }), new Map()), CliError);
  const noFallback = playlistWithVisibility({ enabled: true, data: { key: "agenda" } });
  noFallback.pages.shift();
  assert.throws(() => validatePlaylistWrite(noFallback, new Map()), CliError);
});

test("authoring and bundle validators accept a page's screen rule over tags and ids, alone or with dates, and refuse what the server refuses", () => {
  for (const screens of [
    { tag: "lobby" }, { screen_id: "scr_LOBBY" }, { not: { tag: "Kiosk" } },
    { all: [{ tag: "Cafe" }, { not: { any: [{ tag: "Kiosk" }, { tag: "Lab" }] } }] },
    { any: [{ screen_id: "scr_A" }, { all: [{ tag: "x" }, { tag: "y" }] }] },
  ]) {
    for (const bounds of [{}, { until: "2026-12-25T00:00" }]) {
      const value = playlistWithVisibility({ enabled: true, screens, ...bounds });
      assert.deepEqual(playlistIssues(value), [], JSON.stringify(screens));
      assert.deepEqual(validatePlaylistWrite(value, new Map()), new Set(), JSON.stringify(screens));
    }
  }
  const tooDeep = { all: [{ not: { any: [{ all: [{ tag: "x" }] }] } }] };
  for (const [screens, path, message] of [
    [{ folder: "sfd_NORTH" }, "/pages/1/visibility/screens", /cannot name a folder/],
    [{ all: [{ tag: "Cafe" }, { folder: "sfd_NORTH" }] }, "/pages/1/visibility/screens/all/1", /cannot name a folder/],
    [{ all: [] }, "/pages/1/visibility/screens", /selects every screen/],
    [{ any: [] }, "/pages/1/visibility/screens/any", /at least one rule/],
    [{ all: [{ all: [] }] }, "/pages/1/visibility/screens/all/0/all", /at least one rule/],
    [tooDeep, "/pages/1/visibility/screens/all/0/not/any/0", /deeper than 3/],
    [{ tag: "not a tag" }, "/pages/1/visibility/screens/tag", /letters or digits/],
    [{ tag: "a", any: [] }, "/pages/1/visibility/screens", /exactly one of all, any, not, tag or screen_id/],
    [{ all: Array.from({ length: 500 }, (_, index) => ({ tag: `t${index}` })) }, "/pages/1/visibility/screens", /at most 500 rules/],
  ] as const) {
    const value = playlistWithVisibility({ enabled: true, screens });
    const issues = playlistIssues(value);
    // The schema answers a shape it states (a tag pattern, an empty any) in its own words; the rest are the semantic checks'.
    assert.ok(issues.some((issue) => issue.path === path), `${JSON.stringify(screens).slice(0, 80)}: ${JSON.stringify(issues)}`);
    assert.throws(() => validatePlaylistWrite(value, new Map()), (error: CliError) => message.test(error.problem.detail ?? ""), JSON.stringify(screens).slice(0, 80));
  }
  // A page bounded by its screens is still a page with visibility: one page must keep none.
  const noFallback = playlistWithVisibility({ enabled: true, screens: { tag: "Lobby" } });
  noFallback.pages.shift();
  assert.ok(playlistIssues(noFallback).some((issue) => issue.path === "/pages"));
  assert.throws(() => validatePlaylistWrite(noFallback, new Map()), CliError);
});

test("a media tag group takes the whole entry {screen.tags}; the tag shorthand and a longer value do not", () => {
  const image = (selector: unknown) => playlistWithPrimitives([{ id: "pic", primitive: "image", selector, rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "cover" }]);
  for (const tags of [{ any: ["{screen.tags}"] }, { all: ["Menu", "{screen.tags}"] }, { none: ["{screen.tags}"] }]) {
    assert.deepEqual(playlistIssues(image({ by: "tag", tags, one_at_a_time: true })), [], JSON.stringify(tags));
  }
  assert.ok(playlistIssues(image({ by: "tag", tag: "{screen.tags}", one_at_a_time: true })).some((issue) => issue.path === "/pages/0/primitives/0/selector/tag"));
  assert.ok(playlistIssues(image({ by: "tag", tags: { any: ["x{screen.tags}"] }, one_at_a_time: true })).some((issue) => issue.path === "/pages/0/primitives/0/selector/tags/any/0"));
});

test("bundle predicates keep the backend's key, scalar and RFC 6901 limits", () => {
  const path256 = "/" + "é".repeat(127) + "x";
  for (const data of [{ key: "agenda", path: path256 }, { key: "agenda", path: "/x".repeat(16) }, { key: "agenda", equals: "🧀".repeat(256) }]) {
    assert.doesNotThrow(() => validatePlaylistWrite(playlistWithVisibility({ enabled: true, data }), new Map()));
  }
  for (const data of [null, {}, { key: "bad key" }, { key: "agenda\n" }, { key: "feed:private" }, { key: "agenda", extra: true },
    { key: "agenda", path: "active" }, { key: "agenda", path: "/bad~2escape" }, { key: "agenda", path: "/bad~" },
    { key: "agenda", path: path256 + "x" }, { key: "agenda", path: "/x".repeat(17) },
    { key: "agenda", equals: [] }, { key: "agenda", equals: {} }, { key: "agenda", equals: "🧀".repeat(256) + "x" }]) {
    assert.throws(() => validatePlaylistWrite(playlistWithVisibility({ enabled: true, data }), new Map()), CliError, JSON.stringify(data));
  }
});

test("a page condition may read the weather of each screen's own location", () => {
  for (const data of [{ key: "{screen.weather}", path: "/condition", equals: "rain" }, { key: "{screen.weather}", path: "/band", equals: "freezing" },
    { key: "{screen.weather}", path: "/temperatureC", equals: 12 }, { key: "{screen.weather}", path: "/isDay", equals: false }, { key: "{screen.weather}" }]) {
    for (const bounds of [{}, { from: "2026-10-27T09:00" }]) {
      const value = playlistWithVisibility({ enabled: true, data, ...bounds });
      const original = structuredClone(value);
      assert.deepEqual(playlistIssues(value), [], JSON.stringify(data));
      assert.deepEqual(validatePlaylistWrite(value, new Map()), new Set());
      assert.deepEqual(value, original);
    }
  }
  // Only the whole key is the token.
  for (const key of ["{screen.weather}x", "weather-{screen.weather}", "{screen.name}", "{screen.weather", "feed.conditions.v1:49.25:-123.00 "]) {
    const value = playlistWithVisibility({ enabled: true, data: { key, path: "/condition", equals: "rain" } });
    assert.throws(() => validatePlaylistWrite(value, new Map()), CliError, key);
    assert.notDeepEqual(playlistIssues(value), [], key);
  }
});

test("authoring and bundle page conditions accept screen-field data keys and reject invalid keys", () => {
  for (const key of ["{screen.field.store}", "momentus-room-{screen.field.room}", "{screen.field.a}/{screen.field.b}.json"]) {
    const value = playlistWithVisibility({ enabled: true, data: { key } });
    const original = structuredClone(value);
    assert.deepEqual(playlistIssues(value), [], key);
    assert.deepEqual(validatePlaylistWrite(value, new Map()), new Set(), key);
    assert.deepEqual(value, original);
  }
  for (const key of ["room-{screen.field.Room}", "room-{screen.field.}", "room-{screen.field.room", "feed:{screen.field.room}"]) {
    const value = playlistWithVisibility({ enabled: true, data: { key } });
    assert.throws(() => validatePlaylistWrite(value, new Map()), CliError, key);
    assert.notDeepEqual(playlistIssues(value), [], key);
  }
});

function playlistWithTransition(transition: unknown) {
  const value = playlistWithPrimitives(TWO_IFRAMES);
  return { ...value, pages: value.pages.map((page) => ({ ...page, transition })) };
}

test("both local authoring validators accept all fifteen transition types without changing the document", () => {
  const plainTypes = ["crossfade", "swipe-left", "swipe-right", "swipe-up", "swipe-down", "dip", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "slide-left", "slide-right", "slide-up", "slide-down"] as const;
  const transitions: unknown[] = [];
  for (const type of plainTypes) {
    for (const duration_ms of [0, 200, 60_000]) {
      transitions.push({ type, duration_ms });
      for (const ease of ["linear", "in", "out", "in-out"] as const) transitions.push({ type, duration_ms, ease });
    }
  }
  transitions.push({ type: "dip", duration_ms: 800, ease: "in-out", color: "#aB09fF" });
  for (const theme of ["neomustard", "cyanotype", "propaganda", "signal", "avant-garde", "bloom", "primetime"] as const) {
    transitions.push({ type: "stinger", duration_ms: 3500, stinger: { theme, title: "FIRST HALF", subtitle: "Example match", logo: "media:med_01EXAMPLE", accent: "#FF2d4B", hang_ms: 1000 } });
  }
  for (const look of ["theme", "wipe", "alert"] as const) transitions.push({ type: "stinger", duration_ms: 2000, stinger: { look, title: "WEEKEND" } });
  for (const duration_ms of [2000, 2001, 3500, 6000]) {
    transitions.push({ type: "stinger", duration_ms, stinger: {} });
    for (const hang_ms of [0, Math.floor(duration_ms * 3 / 5)]) transitions.push({ type: "stinger", duration_ms, stinger: { hang_ms } });
  }
  transitions.push({ type: "stinger", duration_ms: 2000, stinger: { title: "", subtitle: "" } });
  transitions.push({ type: "stinger", duration_ms: 2000, stinger: { title: "🌟".repeat(40), subtitle: "🌟".repeat(60) } });
  transitions.push({ type: "stinger", duration_ms: 2000, stinger: { logo: `media:med_${"x".repeat(120)}` } });
  for (const transition of transitions) {
    const value = playlistWithTransition(transition);
    const original = structuredClone(value);
    const logo = (transition as { stinger?: { logo?: string } }).stinger?.logo?.slice("media:".length);
    const media = new Map<string, "image">();
    if (logo) media.set(logo, "image");
    assert.deepEqual(validatePlaylistWrite(value, media), new Set(media.keys()), JSON.stringify(transition));
    assert.deepEqual(playlistIssues(value), [], JSON.stringify(transition));
    assert.deepEqual(value, original);
  }
});

test("a stinger logo must refer to an image in the bundle", () => {
  const value = playlistWithTransition({ type: "stinger", duration_ms: 2500, stinger: { logo: "media:med_LOGO" } });
  assert.throws(() => validatePlaylistWrite(value, new Map()), /logo.*missing.*med_LOGO/);
  assert.throws(() => validatePlaylistWrite(value, new Map([["med_LOGO", "video"]])), /logo.*image.*med_LOGO/);
});

test("both local authoring validators refuse transition rule violations at the server's member path", () => {
  const plain = (members: Record<string, unknown>) => ({ type: "crossfade", duration_ms: 200, ...members });
  const stinger = (members: Record<string, unknown>, duration_ms: unknown = 3500) => ({ type: "stinger", duration_ms, stinger: members });
  const cases: Array<[unknown, string]> = [
    ...[undefined, null, [], "crossfade", 200].map((value): [unknown, string] => [value, ""]),
    [{ duration_ms: 200 }, "type"],
    [{ type: "crossfade" }, "duration_ms"],
    [plain({ extra: true }), "extra"],
    [plain({ "extra/~": true }), "extra/~"],
    ...[null, 1, {}, ["crossfade"], "", "fade", "STINGER"].map((type): [unknown, string] => [plain({ type }), "type"]),
    ...[null, "200", -1, 60_001, 0.5, NaN, Infinity].map((duration_ms): [unknown, string] => [plain({ duration_ms }), "duration_ms"]),
    ...[null, "", "ease-in", 1, ["linear"]].map((ease): [unknown, string] => [plain({ ease }), "ease"]),
    [plain({ color: "#000000" }), "color"],
    ...[null, "#000", "#000000FF", "#GG0000", "#000000\n", 123].map((color): [unknown, string] => [{ type: "dip", duration_ms: 800, color }, "color"]),
    ...[null, {}, []].map((value): [unknown, string] => [plain({ stinger: value }), "stinger"]),
    [{ type: "stinger", duration_ms: 3500 }, "stinger"],
    ...[null, [], "title", 1].map((value): [unknown, string] => [{ type: "stinger", duration_ms: 3500, stinger: value }, "stinger"]),
    ...[0, 1999, 6001, 60_000, 3500.5].map((duration): [unknown, string] => [stinger({}, duration), "duration_ms"]),
    [stinger({ extra: true }), "stinger.extra"],
    [stinger({ duration_ms: 3500 }), "stinger.duration_ms"],
    [stinger({ hangMs: 1000 }), "stinger.hangMs"],
    ...[null, "", "unknown", "Primetime", "aurora", "folio", "manifesto", 1, ["aurora"]].map((theme): [unknown, string] => [stinger({ theme }), "stinger.theme"]),
    ...[null, "", "globe", "Wipe", 1].map((look): [unknown, string] => [stinger({ look }), "stinger.look"]),
    ...[null, 1, [], "x".repeat(41), "🌟".repeat(41)].map((title): [unknown, string] => [stinger({ title }), "stinger.title"]),
    ...[null, 1, [], "x".repeat(61), "🌟".repeat(61)].map((subtitle): [unknown, string] => [stinger({ subtitle }), "stinger.subtitle"]),
    ...[null, "#fff", "#11223344", "#GG0000", "#112233\n", 1].map((accent): [unknown, string] => [stinger({ accent }), "stinger.accent"]),
    // The server resolves a logo through the card media check, which accepts only media:med_<id>.
    ...[null, "", "media:", "media:example", `media:${"x".repeat(300)}`, `media:med_${"x".repeat(121)}`, "med_EXAMPLE", "MEDIA:med_EXAMPLE", "https://example.com/logo.png", 1].map((logo): [unknown, string] => [stinger({ logo }), "stinger.logo"]),
    ...[null, "1000", -1, 6001, 0.5, 2101, NaN, Infinity].map((hang_ms): [unknown, string] => [stinger({ hang_ms }), "stinger.hang_ms"]),
    [stinger({ hang_ms: 1201 }, 2001), "stinger.hang_ms"],
    ...["linear", "in", "out", "in-out", null].map((ease): [unknown, string] => [{ ...stinger({}), ease }, "ease"]),
    [{ ...stinger({}), color: "#000000" }, "color"],
  ];
  for (const type of ["swipe-left", "swipe-right", "swipe-up", "swipe-down", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "slide-left", "slide-right", "slide-up", "slide-down"]) {
    cases.push([plain({ type, color: "#000000" }), "color"], [plain({ type, stinger: {} }), "stinger"]);
  }
  for (const [transition, field] of cases) {
    const value = playlistWithTransition(transition);
    const path = `playlist.pages[0].transition${field ? `.${field}` : ""}`;
    assert.throws(() => validatePlaylistWrite(value, new Map()), (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "usage_error");
      assert.ok(error.problem.detail.startsWith(`${path} `), error.problem.detail);
      return true;
    }, JSON.stringify(transition) ?? "missing transition");
    const pointer = field.split(".").filter(Boolean).map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
    // The canonical schema decides validity and may add companion errors for a conditional rule;
    // the offending member's path must be among the issues.
    const issuePaths = playlistIssues(value).map((issue) => issue.path);
    assert.ok(issuePaths.includes(`/pages/0/transition${pointer}`), `${JSON.stringify(transition) ?? "missing transition"} -> ${issuePaths.join(", ")}`);
  }
});

test("playlist write accepts two iframe primitives on a page", () => {
  assert.deepEqual(validatePlaylistWrite(playlistWithPrimitives(TWO_IFRAMES), new Map()), new Set());
});

test("playlist write accepts a pasted iframe embed code as an iframe src, as the server reads it", () => {
  const code = '<iframe src="https://docs.google.com/presentation/d/e/2PACX-1vExample/embed?start=true&amp;loop=true" width="640" height="389"></iframe>';
  for (const src of [code, `  ${code}`, "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit"]) {
    assert.deepEqual(playlistIssues(playlistWithPrimitives([iframePrimitive("deck", src)])), [], `schema: ${src}`);
    assert.deepEqual(validatePlaylistWrite(playlistWithPrimitives([iframePrimitive("deck", src)]), new Map()), new Set(), src);
  }
  for (const src of ["docs.google.com/presentation", "javascript:alert(1)", "<script src=\"https://example.com/x.js\"></script>", ""]) {
    assert.throws(() => validatePlaylistWrite(playlistWithPrimitives([iframePrimitive("deck", src)]), new Map()), CliError, src);
  }
});

function iframeWith(fields: Record<string, unknown>) {
  return playlistWithPrimitives([{ ...iframePrimitive("web", "https://example.com/"), ...fields }]);
}

test("iframe src and fallback_src validation read actual attributes rather than quoted title text", () => {
  for (const key of ["src", "fallback_src"]) {
    const valid = '<iframe title="Sales > last week" src="https://example.com/board"></iframe>';
    assert.deepEqual(validatePlaylistWrite(iframeWith({ [key]: valid }), new Map()), new Set(), key);
    const invalid = '<iframe title="Example src=\'https://example.com/decoy\'" src="javascript:alert(1)"></iframe>';
    assert.throws(() => validatePlaylistWrite(iframeWith({ [key]: invalid }), new Map()), CliError, key);
  }
});

test("an iframe takes reload_s of 0 or 60 to 86400 seconds in the canonical schema and in a bundle", () => {
  for (const reload_s of [0, 60, 300, 86400]) {
    assert.deepEqual(playlistIssues(iframeWith({ reload_s })), [], `schema: ${reload_s}`);
    assert.deepEqual(validatePlaylistWrite(iframeWith({ reload_s }), new Map()), new Set(), `bundle: ${reload_s}`);
  }
  for (const reload_s of [1, 30, 59, 86401, -1, 60.5, "60", null]) {
    const paths = playlistIssues(iframeWith({ reload_s })).map((issue) => issue.path);
    assert.ok(paths.includes("/pages/0/primitives/0/reload_s"), `schema: ${JSON.stringify(reload_s)} -> ${paths.join(", ")}`);
    assert.throws(
      () => validatePlaylistWrite(iframeWith({ reload_s }), new Map()),
      (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /reload_s/.test(error.problem.detail),
      `bundle: ${JSON.stringify(reload_s)}`,
    );
  }
});

test("an iframe fallback_src takes the forms of src, including a pasted embed code, and an empty one is refused", () => {
  const code = '<iframe src="https://docs.google.com/presentation/d/e/2PACX-1vExample/embed?start=true&amp;loop=true" width="640"></iframe>';
  for (const fallback_src of ["https://status.example.com/offline", "http://192.168.1.20/board", code, `  ${code}`, "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit"]) {
    assert.deepEqual(playlistIssues(iframeWith({ fallback_src, reload_s: 120 })), [], `schema: ${fallback_src}`);
    assert.deepEqual(validatePlaylistWrite(iframeWith({ fallback_src, reload_s: 120 }), new Map()), new Set(), `bundle: ${fallback_src}`);
  }
  for (const fallback_src of ["", "docs.google.com/presentation", "javascript:alert(1)", '<script src="https://example.com/x.js"></script>', "<iframe></iframe>", null, 7]) {
    assert.notDeepEqual(playlistIssues(iframeWith({ fallback_src })), [], `schema: ${JSON.stringify(fallback_src)}`);
    assert.throws(() => validatePlaylistWrite(iframeWith({ fallback_src }), new Map()), CliError, `bundle: ${JSON.stringify(fallback_src)}`);
  }
  // A bundle names the field it refuses.
  assert.throws(
    () => validatePlaylistWrite(iframeWith({ fallback_src: "ftp://example.com/" }), new Map()),
    (error: unknown) => error instanceof CliError && /primitives\[0\]\.fallback_src must be an http or https URL/.test(error.problem.detail),
  );
});

test("an iframe navigation_allowlist is 1 to 64 strings of 1 to 2048 characters in the canonical schema and in a bundle", () => {
  const hosts = (count: number) => Array.from({ length: count }, (_, index) => `host${index}.example.com`);
  for (const navigation_allowlist of [["example.com"], ["https://*.example.com:*/docs/*", "10.0.0.5:8080/board", "*"], hosts(64), ["https://example.com/" + "a".repeat(2028)]]) {
    assert.deepEqual(playlistIssues(iframeWith({ navigation_allowlist })), [], `schema: ${JSON.stringify(navigation_allowlist).slice(0, 80)}`);
    assert.deepEqual(validatePlaylistWrite(iframeWith({ navigation_allowlist }), new Map()), new Set(), `bundle: ${JSON.stringify(navigation_allowlist).slice(0, 80)}`);
  }
  for (const navigation_allowlist of [[], hosts(65), [""], [7], ["example.com", null], "example.com", null, ["https://example.com/" + "a".repeat(2029)]]) {
    const label = JSON.stringify(navigation_allowlist)?.slice(0, 80);
    const paths = playlistIssues(iframeWith({ navigation_allowlist })).map((issue) => issue.path);
    assert.ok(paths.some((path) => path.startsWith("/pages/0/primitives/0/navigation_allowlist")), `schema: ${label} -> ${paths.join(", ")}`);
    assert.throws(
      () => validatePlaylistWrite(iframeWith({ navigation_allowlist }), new Map()),
      (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /navigation_allowlist/.test(error.problem.detail),
      `bundle: ${label}`,
    );
  }
});

test("playlist write accepts a panning background and a spinning badge", () => {
  assert.deepEqual(
    validatePlaylistWrite(playlistWithPrimitives([{
      id: "background",
      primitive: "image",
      selector: { by: "id", media_id: "med_background" },
      rect: { x: 0, y: 0, width: 2400, height: 1080 },
      layer: 0,
      content_fit: "cover",
      motion: { type: "path", points: [{ x: -480, y: 0 }], rate: 40, loop: "loop" },
    }]), new Map([["med_background", "image"]])),
    new Set(["med_background"]),
  );
  assert.deepEqual(
    validatePlaylistWrite(playlistWithPrimitives([{
      id: "badge",
      primitive: "image",
      selector: { by: "id", media_id: "med_badge" },
      rect: { x: 1640, y: 80, width: 200, height: 200 },
      layer: 1,
      content_fit: "contain",
      motion: { type: "spin", direction: "cw", speed: "slow" },
    }]), new Map([["med_badge", "image"]])),
    new Set(["med_badge"]),
  );
});

test("playlist write rejects spin on an iframe and a path with 65 points", () => {
  assert.throws(
    () => validatePlaylistWrite(playlistWithPrimitives([{
      ...iframePrimitive("web", "https://example.com/"),
      motion: { type: "spin", direction: "cw", speed: "slow" },
    }]), new Map()),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "usage_error");
      assert.match(error.problem.detail, /spin is not allowed/);
      return true;
    },
  );
  assert.throws(
    () => validatePlaylistWrite(playlistWithPrimitives([{
      id: "background",
      primitive: "image",
      selector: { by: "id", media_id: "med_background" },
      rect: { x: 0, y: 0, width: 2400, height: 1080 },
      layer: 0,
      content_fit: "cover",
      motion: {
        type: "path",
        points: Array.from({ length: 65 }, (_, index) => ({ x: index, y: 0 })),
        rate: 40,
        loop: "loop",
      },
    }]), new Map([["med_background", "image"]])),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "usage_error");
      assert.match(error.problem.detail, /1 to 64 waypoints/);
      return true;
    },
  );
});

test("playlist write rejects a third iframe primitive on a page", () => {
  const primitives = [...TWO_IFRAMES, iframePrimitive("web_c", "https://example.net/")];
  assert.throws(
    () => validatePlaylistWrite(playlistWithPrimitives(primitives), new Map()),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.problem.code, "usage_error");
      assert.match(error.problem.detail, /must contain at most 2 iframe primitives/);
      return true;
    },
  );
});

function soundtrackPlaylist(overrides: Record<string, unknown> = {}, cue?: unknown) {
  const base = playlistWithPrimitives(TWO_IFRAMES) as Record<string, any>;
  if (cue !== undefined) base.pages[0].audio_cue = cue;
  return { ...base, audio: { tracks: [{ id: "intro", media_id: "med_SONG" }, { id: "bed", media_id: "med_BED" }], loop: false, volume: 0.5 }, ...overrides };
}

const AUDIO_MEDIA = new Map([["med_SONG", "audio"], ["med_BED", "audio"], ["med_STILL", "image"]] as const);

test("playlist write accepts a soundtrack and a page cue and reports the track media", () => {
  assert.deepEqual(
    validatePlaylistWrite(soundtrackPlaylist({}, { track: "bed", restart: true }), AUDIO_MEDIA),
    new Set(["med_SONG", "med_BED"]),
  );
});

test("playlist write rejects malformed soundtracks and cues", () => {
  const cases: Array<[string, unknown]> = [
    ["no tracks", soundtrackPlaylist({ audio: { tracks: [] } })],
    ["duplicate id", soundtrackPlaylist({ audio: { tracks: [{ id: "a", media_id: "med_SONG" }, { id: "a", media_id: "med_BED" }] } })],
    ["image track", soundtrackPlaylist({ audio: { tracks: [{ id: "a", media_id: "med_STILL" }] } })],
    ["missing media", soundtrackPlaylist({ audio: { tracks: [{ id: "a", media_id: "med_GONE" }] } })],
    ["volume", soundtrackPlaylist({ audio: { tracks: [{ id: "a", media_id: "med_SONG" }], volume: 1.5 } })],
    ["extra key", soundtrackPlaylist({ audio: { tracks: [{ id: "a", media_id: "med_SONG" }], fade_ms: 200 } })],
    ["unknown cue track", soundtrackPlaylist({}, { track: "missing" })],
    ["cue without soundtrack", (() => { const value = playlistWithPrimitives(TWO_IFRAMES) as any; value.pages[0].audio_cue = { track: "intro" }; return value; })()],
  ];
  for (const [name, value] of cases) {
    assert.throws(() => validatePlaylistWrite(value, AUDIO_MEDIA), CliError, name);
  }
});

function imagePage(id: string, advance: unknown, cue?: unknown, imageOverrides: Record<string, unknown> = {}) {
  return {
    id,
    canvas: { width: 1920, height: 1080, background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 },
    advance,
    ...(cue === undefined ? {} : { audio_cue: cue }),
    primitives: [{
      id: "image",
      primitive: "image",
      selector: { by: "id", media_id: "med_STILL" },
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      layer: 0,
      content_fit: "contain",
      ...imageOverrides,
    }],
  };
}

function audioEndPlaylist(page: Record<string, unknown>, audio: unknown = { tracks: [{ id: "intro", media_id: "med_SONG" }, { id: "bed", media_id: "med_BED" }], loop: false, volume: 0.5 }) {
  return { name: "Album", ...(audio === null ? {} : { audio }), pages: [page] };
}

const AUDIO_END_MEDIA = new Set(["med_SONG", "med_BED", "med_STILL"]);

test("soundtrack audio_end page: a page cued to a track ends with it, with or without a max_ms hint", () => {
  const cue = { track: "bed", restart: true };
  assert.deepEqual(validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" }, cue)), AUDIO_MEDIA), AUDIO_END_MEDIA);
  assert.deepEqual(validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end", max_ms: 214_000 }, cue)), AUDIO_MEDIA), AUDIO_END_MEDIA);
  // A selector that matches several images plays one at a time, as on a duration page.
  const several = imagePage("one", { mode: "audio_end" }, cue, { selector: { by: "ids", media_ids: ["med_STILL", "med_STILL2"], one_at_a_time: true } });
  assert.doesNotThrow(() => validatePlaylistWrite(audioEndPlaylist(several), new Map([...AUDIO_MEDIA, ["med_STILL2", "image"] as const])));
});

test("soundtrack audio_end without cue, without soundtrack, or with a bad hint is refused", () => {
  const cue = { track: "bed", restart: true };
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" })), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && /pages\[0\]\.advance audio_end requires an audio_cue on the same page/.test(error.problem.detail),
  );
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" }), null), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && /audio_end requires an audio_cue/.test(error.problem.detail),
  );
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" }, cue), null), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && /requires a playlist audio soundtrack/.test(error.problem.detail),
  );
  assert.throws(() => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" }, { track: "missing" })), AUDIO_MEDIA), CliError);
  assert.throws(() => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end", max_ms: 500 }, cue)), AUDIO_MEDIA), CliError);
  assert.throws(() => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end", after_ms: 5000 }, cue)), AUDIO_MEDIA), CliError);
});

test("soundtrack audio_end image dwell: an audio_end page follows the duration page rules", () => {
  const cue = { track: "bed", restart: true };
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(imagePage("one", { mode: "audio_end" }, cue, { dwell_ms: 3000 })), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && /primitives\[0\]\.dwell_ms is not accepted/.test(error.problem.detail),
  );
  const several = imagePage("one", { mode: "audio_end" }, cue, { selector: { by: "ids", media_ids: ["med_STILL", "med_STILL2"] } });
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(several), new Map([...AUDIO_MEDIA, ["med_STILL2", "image"] as const])),
    (error: unknown) => error instanceof CliError && /multi-item selectors require one_at_a_time true/.test(error.problem.detail),
  );
});

test("soundtrack cued: cued is a boolean on the soundtrack", () => {
  const tracks = [{ id: "intro", media_id: "med_SONG" }, { id: "bed", media_id: "med_BED" }];
  const page = imagePage("one", { mode: "duration", after_ms: 5000 }, { track: "bed", restart: true });
  assert.deepEqual(validatePlaylistWrite(audioEndPlaylist(page, { tracks, loop: false, volume: 0.5, cued: true }), AUDIO_MEDIA), AUDIO_END_MEDIA);
  assert.doesNotThrow(() => validatePlaylistWrite(audioEndPlaylist(page, { tracks, cued: false }), AUDIO_MEDIA));
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(page, { tracks, cued: "yes" }), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && /cued/.test(error.problem.detail),
  );
});

test("soundtrack 128 tracks and 129 tracks: the limit is 128 and the refusal names it and the count", () => {
  const tracksOf = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `track_${index + 1}`, media_id: "med_SONG" }));
  const page = imagePage("one", { mode: "duration", after_ms: 5000 });
  assert.deepEqual(validatePlaylistWrite(audioEndPlaylist(page, { tracks: tracksOf(128) }), AUDIO_MEDIA), new Set(["med_SONG", "med_STILL"]));
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(page, { tracks: tracksOf(129) }), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError
      && error.problem.code === "usage_error"
      && error.problem.detail.includes("audio.tracks must contain 1 to 128 tracks; this playlist has 129."),
  );
  assert.throws(
    () => validatePlaylistWrite(audioEndPlaylist(page, { tracks: [] }), AUDIO_MEDIA),
    (error: unknown) => error instanceof CliError && error.problem.detail.includes("audio.tracks must contain 1 to 128 tracks; this playlist has 0."),
  );
});

test("a duration page may last until its YouTube video ends, and nothing else may ask for it", () => {
  const video = [iframePrimitive("video", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")];
  const withAdvance = (advance: unknown) => {
    const value = playlistWithPrimitives(video);
    return { ...value, pages: [{ ...value.pages[0], advance }] };
  };
  const until = { mode: "duration", after_ms: 45000, until: "video_end" };
  assert.deepEqual(playlistIssues(withAdvance(until)), []);
  assert.deepEqual(validatePlaylistWrite(withAdvance(until), new Map()), new Set());
  for (const advance of [{ ...until, until: "sunset" }, { ...until, until: true }, { mode: "application", max_ms: 5000, until: "video_end" }, { mode: "media_end", until: "video_end" }]) {
    assert.throws(() => validatePlaylistWrite(withAdvance(advance), new Map()), CliError, JSON.stringify(advance));
    assert.notDeepEqual(playlistIssues(withAdvance(advance)), [], JSON.stringify(advance));
  }
  assert.throws(
    () => validatePlaylistWrite(withAdvance({ ...until, until: "sunset" }), new Map()),
    (error: unknown) => error instanceof CliError && error.problem.detail.includes("until must be video_end"),
  );
});

const MEDIA_END_MEDIA = new Map([["med_clip", "video"], ["med_clip2", "video"], ["med_logo", "image"], ["med_badge", "image"]] as const);

function videoPrimitive(id: string, overrides: Record<string, unknown> = {}) {
  return { id, primitive: "video", selector: { by: "id", media_id: "med_clip" }, muted: true, loop: false, rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "contain", ...overrides };
}

function stillPrimitive(id: string, overrides: Record<string, unknown> = {}) {
  return { id, primitive: "image", selector: { by: "id", media_id: "med_logo" }, rect: { x: 40, y: 40, width: 200, height: 200 }, layer: 1, content_fit: "contain", ...overrides };
}

function mediaEndPlaylist(primitives: unknown[], advance: unknown = { mode: "media_end" }) {
  const value = playlistWithPrimitives(primitives);
  return { ...value, pages: [{ ...value.pages[0]!, advance }] };
}

test("a media_end page advances on its one video and takes any number of images beside it", () => {
  assert.deepEqual(validatePlaylistWrite(mediaEndPlaylist([videoPrimitive("clip")]), MEDIA_END_MEDIA), new Set(["med_clip"]));
  assert.deepEqual(
    validatePlaylistWrite(mediaEndPlaylist([videoPrimitive("clip"), stillPrimitive("logo"), stillPrimitive("badge", { selector: { by: "id", media_id: "med_badge" } })]), MEDIA_END_MEDIA),
    new Set(["med_clip", "med_logo", "med_badge"]),
  );
  // A max_ms hint is the server's to resolve and stays optional.
  assert.doesNotThrow(() => validatePlaylistWrite(mediaEndPlaylist([videoPrimitive("clip"), stillPrimitive("logo")], { mode: "media_end", max_ms: 60_000 }), MEDIA_END_MEDIA));
  // The video plays a selector as a sequence, as it always did.
  const sequence = videoPrimitive("clip", { selector: { by: "ids", media_ids: ["med_clip", "med_clip2"] } });
  assert.doesNotThrow(() => validatePlaylistWrite(mediaEndPlaylist([sequence, stillPrimitive("logo")]), MEDIA_END_MEDIA));
});

test("a media_end page needs exactly one video: images never drive the advance", () => {
  const refused = (primitives: unknown[], detail: RegExp) => assert.throws(
    () => validatePlaylistWrite(mediaEndPlaylist(primitives), MEDIA_END_MEDIA),
    (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && detail.test(error.problem.detail),
    JSON.stringify(primitives.map((primitive) => (primitive as { id: string }).id)),
  );
  const oneVideo = /pages\[0\] media_end needs exactly one video primitive; images never drive advance/;
  refused([stillPrimitive("logo")], oneVideo);
  refused([stillPrimitive("logo"), stillPrimitive("badge", { selector: { by: "id", media_id: "med_badge" } })], oneVideo);
  refused([videoPrimitive("clip"), videoPrimitive("clip_b", { selector: { by: "id", media_id: "med_clip2" } })], oneVideo);
  refused([videoPrimitive("clip", { loop: true }), stillPrimitive("logo")], /media_end video must not loop/);
  refused([videoPrimitive("clip"), iframePrimitive("web", "https://example.com/")], /media_end forbids iframe primitives/);
});

test("an image takes no dwell_ms on any page, and several images beside a video need one_at_a_time", () => {
  const dwelling = stillPrimitive("logo", { dwell_ms: 3000 });
  for (const value of [
    mediaEndPlaylist([videoPrimitive("clip"), dwelling]),
    mediaEndPlaylist([dwelling], { mode: "duration", after_ms: 5000 }),
  ]) {
    assert.throws(
      () => validatePlaylistWrite(value, MEDIA_END_MEDIA),
      (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /primitives\[\d\]\.dwell_ms is not accepted/.test(error.problem.detail),
    );
  }
  const several = (extra: Record<string, unknown> = {}) => stillPrimitive("logo", { selector: { by: "ids", media_ids: ["med_logo", "med_badge"], ...extra } });
  assert.doesNotThrow(() => validatePlaylistWrite(mediaEndPlaylist([videoPrimitive("clip"), several({ one_at_a_time: true })]), MEDIA_END_MEDIA));
  assert.throws(
    () => validatePlaylistWrite(mediaEndPlaylist([videoPrimitive("clip"), several()]), MEDIA_END_MEDIA),
    (error: unknown) => error instanceof CliError && /multi-item selectors require one_at_a_time true/.test(error.problem.detail),
  );
});

// Screen tokens in an iframe address (backend conformance cases "iframe src with ...").
const TOKEN_ADDRESSES = [
  "https://maps.example.com/venetian?kiosk={screen.field.kiosk_id}&level={screen.field.level}#at={screen.location.name}",
  "https://u:p@10.0.0.5:8080/{screen.id}/map",
  "https://maps.example.com/{screen.name}/{screen.timezone}?lat={screen.location.lat}&lon={screen.location.lon}&a={screen.location.address}",
  "https://maps.example.com/{screen.location}",
  '<iframe src="https://maps.example.com/m?k={screen.field.kiosk_id}&amp;l={screen.id}"></iframe>',
];

test("an iframe src and fallback_src take screen tokens in the path, query and fragment, in the canonical schema and in a bundle, and the stored string keeps its braces", () => {
  for (const address of TOKEN_ADDRESSES) {
    for (const fields of [{ src: address }, { fallback_src: address, reload_s: 120 }]) {
      const value = iframeWith(fields);
      const original = structuredClone(value);
      assert.deepEqual(playlistIssues(value), [], `schema: ${address}`);
      assert.deepEqual(validatePlaylistWrite(value, new Map()), new Set(), `bundle: ${address}`);
      assert.deepEqual(value, original, "validation never normalises the stored string");
    }
  }
});

test("an iframe src and fallback_src refuse screen tokens in the scheme, credentials, host or port, and in YouTube, document and BI addresses", () => {
  const refused = [
    "https://{screen.field.host}/x",
    "https://maps.example.com:{screen.field.port}/x",
    "https://{screen.field.user}:pw@maps.example.com/x",
    "https://u:{screen.field.pass}@maps.example.com/x",
    "{screen.field.scheme}://maps.example.com/x",
    "https://www.youtube.com/watch?v={screen.field.video}",
    "https://youtu.be/{screen.field.video}",
    "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit?slide={screen.field.slide}",
    "https://contoso.sharepoint.com/:p:/s/team/EAbc?e={screen.id}",
    "https://bi-0123456789abcdef0123.apps.example.com/view?k={screen.id}",
    '<iframe src="https://{screen.field.host}/x"></iframe>',
  ];
  for (const address of refused) {
    for (const key of ["src", "fallback_src"] as const) {
      const value = iframeWith({ [key]: address, ...(key === "fallback_src" ? { reload_s: 120 } : {}) });
      assert.deepEqual(playlistIssues(value).map((issue) => issue.path), [`/pages/0/primitives/0/${key}`], `schema: ${key} ${address}`);
      assert.throws(() => validatePlaylistWrite(value, new Map()), (error: unknown) => error instanceof CliError && error.problem.detail.includes(`.${key} `), `bundle: ${key} ${address}`);
    }
  }
  // The reason is named, so the author knows what to change.
  const host = playlistIssues(iframeWith({ src: "https://{screen.field.host}/x" }));
  assert.match(host[0]!.message, /only in the path, query or fragment/);
  assert.throws(() => validatePlaylistWrite(iframeWith({ src: "https://www.youtube.com/watch?v={screen.field.video}" }), new Map()), /YouTube link is rewritten/);
});

test("the bundle validator's screen token rules agree with the canonical validator", () => {
  for (const address of [...TOKEN_ADDRESSES, "https://{screen.id}.example.com/", "https://example.com:{screen.id}/", "https://www.youtube.com/watch?v={screen.id}",
    "https://example.com/{screen.field.UPPER}", "https://example.com/{screen.unknown}", "ftp://example.com/{screen.id}", "https://example.com/{screen.field.}"]) {
    const value = iframeWith({ src: address });
    const canonical = playlistIssues(value).length === 0;
    let bundle = true;
    try { validatePlaylistWrite(value, new Map()); } catch { bundle = false; }
    assert.equal(bundle, canonical, address);
  }
});

function applicationWith(fields: Record<string, unknown>, release = "rel_ready") {
  return playlistWithPrimitives([{
    id: "kiosk", primitive: "application", release_id: release, rect: { x: 0, y: 0, width: 100, height: 100 }, layer: 0, content_fit: "fill", ...fields,
  }]);
}

test("an application's params pass the canonical validator with the backend's name, value and length rules", () => {
  assert.deepEqual(playlistIssues(applicationWith({ params: { kiosk: "{screen.field.kiosk_id}", start: "lobby", where: "{screen.location.lat},{screen.location.lon}" } })), []);
  assert.deepEqual(playlistIssues(applicationWith({ params: {} })), []);
  const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`p${index}`, "x".repeat(200)]));
  assert.deepEqual(playlistIssues(applicationWith({ params: sixteen })), []);
  assert.deepEqual(playlistIssues(applicationWith({ params: Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`p${index}`, "{screen.field.kiosk_id}"])) })), []);
  for (const [params, label] of [
    [{ ticket: "x" }, "ticket name"], [{ policy: "x" }, "policy name"], [{ Kiosk: "x" }, "upper case name"], [{ kiosk: "x".repeat(513) }, "long value"],
    [{ kiosk: "a\nb" }, "control character"], [{ kiosk: 3 }, "not text"], [Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`p${index}`, "v"])), "too many members"],
    [Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`p${index}`, "é".repeat(512)])), "more than the launch URL allows"],
  ] as const) {
    assert.notDeepEqual(playlistIssues(applicationWith({ params })), [], label);
  }
  // The launch route is keyed by release: two primitives pinning one release carry the same params.
  const two = applicationWith({ params: { kiosk: "a" } });
  two.pages[0]!.primitives.push({ ...two.pages[0]!.primitives[0]!, id: "kiosk2", params: { kiosk: "b" } } as never);
  assert.match(playlistIssues(two)[0]!.message, /same params|must match the params/);
});

test("a bundle keeps an application out, so params never reach its write path", () => {
  assert.throws(() => validatePlaylistWrite(applicationWith({ params: { kiosk: "a" } }), new Map()), /do not support application primitives/);
});

const BACKGROUND = "bg_blockbuster-laser-rush__landscape__bottom-banner-73d2f112";

function playlistWithBackground(background: unknown, primitives: unknown[] = TWO_IFRAMES) {
  const value = playlistWithPrimitives(primitives);
  return { ...value, pages: [{ ...value.pages[0], canvas: { width: 1920, height: 1080, background } }] };
}

test("a canvas background is a colour, a gradient or a catalog image with an optional colour", () => {
  for (const background of [
    "#09111BFF",
    { type: "linear", stops: [{ at: 0, color: "#000000FF" }, { at: 1, color: "#FFFFFFFF" }] },
    { type: "image", background_id: BACKGROUND },
    { type: "image", background_id: BACKGROUND, color: "#09111BFF" },
    { type: "image", background_id: "bg_a-00000000" },
  ]) {
    assert.deepEqual(validatePlaylistWrite(playlistWithBackground(background), new Map()), new Set(), JSON.stringify(background));
  }
});

test("an image background takes exactly a catalog id and a canonical colour", () => {
  for (const background of [
    { type: "image" },
    { type: "image", background_id: "blockbuster-laser-rush" },
    { type: "image", background_id: "bg_x" },
    { type: "image", background_id: "bg_Upper-case-00000000" },
    { type: "image", background_id: `bg_${"a".repeat(160)}-00000000` },
    { type: "image", background_id: 7 },
    { type: "image", background_id: BACKGROUND, color: "#09111B" },
    { type: "image", background_id: BACKGROUND, color: "#09111bff" },
    { type: "image", background_id: BACKGROUND, color: 7 },
    { type: "image", background_id: BACKGROUND, fit: "cover" },
    { type: "image", background_id: BACKGROUND, stops: [] },
    { type: "photo", background_id: BACKGROUND },
  ]) {
    assert.throws(
      () => validatePlaylistWrite(playlistWithBackground(background), new Map()),
      (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /canvas\.background/.test(error.problem.detail),
      JSON.stringify(background),
    );
  }
});

test("a page holds 24 primitives whatever its background: an image background takes none of them", () => {
  const images = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: `image_${index}`, primitive: "image", selector: { by: "id", media_id: `med_${index}` },
    rect: { x: 0, y: 0, width: 100, height: 100 }, layer: index, content_fit: "contain",
  }));
  const known = new Map(Array.from({ length: 25 }, (_, index) => [`med_${index}`, "image" as const]));
  const image = { type: "image", background_id: BACKGROUND, color: "#09111BFF" };
  assert.equal(validatePlaylistWrite(playlistWithBackground(image, images(24)), known).size, 24);
  assert.equal(validatePlaylistWrite(playlistWithBackground("#09111BFF", images(24)), known).size, 24);
  assert.throws(
    () => validatePlaylistWrite(playlistWithBackground(image, images(25)), known),
    (error: unknown) => error instanceof CliError && error.problem.code === "usage_error" && /primitives must contain 1 to 24 primitives/.test(error.problem.detail),
  );
});

test("an image background sits beside any advance, media_end included", () => {
  const image = { type: "image", background_id: BACKGROUND, color: "#09111BFF" };
  const page = mediaEndPlaylist([videoPrimitive("clip")]);
  page.pages[0]!.canvas.background = image as never;
  assert.deepEqual(validatePlaylistWrite(page, MEDIA_END_MEDIA), new Set(["med_clip"]));
});

function soundVideo(overrides: Record<string, unknown> = {}) {
  return {
    id: "clip",
    primitive: "video",
    selector: { by: "id", media_id: "med_CLIP" },
    rect: { x: 0, y: 0, width: 1920, height: 1080 },
    layer: 0,
    content_fit: "contain",
    loop: false,
    ...overrides,
  };
}

const SOUND_MEDIA = new Map([["med_CLIP", "video"], ["med_SONG", "audio"]] as const);

function soundPlaylist(primitive: Record<string, unknown>, cue?: unknown) {
  const base = playlistWithPrimitives([primitive]) as Record<string, any>;
  if (cue !== undefined) base.pages[0].audio_cue = cue;
  return { ...base, audio: { tracks: [{ id: "intro", media_id: "med_SONG" }] } };
}

test("a video plays silent by default and with sound when muted is false; muted must be a boolean", () => {
  for (const muted of [undefined, true, false]) {
    const video = soundVideo(muted === undefined ? {} : { muted });
    assert.deepEqual(validatePlaylistWrite(soundPlaylist(video), SOUND_MEDIA), new Set(["med_CLIP", "med_SONG"]), String(muted));
    assert.deepEqual(playlistIssues(soundPlaylist(video)), [], `${String(muted)}: the generated validator agrees`);
  }
  assert.throws(
    () => validatePlaylistWrite(soundPlaylist(soundVideo({ muted: "no" })), SOUND_MEDIA),
    (error: unknown) => error instanceof CliError && /primitives\[0\]\.muted must be boolean/.test(error.problem.detail),
  );
});

test("a page with sound cannot cue the soundtrack, in both local validators", () => {
  const cue = { track: "intro" };
  assert.doesNotThrow(() => validatePlaylistWrite(soundPlaylist(soundVideo({ muted: true }), cue), SOUND_MEDIA), "a silent video may cue");
  assert.throws(
    () => validatePlaylistWrite(soundPlaylist(soundVideo({ muted: false }), cue), SOUND_MEDIA),
    (error: unknown) => error instanceof CliError && /pages\[0\]\.audio_cue: a page with sound cannot cue the soundtrack\./.test(error.problem.detail),
  );
  assert.deepEqual(playlistIssues(soundPlaylist(soundVideo({ muted: true }), cue)), []);
  assert.deepEqual(playlistIssues(soundPlaylist(soundVideo({ muted: false }), cue)), [{ path: "/pages/0/audio_cue", message: "a page with sound cannot cue the soundtrack" }]);
  // A stream with sound carries the same rule in the generated validator.
  const stream = { id: "live", primitive: "stream", sources: [{ protocol: "hls", url: "https://example.com/live.m3u8" }], fallback_media_id: "med_CLIP", muted: false, rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "contain" };
  assert.deepEqual(playlistIssues(soundPlaylist(stream, cue)).map((issue) => issue.message), ["a page with sound cannot cue the soundtrack"]);
});

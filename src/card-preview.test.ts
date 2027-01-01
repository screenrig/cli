import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import { buildCardPreviewHtml, escapeHtmlAttr, validateRendererAssetSrc, withCardPreview, type CardPreviewInput } from "./card-preview.js";
import { processRuntime, type CliRuntime } from "./runtime.js";
import { testTemp } from "./test-temp.js";

/** RGBA pixels of an 8-bit, non-interlaced RGB or RGBA PNG: inflate the IDAT stream and undo each scanline's filter. */
function decodePng(png: Buffer): { width: number; height: number; data: Uint8Array } {
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "not a PNG");
  let width = 0, height = 0, channels = 0;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset), type = png.toString("latin1", offset + 4, offset + 8), body = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.equal(body[8], 8, "bit depth");
      assert.ok(body[9] === 2 || body[9] === 6, `color type ${body[9]}`);
      assert.equal(body[12], 0, "interlaced");
      channels = body[9] === 6 ? 4 : 3;
    } else if (type === "IDAT") chunks.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * channels, out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[y * stride + x - channels]! : 0, up = y > 0 ? out[(y - 1) * stride + x]! : 0, upLeft = y > 0 && x >= channels ? out[(y - 1) * stride + x - channels]! : 0;
      const guess = left + up - upLeft, pl = Math.abs(guess - left), pu = Math.abs(guess - up), pul = Math.abs(guess - upLeft);
      const predictor = [0, left, up, (left + up) >> 1, pl <= pu && pl <= pul ? left : pu <= pul ? up : upLeft][filter];
      assert.notEqual(predictor, undefined, `PNG filter ${filter}`);
      out[y * stride + x] = (line[x]! + predictor!) & 255;
    }
  }
  if (channels === 4) return { width, height, data: out };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([out[i * 3]!, out[i * 3 + 1]!, out[i * 3 + 2]!, 255], i * 4);
  return { width, height, data: rgba };
}

/** The smallest valid WebAssembly module. */
const ENGINE_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/**
 * Serves a stub public card renderer (`script`) in place of the site's and returns a runtime that drives the test browser.
 * `engine` links the CardML engine's wasm as an index of CardML 2 cards does (`stale` adds the wasm2js link older indexes carried); `tamper` serves other bytes under a link's digest.
 */
function stubPublicRenderer(t: TestContext, directory: string, script: string, options: { engine?: boolean; stale?: boolean; tamper?: string } = {}): CliRuntime & { requested: string[] } {
  const assets = new Map<string, string | Buffer>([["/cards/renderer.js", script], ["/cards/sandbox.js", ""], ["/cards/fonts.css", ""]]);
  const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const link = (src: string) => ({ src, sha256: digest(assets.get(src)!) });
  const web: Record<string, unknown> = { script: link("/cards/renderer.js"), sandbox: link("/cards/sandbox.js"), fonts: link("/cards/fonts.css") };
  if (options.engine) {
    assets.set("/cards/_web/cardml_core.wasm", ENGINE_WASM);
    web.engine = { wasm: link("/cards/_web/cardml_core.wasm") };
    if (options.stale) {
      // A link the preview never follows: the fetch mock has no such asset, so a request for it fails the preview.
      web.engine = { ...(web.engine as object), wasm2js: { src: "/cards/_web/cardml_core.wasm2js.js", sha256: "1".repeat(64) } };
    }
  }
  if (options.tamper) assets.set(options.tamper, "not what the index promised");
  const requested: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    const pathname = new URL(String(url)).pathname;
    requested.push(pathname);
    if (pathname === "/cards/index.json") return Response.json({ web });
    assert.ok(assets.has(pathname), `unexpected asset ${pathname}`);
    return new Response(assets.get(pathname));
  });
  return Object.assign({ ...processRuntime(), homedir: () => directory, settings: { ...process.env, TMPDIR: directory, SCREENRIG_BROWSER: process.env.SCREENRIG_TEST_BROWSER } }, { requested });
}

const browser = { skip: process.platform === "win32" || !process.env.SCREENRIG_TEST_BROWSER };

/**
 * A renderer that loads the CardML engine the way the drop-in's core does (an XMLHttpRequest for the module, compiled with
 * WebAssembly.compile), so the page's policy and the asset pipe are what decide.
 */
const ENGINE_RENDERER = `(function(){
  let core=null;
  window.ScreenRigCards={
    configure(options){if(options.cardmlCore!==undefined)core=options.cardmlCore;},
    versions(){return {cards:{clock:'2.0.0'}}}, manifest(){return {}}, place(){return {x:0,y:0,w:320,h:180,rotation:0}},
    mount(element,options){
      if(!core||Object.keys(core).join()!=='wasm'){options.onFailed('cardml-core-missing');return {};}
      const x=new XMLHttpRequest();
      x.open('GET',core.wasm);x.responseType='arraybuffer';
      x.onload=()=>WebAssembly.compile(x.response).then(()=>{element.dataset.engine='wasm';element.style.background='#33aa55';options.onReady();},
        error=>options.onFailed('wasm-refused: '+error.message));
      x.onerror=()=>options.onFailed('xhr-blocked');
      x.send();
      return {};
    }
  };
})();`;

test("a card with no model draws with the engine the index links, fetched, verified and handed to the page", browser, async t => {
  const directory = await testTemp("card-preview-engine-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  // An index that still links wasm2js: the preview fetches and configures the wasm only.
  const runtime = stubPublicRenderer(t, directory, ENGINE_RENDERER, { engine: true, stale: true });
  await withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async renderer => {
    const answer = await renderer.render({ card: "clock", width: 320, height: 180 });
    assert.deepEqual([...decodePng(answer.png).data.subarray(0, 3)], [0x33, 0xaa, 0x55]);
  });
  assert.ok(runtime.requested.includes("/cards/_web/cardml_core.wasm"));
  assert.ok(!runtime.requested.some(pathname => pathname.includes("wasm2js")));
  // The file is kept by digest, so the next preview reads it from the cache.
  const cached = await readdir(path.join(directory, ".cache", "screenrig", "preview"));
  assert.ok(cached.includes(createHash("sha256").update(ENGINE_WASM).digest("hex")));
});

test("a custom API cannot nominate a renderer without an independent index digest", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("untrusted origin"));
  const runtime = { ...processRuntime(), settings: {} };
  for (const apiUrl of ["https://api.other.test", "https://api.screenrig.ai:444", "https://api.user.apps.screenrig.ai", "https://api.screenrig.ai.example.org"]) {
    await assert.rejects(withCardPreview({ apiUrl, runtime }, async () => assert.fail("no browser")), /SCREENRIG_CARDS_INDEX_SHA256/);
  }
  for (const apiUrl of ["http://api.screenrig.ai", "https://name@api.screenrig.ai"]) {
    await assert.rejects(withCardPreview({ apiUrl, runtime }, async () => assert.fail("no browser")), /HTTPS renderer/);
  }
  const settings = { SCREENRIG_CARDS_INDEX_SHA256: "invalid" };
  await assert.rejects(withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime: { ...runtime, settings } }, async () => assert.fail("no browser")), /lowercase hexadecimal/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("check the exact index bytes before parsing metadata or touching the renderer cache", async t => {
  const body = '{"web":{}}\n';
  const digest = createHash("sha256").update(body).digest("hex");
  const settings = { SCREENRIG_CARDS_INDEX_SHA256: digest };
  const runtime = { ...processRuntime(), settings, homedir: () => assert.fail("must not open cache") };
  const origins: string[] = [];
  let served = body;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.equal(url.pathname, "/cards/index.json");
    origins.push(url.origin);
    return new Response(served);
  });
  const preview = (apiUrl: string) => withCardPreview({ apiUrl, runtime }, async () => assert.fail("no browser"));
  await assert.rejects(preview("https://api.example.test"), /no web renderer/);
  served = body.trim();
  await assert.rejects(preview("https://api.example.test"), /does not match/);
  await assert.rejects(preview("https://api.screenrig.ai"), /does not match/);
  served = " ".repeat(4 * 1024 * 1024 + 1);
  await assert.rejects(preview("https://api.screenrig.ai"), /size limit/);
  assert.deepEqual(origins, ["https://example.test", "https://example.test", "https://screenrig.ai", "https://screenrig.ai"]);
});

test("preview restores a corrupted renderer from verified bytes and rechecks it on reuse", async t => {
  const directory = await testTemp("card-preview-cache-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cache = path.join(directory, ".cache", "screenrig", "preview");
  await mkdir(cache, { recursive: true });
  const file = path.join(cache, createHash("sha256").update(ENGINE_RENDERER).digest("hex"));
  await writeFile(file, "changed");
  const runtime = stubPublicRenderer(t, directory, ENGINE_RENDERER, { engine: true, tamper: "/cards/_web/cardml_core.wasm" });
  const preview = () => withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async () => assert.fail("no browser"));
  await assert.rejects(preview(), /failed its digest/);
  assert.equal(await readFile(file, "utf8"), ENGINE_RENDERER);
  assert.ok(runtime.requested.includes("/cards/renderer.js"));
  runtime.requested.length = 0;
  await assert.rejects(preview(), /failed its digest/);
  assert.deepEqual(runtime.requested, ["/cards/index.json", "/cards/_web/cardml_core.wasm"]);
});

test("an engine file that fails its digest stops the preview before a browser starts", async t => {
  const directory = await testTemp("card-preview-engine-bad-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = stubPublicRenderer(t, directory, ENGINE_RENDERER, { engine: true, tamper: "/cards/_web/cardml_core.wasm" });
  await assert.rejects(withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async () => assert.fail("no browser")), /failed its digest/);
});

test("a malformed engine link is refused", async t => {
  const directory = await testTemp("card-preview-engine-link-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ web: { script: { src: "/cards/a.js", sha256: "0".repeat(64) }, sandbox: { src: "/cards/b.js", sha256: "0".repeat(64) }, fonts: { src: "/cards/c.css", sha256: "0".repeat(64) }, engine: { wasm: { sha256: "0".repeat(64) } } } }));
  await assert.rejects(withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime: { ...processRuntime(), homedir: () => directory } }, async () => assert.fail("no browser")), /Invalid public renderer asset reference/);
});

test("a card of an index with no engine draws as before, with nothing configured for the engine", browser, async t => {
  const directory = await testTemp("card-preview-no-engine-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = `window.ScreenRigCards={
    configure(options){window.configured=Object.keys(options).sort().join();}, versions(){return {cards:{clock:'1.0.0'}}}, manifest(){return {}},
    place(){return {x:0,y:0,w:320,h:180,rotation:0}},
    mount(element,options){element.style.background=window.configured==='cardmlSandbox'?'#33aa55':'#cc3300';options.onReady();return {};}
  };`;
  const runtime = stubPublicRenderer(t, directory, script);
  await withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async renderer => {
    const answer = await renderer.render({ card: "clock", width: 320, height: 180 });
    const pixels = decodePng(answer.png).data;
    assert.deepEqual([...pixels.subarray(0, 3)], [0x33, 0xaa, 0x55]);
  });
});

test("standalone card pixels occupy the reported layout rectangle, as in a playlist", browser, async t => {
  const directory = await testTemp("card-preview-layout-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  // A solid renderer exposes the host's viewport and clipping without fonts,
  // public network access, animations or card-specific content affecting pixels.
  const boxes = {
    full: { x: 0, y: 0, w: 1920, h: 1080, rotation: 0 },
    strip: { x: 0, y: 960, w: 1920, h: 120, rotation: 0 },
    corner: { x: 1650, y: 810, w: 270, h: 270, rotation: 0 },
    chip: { x: 1650, y: 980, w: 240, h: 70, rotation: 0 },
    center: { x: 510, y: 330, w: 900, h: 420, rotation: 0 },
    wide: { x: 30, y: 80, w: 1860, h: 920, rotation: 0 },
    header: { x: 0, y: 0, w: 1920, h: 80, rotation: 0 },
    footer: { x: 0, y: 1000, w: 1920, h: 80, rotation: 0 },
  };
  // A corner or chip anchored to a top corner sits at the top of the screen.
  const tops = {
    corner: { x: 0, y: 0, w: 270, h: 270, rotation: 0 },
    chip: { x: 30, y: 30, w: 240, h: 70, rotation: 0 },
  };
  const script = `window.ScreenRigCards={
    configure(){}, versions(){return {cards:{test:'1.0.0'}}}, manifest(){return {}},
    place(layout,anchor){return ((anchor||'').indexOf('top')===0&&(${JSON.stringify(tops)})[layout]) || (${JSON.stringify(boxes)})[layout] || (${JSON.stringify(boxes.full)})},
    mount(element,options){element.style.background='#cc3300';options.onReady();return {}}
  };`;
  const runtime = stubPublicRenderer(t, directory, script);
  await withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async renderer => {
    const rect = { x: 100, y: 200, width: 400, height: 300 };
    const cases: Array<{ input: Partial<CardPreviewInput>; expected: { x: number; y: number; w: number; h: number; rotation: number } }> = [
      ...Object.entries(boxes).map(([layout, expected]) => ({ input: { layout, anchor: "bottom-right" }, expected })),
      { input: { layout: "free", placement: { rect, strips: [] } }, expected: { x: 100, y: 200, w: 400, h: 300, rotation: 0 } },
      { input: { layout: "corner", anchor: "bottom-right", placement: { strips: ["bottom"] } }, expected: { ...boxes.corner, y: 690 } },
      // A wide card ignores the strips on the page, as center does.
      { input: { layout: "wide", placement: { strips: ["top", "bottom", "left", "right"] } }, expected: boxes.wide },
      // A header and a footer are full-width bars that ignore the page's strips and bars, as wide does.
      { input: { layout: "header", placement: { strips: ["top", "bottom"], bars: ["header", "footer"] } }, expected: boxes.header },
      { input: { layout: "footer", placement: { strips: ["top", "bottom"], bars: ["header", "footer"] } }, expected: boxes.footer },
      // A corner or chip moves in 80 past the bar on its top or bottom edge, 120 past a strip, the larger when both hold the edge.
      { input: { layout: "chip", anchor: "bottom-right", placement: { strips: [], bars: ["footer"] } }, expected: { ...boxes.chip, y: 900 } },
      { input: { layout: "corner", anchor: "top-left", placement: { strips: [], bars: ["header"] } }, expected: { ...tops.corner, y: 80 } },
      { input: { layout: "chip", anchor: "top-right", placement: { strips: ["top"], bars: ["header"] } }, expected: { ...tops.chip, y: 150 } },
      { input: { layout: "chip", anchor: "bottom-right", placement: { strips: [], bars: ["header"] } }, expected: boxes.chip },
      { input: { layout: "chip", anchor: "top-right", placement: { strips: [], bars: ["footer"] } }, expected: tops.chip },
      { input: { layout: "corner", anchor: "bottom-right", placement: { strips: ["bottom"], bars: ["footer"] } }, expected: { ...boxes.corner, y: 690 } },
      { input: { layout: "chip", anchor: "bottom-right", placement: { strips: ["right"], bars: ["footer", "header"] } }, expected: { ...boxes.chip, x: 1530, y: 900 } },
    ];
    for (const { input, expected } of cases) {
      const standalone = await renderer.render({ card: "test", width: 1920, height: 1080, ...input });
      assert.deepEqual(standalone.result.geometry, expected);
      const decoded = decodePng(standalone.png);
      assert.equal(decoded.width, 1920);
      assert.equal(decoded.height, 1080);
      const pixels = decoded.data;
      let painted = 0;
      for (let y = 0; y < 1080; y++) for (let x = 0; x < 1920; x++) {
        const alpha = pixels[(y * 1920 + x) * 4 + 3];
        const inside = x >= expected.x && x < expected.x + expected.w && y >= expected.y && y < expected.y + expected.h;
        assert.equal(alpha, inside ? 255 : 0, `${input.layout}: pixel ${x},${y}`);
        if (alpha) painted++;
      }
      assert.equal(painted, expected.w * expected.h);
      if (!input.placement) {
        const playlist = await renderer.render({ card: "test", width: 1920, height: 1080, ...input, placement: { strips: [] } });
        assert.deepEqual(standalone.png, playlist.png, `${input.layout}: standalone and playlist must agree`);
      }
    }
  });
});

test("card preview escapes HTML attributes and rejects unsafe renderer asset references", async t => {
  assert.equal(escapeHtmlAttr('/cards/x" onload="evil()\'<>'), "/cards/x&quot; onload=&quot;evil()&#39;&lt;&gt;");
  const html = buildCardPreviewHtml({
    fontsSrc: '/cards/fonts.css"><script>alert(1)</script>',
    scriptSrc: "/cards/renderer.js' onclick='alert(1)",
    sandboxSrc: "/cards/sandbox.js",
    payloadJson: "{}",
  });
  assert.match(html, /href="\/cards\/fonts\.css&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;"/);
  assert.match(html, /src="\/cards\/renderer\.js&#39; onclick=&#39;alert\(1\)"/);

  const origin = new URL("https://example.test");
  for (const badSrc of [
    '/cards/fonts.css"><script>evil()',
    "/cards/fonts.css' onclick='evil()",
    "/cards/foo bar.js",
    "/cards/../evil.js",
    "/cards/inner/../renderer.js",
    "/cards/%2e%2e/external.js",
    "/cards/renderer.js?other",
    "/cards/fonts.css#script",
    "/other/renderer.js",
  ]) {
    assert.throws(() => validateRendererAssetSrc(badSrc, origin), /Invalid public renderer asset reference/);
  }
  assert.equal(validateRendererAssetSrc("/cards/renderer.js", origin), "/cards/renderer.js");

  const directory = await testTemp("card-preview-bad-src-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => Response.json({
    web: {
      script: { src: '/cards/renderer.js"><script>evil()', sha256: "a".repeat(64) },
      sandbox: { src: "/cards/sandbox.js", sha256: "b".repeat(64) },
      fonts: { src: "/cards/fonts.css", sha256: "c".repeat(64) },
    },
  }));
  const runtime = { ...processRuntime(), homedir: () => directory, settings: { ...process.env, TMPDIR: directory } };
  await assert.rejects(
    () => withCardPreview({ apiUrl: "https://api.screenrig.ai", runtime }, async () => undefined),
    /Invalid public renderer asset reference/,
  );
});

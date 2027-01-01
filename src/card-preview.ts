import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ApiClient } from "./client.js";
import type { CliRuntime } from "./runtime.js";
import { apexHost } from "./apex-origin.js";
import { LOCAL_DEV_API_URL } from "./config.js";
import { withPreviewBrowser, type PreviewAsset, type PreviewBrowser } from "./headless-preview.js";
import { CliError, usageError } from "./problems.js";

type Json = Record<string, any>;
export interface CardPreviewInput {
  card: string; major?: number; params?: Json; data?: Json; feed?: Json;
  layout?: string; anchor?: string; width: number; height: number;
  now?: string; timezone?: string;
  /**
   * What the page around the card holds: its free rect, the edges that hold a strip, and the bars (`header` along
   * the top edge, `footer` along the bottom edge). A corner or chip moves in past them.
   */
  placement?: { rect?: { x: number; y: number; width: number; height: number }; strips: string[]; bars?: string[] };
}

/** JSON for a <script> body: no `<` can end the element. */
const inlineJson = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c");

const ASSET_TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm" };

/**
 * The renderer's files, in the order the page needs them: the drop-in, the CardML 1 sandbox, the fonts and, when the
 * index links one, the WebAssembly engine that draws a card with no model.
 */
function rendererLinks(web: Json): { links: Json[]; engine: { wasm: string } | undefined } {
  if (web.font_files !== undefined && !Array.isArray(web.font_files)) throw usageError("Invalid public renderer asset reference.");
  const engine = web.engine;
  if (engine !== undefined && (!engine || typeof engine.wasm?.src !== "string")) throw usageError("Invalid public renderer asset reference.");
  return {
    links: [web.script, web.sandbox, web.fonts, ...(web.font_files ?? []), ...(engine ? [engine.wasm] : [])],
    engine: engine && { wasm: engine.wasm.src },
  };
}

/** Escape a string for safe interpolation inside a double-quoted HTML attribute. */
export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Validate a renderer asset reference from `/cards/index.json` against safe `/cards/` paths. */
export function validateRendererAssetSrc(src: unknown, origin: URL): string {
  if (typeof src !== "string" || !/^\/cards\/[a-z0-9._/-]+$/.test(src)) {
    throw usageError("Invalid public renderer asset reference.");
  }
  const resolved = new URL(src, origin);
  if (resolved.origin !== origin.origin || resolved.pathname !== src) {
    throw usageError("Invalid public renderer asset reference.");
  }
  return resolved.pathname;
}

/** Build the self-contained HTML document used to render a card inside the preview browser. */
export function buildCardPreviewHtml(options: {
  fontsSrc: string;
  scriptSrc: string;
  sandboxSrc: string;
  payloadJson: string;
  engine?: { wasm: string };
}): string {
  const fontsHref = escapeHtmlAttr(options.fontsSrc);
  const scriptHref = escapeHtmlAttr(options.scriptSrc);
  return `<!doctype html><html><head><link rel="stylesheet" href="${fontsHref}"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}#card{position:absolute;inset:0}</style><script src="${scriptHref}"></script></head><body><div id="card"></div><script>
          const p=${options.payloadJson};
          window.onerror=(message)=>window.previewError=String(message);
          window.onunhandledrejection=(event)=>window.previewError=String(event.reason?.message||event.reason);
          (async()=>{
            await document.fonts.ready;
            const api=window.ScreenRigCards;
            api.configure({cardmlSandbox:()=>new Worker(${inlineJson(options.sandboxSrc)})${options.engine ? `,cardmlCore:${inlineJson(options.engine)}` : ""}});
            const version=api.versions().cards[p.card];
            if(!version || (p.major!==undefined && Number(version.split('.')[0])!==p.major)) throw new Error('Published renderer does not carry '+p.card+' major '+p.major);
            const manifest=api.manifest(p.card);
            window.previewFeed=manifest.feed;
            const params=Object.assign({},p.params,p.layout?{layout:p.layout}:{},p.anchor?{anchor:p.anchor}:{});
            let geometry=api.place(p.layout||'full',p.anchor||'',p.width,p.height);
            if(p.placement){
              if(p.layout==='free'&&p.placement.rect){const r=p.placement.rect;geometry={x:r.x,y:r.y,w:r.width,h:r.height,rotation:0};}
              if(p.layout==='corner'||p.layout==='chip'){
                // A strip is 120 high and a header or footer 80, in design units; the larger wins where both hold an edge.
                const thickness=api.place('strip','bottom',p.width,p.height).h;
                const bar=thickness*80/120;
                const anchor=p.anchor||'top-right';
                const strips=p.placement.strips||[],bars=p.placement.bars||[];
                const held=(edge)=>anchor.indexOf(edge)>=0&&strips.indexOf(edge)>=0;
                const inset=(edge,barName)=>Math.max(held(edge)?thickness:0,anchor.indexOf(edge)>=0&&bars.indexOf(barName)>=0?bar:0);
                if(held('left'))geometry.x+=thickness;else if(held('right'))geometry.x-=thickness;
                if(anchor.indexOf('top')>=0)geometry.y+=inset('top','header');else if(anchor.indexOf('bottom')>=0)geometry.y-=inset('bottom','footer');
              }
            }
            Object.assign(document.getElementById('card').style,{inset:'auto',left:geometry.x+'px',top:geometry.y+'px',width:geometry.w+'px',height:geometry.h+'px',transform:'rotate('+geometry.rotation+'deg)'});
            const handle=api.mount(document.getElementById('card'),{cardId:p.card,params,dataKey:p.data?'preview':'',dataSource:p.data?{fetch:(key,done)=>done(p.data)}:null,feed:p.feed||null,mediaResolver:{resolve:(src,done)=>done(typeof src==='string'&&/^media:(?:(?:stage|qa|development)_)?med_[A-Za-z0-9_-]+$/.test(src)?'/preview-media/'+src.slice(6):'')},active:true,fadeMs:0,frozenNowMs:p.now?Date.parse(p.now):Date.now(),timeZone:p.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone,onFailed:(code,cause)=>window.previewError=cause?code+': '+cause:code,onReady:()=>requestAnimationFrame(async()=>{await document.fonts.ready;await Promise.all(Array.from(document.images).filter(img=>img.getAttribute('src')).map(img=>img.decode().catch(()=>{})));requestAnimationFrame(()=>{window.previewResult={card:p.card,version,geometry,feed:manifest.feed,unrendered:[]};window.previewReady=true;});})});
          })().catch(e=>window.previewError=e.message);
        </script></body></html>`;
}

const ASSET_LIMIT = 32 * 1024 * 1024;
const INDEX_LIMIT = 4 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

// A custom API URL must not silently select arbitrary code to receive project data.
function rendererOrigin(apiUrl: string, digest: string | undefined): URL {
  const api = new URL(apiUrl);
  const local = api.origin === LOCAL_DEV_API_URL;
  if (api.username || api.password || (!local && api.protocol !== "https:")) {
    throw usageError("Card previews require an HTTPS renderer origin without credentials.");
  }
  const host = apexHost(api.hostname);
  const official = host && !api.port && /^(?:[a-z0-9-]+\.)?screenrig\.ai$/.test(host);
  if (digest === undefined && !official && !local) {
    throw usageError("For a custom renderer, set SCREENRIG_CARDS_INDEX_SHA256 to the independently verified SHA-256 of /cards/index.json.");
  }
  if (digest !== undefined && !SHA256.test(digest)) {
    throw usageError("SCREENRIG_CARDS_INDEX_SHA256 must be a 64-digit lowercase hexadecimal SHA-256.");
  }
  if (host) api.hostname = host;
  return api;
}

async function rendererBytes(response: Response, limit: number) {
  if (!response.body) throw usageError("Empty public card renderer response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw usageError("Public card renderer response exceeds its size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Public renderer bytes are verified before a local browser ever sees project data. */
export async function withCardPreview<T>(options: { apiUrl: string; runtime: CliRuntime; client?: ApiClient }, work: (renderer: LocalCardPreview) => Promise<T>): Promise<T> {
  const digest = options.runtime.settings.SCREENRIG_CARDS_INDEX_SHA256;
  const origin = rendererOrigin(options.apiUrl, digest);
  const response = await fetch(new URL("/cards/index.json?local-preview=" + Date.now(), origin), { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (!response.ok) throw usageError(`Cannot load the public card renderer (${response.status}).`);
  const indexBytes = await rendererBytes(response, INDEX_LIMIT);
  if (digest !== undefined && createHash("sha256").update(indexBytes).digest("hex") !== digest) {
    throw usageError("The public cards index does not match SCREENRIG_CARDS_INDEX_SHA256.");
  }
  const index = JSON.parse(indexBytes.toString("utf8")) as Json;
  if (!index?.web?.script || !index.web?.sandbox || !index.web?.fonts) throw usageError("The public cards index has no web renderer.");
  const assets = new Map<string, PreviewAsset>();
  const cache = path.join(options.runtime.homedir(), ".cache", "screenrig", "preview");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const { links, engine } = rendererLinks(index.web);
  for (const link of links) {
    const pathname = validateRendererAssetSrc(link?.src, origin);
    if (assets.has(pathname) || typeof link.sha256 !== "string" || !SHA256.test(link.sha256)) throw usageError("Invalid public renderer asset reference.");
    const filename = path.join(cache, link.sha256);
    let bytes = await readFile(filename).catch(() => undefined);
    const valid = (value: Buffer): boolean => value.length <= ASSET_LIMIT && createHash("sha256").update(value).digest("hex") === link.sha256;
    if (!bytes || !valid(bytes)) {
      const answer = await fetch(new URL(link.src, origin), { signal: AbortSignal.timeout(30_000), redirect: "error" });
      if (!answer.ok) throw usageError(`Cannot load a public card renderer asset (${answer.status}).`);
      bytes = await rendererBytes(answer, ASSET_LIMIT);
      if (!valid(bytes)) throw usageError("Public card renderer asset failed its digest or size check.");
      const temp = `${filename}.${randomBytes(8).toString("hex")}.tmp`;
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
      await handle.close();
      try {
        await rename(temp, filename);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    assets.set(pathname, { bytes, type: ASSET_TYPES[path.extname(pathname)] ?? "font/ttf" });
  }
  return await withPreviewBrowser(options.runtime.settings, async (browser: PreviewBrowser) => work({
      async render(input) {
        if (![input.width, input.height].every((size) => Number.isSafeInteger(size) && size > 0 && size <= 8192)) throw usageError("Preview dimensions must be integers from 1 to 8192.");
        if (input.now && !Number.isFinite(Date.parse(input.now))) throw usageError("--now must be an ISO timestamp.");
        if (input.timezone) { try { new Intl.DateTimeFormat("en", { timeZone: input.timezone }); } catch { throw usageError("--timezone must be an IANA timezone."); } }
        if (input.params && (typeof input.params !== "object" || Array.isArray(input.params))) throw usageError("Card params must be a JSON object.");
        const unrendered: string[] = [];
        // Resolve project images in Node. The browser has no project credential.
        async function resolveMedia(value: any): Promise<any> {
          if (Array.isArray(value)) return Promise.all(value.map(resolveMedia));
          if (value && typeof value === "object") return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key,item]) => [key, await resolveMedia(item)])));
          if (typeof value !== "string" || !value.startsWith("media:")) return value;
          const id = value.slice(6);
          if (!/^(?:(?:stage|qa|development)_)?med_[A-Za-z0-9_-]+$/.test(id) || !options.client) { unrendered.push(`Card image ${value} unavailable`); return ""; }
          try {
            const answer = await options.client.download({ method: "GET", path: `/api/media/${encodeURIComponent(id)}/content` });
            if (!answer.body) throw new Error("empty image");
            const bytes = Buffer.from(await new Response(answer.body as any).arrayBuffer());
            if (bytes.length > 32 * 1024 * 1024) throw new Error("image too large");
            const localPath = `/preview-media/${id}`;
            assets.set(localPath, {bytes, type: "application/octet-stream"});
            return value;
          } catch { unrendered.push(`Card image ${id} unavailable`); return ""; }
        }
        const resolved = { ...input, params: await resolveMedia(input.params), data: await resolveMedia(input.data) };
        const payload = inlineJson(resolved);
        const html = buildCardPreviewHtml({
          fontsSrc: index.web.fonts.src,
          scriptSrc: index.web.script.src,
          sandboxSrc: index.web.sandbox.src,
          payloadJson: payload,
          ...(engine ? { engine } : {}),
        });
        const answer = await browser.render(html, input.width, input.height, assets);
        // A feed is host-supplied; an absent feed can draw a designed waiting state.
        if (answer.result.feed && !input.feed && !(input.card === "events" && input.data?.events)) unrendered.push(`Host feed ${answer.result.feed} was not supplied`);
        answer.result.unrendered = unrendered;
        return answer;
      },
      async placement(raw) {
        let card = raw.card, params = raw.params ?? {}, major = raw.major, data: Json | undefined;
        if (typeof card !== "string") throw usageError("Card placement has no card identifier.");
        if (/^(?:(?:stage|qa|development)_)?crd_/.test(card)) {
          if (!options.client) throw usageError("Previewing a card instance requires a project credential.");
          const instance = (await options.client.call({ method: "GET", path: `/api/cards/${encodeURIComponent(card)}` })).body as Json;
          params = instance.params; major = instance.major;
          try {
            const record = (await options.client.call({ method: "GET", path: `/api/cards/${encodeURIComponent(card)}/data` })).body as Json;
            if (!record.expired) data = record.document;
          } catch (error) { if (!(error instanceof CliError) || error.problem.status !== 404) throw error; }
          card = instance.type;
        } else if (raw.data && options.client) {
          const record = (await options.client.call({ method: "GET", path: `/api/card-data/${encodeURIComponent(raw.data)}` })).body as Json;
          if (!record.expired) data = record.document;
        }
        return { card, params, major, data };
      },
    }));
}

export interface LocalCardPreview {
  render(input: CardPreviewInput): Promise<{ png: Buffer; result: Json }>;
  placement(raw: Json): Promise<{ card: string; params: Json; major: number | undefined; data: Json | undefined }>;
}

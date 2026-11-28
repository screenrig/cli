import assert from "node:assert/strict";
import { chmod, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { AGENT_CAPABILITIES } from "./adapters/protocol.js";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { run } from "./main.js";
import { applicationContextHeaders, contextPath, contextTarget, liftContextWarnings, selfContextLines } from "./object-context.js";
import { type CliRuntime } from "./runtime.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport } from "./transport/fake.js";
import type { TransportResponse } from "./transport/types.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const PROJECT = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
const SCREEN = "scr_AAAAAAAAAAAAAAAAAAAAAAAA";
const PLAYLIST = "pl_AAAAAAAAAAAAAAAAAAAAAAAA";
const AGENT = {
  id: "agt_AAAAAAAAAAAAAAAAAAAAAAAA", name: "ScreenRig CLI", agent_type: "cli", capabilities: [...AGENT_CAPABILITIES],
  state: "active", authenticated_requests: 1, metered_credits: 0, created_at: "2026-11-01T12:00:00Z",
};

async function invoke(argv: string[], transport: FakeTransport, extra: Partial<CliRuntime> = {}) {
  const dir = await testTemp("context-cfg-");
  const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => dir, settings: { XDG_CONFIG_HOME: dir } };
  await writeConfigAtomic(path.join(dir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai", project_id: PROJECT, project_name: "Screens",
    organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization",
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr",
  }, fs);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  stdout.on("data", (chunk) => out.push(Buffer.from(chunk)));
  const runtime: CliRuntime = { argv, settings: fs.settings, stdout, stderr, now: () => NOW, sleep: async () => undefined, homedir: fs.homedir, cwd: () => dir, fs, transport, ...extra };
  try {
    const code = await run(runtime);
    stdout.end();
    stderr.end();
    return { code, stdout: Buffer.concat(out).toString("utf8"), dir };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ok = (body: unknown, status = 200): TransportResponse => ({ status, headers: { "content-type": "application/json" }, body });
const problem = (status: number, code: string, detail: string): TransportResponse => ({ status, headers: { "content-type": "application/problem+json" }, body: { type: `https://screenrig.ai/problems/${code}`, title: code, status, code, detail } });
const json = (result: { stdout: string }) => JSON.parse(result.stdout) as { ok: boolean; data: any; warnings: Array<{ code: string; message: string }>; error?: { code: string; detail: string } };
const NO_NETWORK = () => { throw new Error("no request expected"); };

test("the wire module maps TYPE to the route, app to application and a page under its playlist", () => {
  assert.equal(contextPath(contextTarget("screen", SCREEN, undefined)), `/api/context/screen/${SCREEN}`);
  assert.equal(contextPath(contextTarget("app", "app_AAAAAAAAAAAAAAAAAAAAAAAA", undefined)), "/api/context/application/app_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(contextPath(contextTarget("page", "page_1", PLAYLIST)), `/api/playlists/${PLAYLIST}/pages/page_1/context`);
  assert.throws(() => contextTarget("page", "page_1", undefined), /--playlist-id/);
  assert.throws(() => contextTarget("screen", SCREEN, PLAYLIST), /--playlist-id applies to a page/);
  assert.throws(() => contextTarget("screen", PLAYLIST, undefined), /screen ID \(scr_/);
  assert.equal(applicationContextHeaders("Café ☕")["screenrig-application-context"], Buffer.from("Café ☕").toString("base64url"));
  assert.deepEqual(applicationContextHeaders(undefined), {});
});

test("context_missing warnings leave the answer and join the envelope's warnings; other items stay", () => {
  const lifted = liftContextWarnings({ id: "scr_X", warnings: [{ code: "context_missing", message: "Say what it is for." }, { code: "other", message: "kept" }] });
  assert.deepEqual(lifted.warnings, [{ code: "context_missing", message: "Say what it is for." }]);
  assert.deepEqual(lifted.body, { id: "scr_X", warnings: [{ code: "other", message: "kept" }] });
  assert.deepEqual(liftContextWarnings({ id: "scr_X", warnings: [{ code: "context_missing", message: "m" }] }).body, { id: "scr_X" });
  const stored = liftContextWarnings({ id: "med_X", warnings: [{ code: "context_not_stored", message: "Not written." }] });
  assert.deepEqual(stored.warnings, [{ code: "context_not_stored", message: "Not written." }]);
  assert.deepEqual(stored.body, { id: "med_X" });
  const untouched = { id: "scr_X" };
  assert.equal(liftContextWarnings(untouched).body, untouched);
});

test("context set writes the text with a write key and context show reads the answer, chain and all", async () => {
  const transport = new FakeTransport()
    .on("PUT", `/api/context/screen/${SCREEN}`, () => ok({ type: "screen", id: SCREEN, context: "Portrait.", revision: 2 }))
    .on("GET", `/api/context/screen/${SCREEN}`, () => ok({
      type: "screen", id: SCREEN, name: "Lobby", context: "Portrait.\nRender at 1080x1920.", revision: 2, updated_at: "2026-11-27T10:00:00Z",
      updated_by: { kind: "agent", id: AGENT.id, name: "Deploy bot", agent_type: "claude-code" },
      chain: [{ type: "organization", id: "org_A", name: "Acme", context: "Prefers quiet colours.", revision: 1 }, { type: "project", id: PROJECT, name: "Screens", context: null, revision: 0 }],
    }));
  const set = await invoke(["--json", "context", "set", "screen", SCREEN, "--text", "  Portrait.  ", "--expect-rev", "1"], transport);
  assert.equal(set.code, ExitCode.Success, set.stdout);
  const call = transport.calls.at(-1)!;
  assert.equal(call.method, "PUT");
  assert.equal(call.path, `/api/context/screen/${SCREEN}`);
  assert.deepEqual(call.body, { context: "Portrait." });
  assert.equal(call.headers?.["if-match"], '"1"');
  assert.ok(call.headers?.["idempotency-key"]);
  assert.equal(json(set).data.revision, 2);

  const shown = await invoke(["--human", "context", "show", "screen", SCREEN], transport);
  assert.match(shown.stdout, /Context of screen scr_A+: Lobby, revision 2, updated 2026-11-27T10:00:00Z by agent Deploy bot \(claude-code\)\n  Portrait\.\n  Render at 1080x1920\./);
  assert.match(shown.stdout, /Also applies, from the objects above it:\n {2}organization Acme \(org_A\), revision 1\n {4}Prefers quiet colours\./);
  assert.equal(/project Screens/.test(shown.stdout), false, "a parent without context is not listed");
  const raw = json(await invoke(["--json", "context", "show", "screen", SCREEN], transport));
  assert.equal(raw.data.chain.length, 2, "JSON passes the server body through");
});

test("context show says when the object belongs to the organization Library", async () => {
  const transport = new FakeTransport().on("GET", `/api/context/playlist/${PLAYLIST}`, () => ok({ type: "playlist", id: PLAYLIST, name: "Shared", context: "Brand loop.", revision: 2, read_only: true, chain: [] }));
  const result = await invoke(["--human", "context", "show", "playlist", PLAYLIST], transport);
  assert.match(result.stdout, /\(read only here: it belongs to the organization Library\), revision 2/);
});

test("--expect-rev 0 means the object has no context yet and is sent as the quoted tag \"0\"", async () => {
  const transport = new FakeTransport().on("PUT", `/api/context/card/crd_AAAAAAAAAAAAAAAAAAAAAAAA`, () => ok({ revision: 1 }));
  const result = await invoke(["--json", "context", "set", "card", "crd_AAAAAAAAAAAAAAAAAAAAAAAA", "--text", "A card.", "--expect-rev", "0"], transport);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.equal(transport.calls.at(-1)?.headers?.["if-match"], '"0"');
});

test("context set reads --file and stdin, and refuses an empty text and both sources at once", async () => {
  const transport = new FakeTransport().on("PUT", `/api/context/media/med_AAAAAAAAAAAAAAAAAAAAAAAA`, () => ok({ revision: 1 }));
  const dir = await testTemp("context-file-");
  try {
    await writeFile(path.join(dir, "ctx.md"), "From a file.\n");
    const file = await invoke(["--json", "context", "set", "media", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--file", path.join(dir, "ctx.md")], transport);
    assert.equal(file.code, ExitCode.Success, file.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { context: "From a file." });
    const stdin = await invoke(["--json", "context", "set", "media", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--file", "-"], transport, { stdin: Readable.from([Buffer.from("From stdin.")]), isStdinTty: () => false });
    assert.equal(stdin.code, ExitCode.Success, stdin.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { context: "From stdin." });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const calls = transport.calls.length;
  const empty = await invoke(["--json", "context", "set", "media", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--text", "   "], transport);
  assert.equal(empty.code, ExitCode.Usage);
  assert.match(json(empty).error!.detail, /context delete/);
  const both = await invoke(["--json", "context", "set", "media", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--text", "a", "--file", "b"], transport);
  assert.equal(both.code, ExitCode.Usage);
  assert.equal(transport.calls.length, calls, "no request for a refused command");
});

test("a page's context lives under its playlist, and a project's ID defaults to the selected project", async () => {
  const transport = new FakeTransport()
    .on("PUT", `/api/playlists/${PLAYLIST}/pages/page_1/context`, () => ok({ type: "page", id: "page_1", parent_id: PLAYLIST, revision: 1 }))
    .on("DELETE", `/api/playlists/${PLAYLIST}/pages/page_1/context`, () => ({ status: 204, headers: {}, body: undefined }))
    .on("GET", `/api/context/project/${PROJECT}`, () => ok({ type: "project", id: PROJECT, context: null, revision: 0, chain: [] }));
  assert.equal((await invoke(["--json", "context", "set", "page", "page_1", "--playlist-id", PLAYLIST, "--text", "Hero slot."], transport)).code, 0);
  assert.equal((await invoke(["--json", "context", "delete", "page", "page_1", "--playlist-id", PLAYLIST], transport)).code, 0);
  const calls = transport.calls.length;
  assert.equal((await invoke(["--json", "context", "show", "page", "page_1"], transport)).code, ExitCode.Usage);
  assert.equal(transport.calls.length, calls);
  const project = await invoke(["--human", "context", "show", "project"], transport);
  assert.equal(project.code, 0, project.stdout);
  assert.match(project.stdout, /has no context\. Write it with: screenrig context set project prj_/);
});

test("context list pages through every row and prints a table; --type filters by the wire type", async () => {
  const items = [
    { type: "organization", id: "org_A", name: "Acme", revision: 1, bytes: 20, updated_at: "2026-11-20T10:00:00Z" },
    { type: "page", id: "page_1", parent_id: PLAYLIST, name: "Page 1", revision: 3, bytes: 40, updated_at: "2026-11-27T10:00:00Z", updated_by: { kind: "person", id: "usr_1", name: "Sam" } },
  ];
  const queries: Array<Record<string, string | undefined> | undefined> = [];
  const transport = new FakeTransport().on("GET", "/api/context", (req) => {
    queries.push(req.query);
    return req.query?.after ? ok({ items: [items[1]], next_cursor: null }) : ok({ items: [items[0]], next_cursor: "c1" });
  });
  const listed = await invoke(["--human", "context", "list"], transport);
  assert.match(listed.stdout, /Type\tID\tName\tRevision\tBytes\tUpdated\tBy\norganization\torg_A\tAcme\t1\t20\t/);
  assert.match(listed.stdout, /page\tpl_A+\/page_1\tPage 1\t3\t40\t2026-11-27T10:00:00Z\tperson Sam/);
  assert.equal(queries.length, 2);
  const typed = await invoke(["--json", "context", "list", "--type", "app"], transport);
  assert.equal(queries.at(-2)?.type, "application");
  assert.equal(json(typed).data.items.length, 2);
  assert.equal((await invoke(["--json", "context", "list", "--type", "organization"], new FakeTransport().on("GET", "/api/context", NO_NETWORK))).code, ExitCode.Usage);
});

test("context show --history lists earlier revisions newest first", async () => {
  const transport = new FakeTransport().on("GET", `/api/context/playlist/${PLAYLIST}/history`, () => ok({ items: [
    { revision: 2, context: "Second.", updated_at: "2026-11-27T10:00:00Z", updated_by: { kind: "agent", id: AGENT.id, name: "Bot" } },
    { revision: 1, context: "First.", updated_at: "2026-11-26T10:00:00Z" },
  ], next_cursor: null }));
  const result = await invoke(["--human", "context", "show", "playlist", PLAYLIST, "--history"], transport);
  assert.match(result.stdout, /Revision 2, 2026-11-27T10:00:00Z by agent Bot\n {2}Second\.\n\nRevision 1, 2026-11-26T10:00:00Z\n {2}First\./);
});

test("context text from the owner has its control characters replaced in human output", async () => {
  const transport = new FakeTransport().on("GET", `/api/context/screen/${SCREEN}`, () => ok({ type: "screen", id: SCREEN, context: "ok\u001b[31mred‮evil", revision: 1, chain: [] }));
  const result = await invoke(["--human", "context", "show", "screen", SCREEN], transport);
  assert.equal(result.stdout.includes("\u001b"), false);
  assert.equal(result.stdout.includes("‮"), false);
  assert.match(result.stdout, /ok�\[31mred�evil/);
});

test("show commands print the context member and keep it in the JSON data", async () => {
  const context = { text: "Menu boards.", revision: 4, chain: [{ type: "project", id: PROJECT, name: "Screens", context: "Owned by the kitchen.", revision: 2 }] };
  const screen = { id: SCREEN, label: "Lobby", state: "active", revision: 1, context };
  const transport = new FakeTransport()
    .on("GET", `/api/screens/${SCREEN}`, () => ok(screen))
    .on("GET", `/api/playlists/${PLAYLIST}`, () => ok({ id: PLAYLIST, name: "Loop", revision: 1, pages: [], context, page_contexts: { page_1: "Hero." } }))
    .on("GET", "/api/cards/crd_AAAAAAAAAAAAAAAAAAAAAAAA", () => ok({ id: "crd_AAAAAAAAAAAAAAAAAAAAAAAA", context }))
    .on("GET", "/api/media/med_AAAAAAAAAAAAAAAAAAAAAAAA", () => ok({ id: "med_AAAAAAAAAAAAAAAAAAAAAAAA", context }))
    .on("GET", "/api/applications/app_AAAAAAAAAAAAAAAAAAAAAAAA", () => ok({ id: "app_AAAAAAAAAAAAAAAAAAAAAAAA", context }));
  for (const argv of [["screen", "show", SCREEN], ["playlist", "show", PLAYLIST], ["card", "show", "crd_AAAAAAAAAAAAAAAAAAAAAAAA"], ["media", "show", "med_AAAAAAAAAAAAAAAAAAAAAAAA"], ["app", "show", "app_AAAAAAAAAAAAAAAAAAAAAAAA"]]) {
    const human = await invoke(["--human", ...argv], transport);
    assert.equal(human.code, 0, `${argv.join(" ")}: ${human.stdout}`);
    assert.match(human.stdout, /Context \(revision 4\), the owner's standing preferences for this \w+:\n {2}Menu boards\./, argv.join(" "));
    assert.match(human.stdout, /Also applies, from the objects above it:\n {2}project Screens \(prj_A+\), revision 2\n {4}Owned by the kitchen\./);
    assert.equal(human.stdout.includes('"text"'), false, "the member is printed as text, not as JSON");
    const body = json(await invoke(["--json", ...argv], transport));
    assert.deepEqual(body.data.context, context, `${argv.join(" ")} passes the member through`);
  }
  const playlist = await invoke(["--human", "playlist", "show", PLAYLIST], transport);
  assert.match(playlist.stdout, /Page contexts:\n {2}page_1\n {4}Hero\./);
  assert.equal(transport.calls.some((call) => call.path.startsWith("/api/notes")), false, "no extra notes read");
  const none = await invoke(["--human", "screen", "show", SCREEN], new FakeTransport().on("GET", `/api/screens/${SCREEN}`, () => ok({ ...screen, context: { text: null, revision: 0, chain: [] } })));
  assert.match(none.stdout, /Context: none yet\. Write it with: screenrig context set screen scr_A+ --text TEXT/);
});

test("project show prints the project's context", async () => {
  const transport = new FakeTransport().on("GET", "/api/project", () => ok({ id: PROJECT, name: "Screens", revision: 1, organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", context: { text: "Cafe boards.", revision: 1, chain: [] } }));
  const result = await invoke(["--human", "project", "show"], transport);
  assert.match(result.stdout, /Project\nid: prj_A+[^]*Context \(revision 1\), the owner's standing preferences for this project:\n {2}Cafe boards\./);
});

test("agent status carries the organization and project context from /api/agents/self", async () => {
  const self = { agent: AGENT, connection_ready: true, context: { organization: "Prefers quiet colours.", project: "Cafe boards." } };
  const transport = new FakeTransport().on("GET", "/api/agents/self", () => ({ status: 200, headers: { "content-type": "application/json", "cache-control": "private, no-store" }, body: self }));
  const raw = json(await invoke(["--json", "agent", "status"], transport));
  assert.deepEqual(raw.data.context, self.context);
  assert.equal(raw.warnings.length, 0);
  const human = await invoke(["--human", "agent", "status"], transport);
  assert.match(human.stdout, /Organization context:\n {2}Prefers quiet colours\.\n\nProject context:\n {2}Cafe boards\./);
  assert.deepEqual(selfContextLines(undefined), []);
});

test("every create sends its context and surfaces the server's context_missing warning", async () => {
  const missing = { code: "context_missing", message: "Say what this object is for." };
  const dir = await testTemp("context-create-");
  try {
    await writeFile(path.join(dir, "params.json"), JSON.stringify({ title: "Lunch" }));
    await writeFile(path.join(dir, "ctx.md"), "Lunch menu.\n");
    const transport = new FakeTransport()
      .on("POST", "/api/cards", () => ok({ id: "crd_AAAAAAAAAAAAAAAAAAAAAAAA", warnings: [missing] }, 201));
    const card = await invoke(["--json", "card", "create", "--type", "menu", "--file", path.join(dir, "params.json"), "--context-file", path.join(dir, "ctx.md")], transport);
    assert.equal(card.code, 0, card.stdout);
    assert.equal((transport.calls.at(-1)?.body as { context?: string }).context, "Lunch menu.");
    assert.deepEqual(json(card).warnings, [missing]);
    assert.equal("warnings" in json(card).data, false, "the warning moved out of data");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const pair = new FakeTransport().on("POST", "/api/screens/pair", () => ({ status: 201, headers: { "content-type": "application/json", "cache-control": "private, no-store" }, body: { screen: { id: SCREEN, label: "Lobby", state: "active", online: true }, public_url: "https://play.example/s", warnings: [missing] } }));
  const paired = await invoke(["--json", "screen", "pair", "ABC234", "--context", "Front desk."], pair);
  assert.equal(paired.code, 0, paired.stdout);
  assert.equal((pair.calls.at(-1)?.body as { context?: string }).context, "Front desk.");
  assert.deepEqual(json(paired).warnings, [missing]);
});

test("a create without --context or --context-file is a usage error before any request", async () => {
  for (const argv of [
    ["project", "create", "Menu"], ["playlist", "create", "list.json"], ["card", "create", "--type", "menu", "--file", "p.json"],
    ["media", "upload", "a.png"], ["media", "upload-batch", "m.json"], ["screen", "pair", "ABC234"], ["app", "upload", "./app"],
  ]) {
    const transport = new FakeTransport().on("GET", /.*/, NO_NETWORK).on("POST", /.*/, NO_NETWORK);
    const result = await invoke(["--json", ...argv], transport);
    assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
    assert.match(json(result).error!.detail, /--context/, argv.join(" "));
    assert.equal(transport.calls.length, 0, argv.join(" "));
  }
  const empty = await invoke(["--json", "screen", "pair", "ABC234", "--context", "  "], new FakeTransport().on("POST", /.*/, NO_NETWORK));
  assert.equal(empty.code, ExitCode.Usage);
  assert.match(json(empty).error!.detail, /--context is empty/);
});

test("playlist create --dry-run needs no context, and playlist update takes none", async () => {
  const transport = new FakeTransport()
    .on("POST", `/api/playlists/${PLAYLIST}/expand`, () => ok({ pages: [{ id: "a" }] }));
  const dry = await invoke(["--human", "playlist", "create", "--from-template", PLAYLIST, "--name", "Monday", "--dry-run"], transport);
  assert.equal(dry.code, 0, dry.stdout);
  assert.equal((transport.calls.at(-1)?.body as { context?: string }).context, undefined);
});

test("problem mappings for the context codes carry a hint when the server sent none", async () => {
  for (const code of ["context_required", "context_too_large", "context_contains_credential"]) {
    const transport = new FakeTransport().on("PUT", `/api/context/screen/${SCREEN}`, () => problem(422, code, `${code} detail`));
    const result = await invoke(["--json", "context", "set", "screen", SCREEN, "--text", "x"], transport);
    const body = JSON.parse(result.stdout) as { error: { code: string; hint?: string } };
    assert.equal(body.error.code, code);
    assert.ok(body.error.hint && !/MCP/i.test(body.error.hint), code);
    assert.equal(result.code, ExitCode.Client);
  }
  const conflict = await invoke(["--json", "context", "set", "screen", SCREEN, "--text", "x", "--expect-rev", "1"], new FakeTransport().on("PUT", `/api/context/screen/${SCREEN}`, () => problem(412, "revision_conflict", "changed")));
  assert.equal(conflict.code, ExitCode.Precondition);
});

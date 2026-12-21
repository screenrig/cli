import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { ScreenFolder, ScreenLevelChange } from "./adapters/protocol.js";
import { commandHelp } from "./help-tree.js";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { run } from "./main.js";
import { type CliRuntime } from "./runtime.js";
import { projectRequest } from "./project-routing.js";
import { effectivePlaylistText } from "./screen-control.js";
import { folderListLines, folderRows, levelsLines, screenFolderName, sumLevels } from "./screen-folders.js";
import { folderSubtree, screenTarget } from "./screen-fleet.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport, fakeSessionJwt } from "./transport/fake.js";
import type { TransportResponse } from "./transport/types.js";

const API_URL = "https://api.screenrig.ai";
const TOKEN = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr";
const NORTH = "sfd_NORTHAAAAAAAAAAAAAAAAAA";
const CAFES = "sfd_CAFESAAAAAAAAAAAAAAAAAA";
const PATIO = "sfd_PATIOAAAAAAAAAAAAAAAAAA";
const SOUTH = "sfd_SOUTHAAAAAAAAAAAAAAAAAA";
const A = "scr_AAAAAAAAAAAAAAAAAAAAAAAA";
const B = "scr_BBBBBBBBBBBBBBBBBBBBBBBB";
const C = "scr_CCCCCCCCCCCCCCCCCCCCCCCC";
const PLAYLIST = "pl_AAAAAAAAAAAAAAAAAAAAAAAA";
const CAMPAIGN = "cmp_SPRINGAAAAAAAAAAAA";
const MEDIA_FOLDER = "mfd_AAAAAAAAAAAAAAAAAAAAAAAA";

interface Envelope {
  ok: boolean;
  data?: any;
  error?: { code: string; detail: string; status: number; next?: { command: string; reason: string } };
  warnings?: Array<{ code: string; message: string }>;
}

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

function realFs(home: string): ConfigFs {
  return { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings: { XDG_CONFIG_HOME: home } };
}

async function cli(argv: string[], transport: FakeTransport, configDir: string): Promise<{ code: number; stdout: string; envelope: Envelope }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outP = collect(stdout);
  const errP = collect(stderr);
  const fsLike = realFs(configDir);
  const runtime: CliRuntime = {
    argv, settings: fsLike.settings, stdout, stderr,
    now: () => new Date("2026-10-29T17:00:00.000Z"), sleep: async () => undefined,
    homedir: fsLike.homedir, cwd: () => configDir, fs: fsLike, transport, signedRawPut: async () => ({ status: 200 }),
  };
  const code = await run(runtime);
  stdout.end();
  stderr.end();
  await errP;
  const text = await outP;
  let envelope: Envelope = { ok: false };
  try { envelope = JSON.parse(text) as Envelope; } catch { /* human output */ }
  return { code, stdout: text, envelope };
}

async function enrolled(prefix: string): Promise<string> {
  const configDir = await testTemp(prefix);
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: API_URL, token: TOKEN, project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization" },
    realFs(configDir),
  );
  return configDir;
}

const when = "2026-10-29T17:00:00Z";
const folder = (id: string, name: string, parent: string | null, extra: Record<string, unknown> = {}) => ({ id, name, parent_id: parent, revision: 1, created_at: when, updated_at: when, ...extra });
const json = (status: number, body: unknown): TransportResponse => ({ status, headers: { "content-type": "application/json", etag: '"1"' }, body });
const problem = (status: number, code: string, detail: string): TransportResponse => ({
  status, headers: { "content-type": "application/problem+json" },
  body: { errors: [{ status, code, type: `https://screenrig.ai/problems/${code.replaceAll("_", "-")}`, title: code, detail }], request_id: "req_folders" },
});
const screen = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id.slice(4, 8), state: "active", revision: 3, public_id: "pub", manifest_revision: 1, content_access_generation: 1, online: true,
  created_at: when, updated_at: when, ...extra,
});

/** North holds Cafes, which holds Patio; South stands alone. The server lists them by name. */
const TREE = [
  folder(CAFES, "Cafes", NORTH, { screens: 5 }),
  folder(NORTH, "North", null, { screens: 2, default_playlist_id: PLAYLIST }),
  folder(PATIO, "Patio", CAFES, { screens: 0 }),
  folder(SOUTH, "South", null, { screens: 1 }),
] as unknown as ScreenFolder[];

test("screen folder and move commands are in help, with the folder selector on every fleet command", () => {
  for (const name of ["list", "show", "create", "update", "delete"]) {
    const help = commandHelp(["screen", "folder", name]);
    assert.match(help.synopsis[0]!, new RegExp(`screen folder ${name}`));
    assert.ok(help.examples.length > 0, name);
  }
  assert.match(commandHelp(["screen", "move"]).synopsis[0]!, /screen move/);
  assert.deepEqual(commandHelp(["screen", "move"]).relationships, [
    { kind: "exactlyOne", options: ["--folder", "--root", "--to-project"] },
    { kind: "requires", options: ["--expect-rev", "--to-project"] },
    { kind: "requires", options: ["--copy-content", "--to-project"] },
    { kind: "atMostOne", options: ["--note", "--to-project"] },
  ]);
  assert.match(commandHelp(["screen", "move"]).usage, /sfd_ IDs\) into --folder ID, or out of every folder with --root/);
  const update = commandHelp(["screen", "folder", "update"]);
  assert.deepEqual(update.relationships, [{ kind: "atLeastOne", options: ["--name", "--parent", "--root", "--default-playlist-id", "--clear-default", "--unprotect"] }]);
  assert.deepEqual(update.options.find((option) => option.name === "--parent")?.conflicts, ["--root"]);
  assert.deepEqual(update.options.find((option) => option.name === "--default-playlist-id")?.conflicts, ["--clear-default"]);
  assert.equal(commandHelp(["screen", "folder", "create"]).options.find((option) => option.name === "--name")?.required, true);
  assert.ok(commandHelp(["screen", "list"]).options.some((option) => option.name === "--folder"));
  for (const words of [
    ["assign"], ["reload"], ["toast"], ["screenshot"], ["tag"], ["schedule", "set"], ["schedule", "clear"], ["takeover", "set"], ["takeover", "clear"],
    ["reboot"], ["display", "set"], ["display", "clear"], ["display-schedule", "set"], ["display-schedule", "clear"], ["reboot-schedule", "set"], ["reboot-schedule", "clear"], ["update-schedule", "set"], ["update-schedule", "clear"], ["volume"],
  ]) {
    const option = commandHelp(["screen", ...words]).options.find((item) => item.name === "--folder");
    assert.ok(option, `screen ${words.join(" ")} takes --folder`);
    assert.deepEqual(option.conflicts, ["--tag"], `screen ${words.join(" ")}`);
    assert.match(option.description, /screen folder \(sfd_\.\.\.\) and the folders inside it/);
  }
});

test("screen folder create, list, show, update and delete call the folder routes", async () => {
  const configDir = await enrolled("screen-folders-");
  const transport = new FakeTransport()
    .on("GET", "/api/screen-folders", () => json(200, { items: TREE }))
    .on("POST", "/api/screen-folders", (req) => {
      const body = req.body as { name: string; parent_id?: string; default_playlist_id?: string };
      return json(201, folder(CAFES, body.name, body.parent_id ?? null, body.default_playlist_id ? { default_playlist_id: body.default_playlist_id } : {}));
    })
    .on("GET", `/api/screen-folders/${NORTH}`, () => json(200, folder(NORTH, "North", null, { screens: 2, default_playlist_id: PLAYLIST })))
    .on("PATCH", `/api/screen-folders/${NORTH}`, () => json(200, folder(NORTH, "Northern", null)))
    .on("DELETE", `/api/screen-folders/${NORTH}`, () => ({ status: 204, headers: {}, body: undefined }));
  try {
    const listed = await cli(["--json", "screen", "folder", "list"], transport, configDir);
    assert.equal(listed.code, ExitCode.Success, listed.stdout);
    assert.equal(listed.envelope.data.items.length, 4);
    assert.equal(transport.calls.at(-1)?.path, "/api/screen-folders");

    const shown = await cli(["--human", "screen", "folder", "show", NORTH], transport, configDir);
    assert.equal(shown.code, ExitCode.Success, shown.stdout);
    assert.match(shown.stdout, /^Screen folder$/m);
    assert.match(shown.stdout, new RegExp(`^id: ${NORTH}$`, "m"));
    assert.match(shown.stdout, /^parent_id: \(project root\)$/m);
    assert.match(shown.stdout, new RegExp(`^default_playlist_id: ${PLAYLIST}$`, "m"));
    assert.match(shown.stdout, /^screens: 2$/m);

    const root = await cli(["--json", "screen", "folder", "create", "--name", "  Stores  "], transport, configDir);
    assert.equal(root.code, ExitCode.Success, root.stdout);
    assert.deepEqual(transport.calls.filter((call) => call.method === "POST").at(-1)?.body, { name: "Stores" });

    const nested = await cli(["--json", "screen", "folder", "create", "--name", "Cafes", "--parent", NORTH, "--default-playlist-id", PLAYLIST], transport, configDir);
    assert.equal(nested.code, ExitCode.Success, nested.stdout);
    const created = transport.calls.filter((call) => call.method === "POST").at(-1);
    assert.deepEqual(created?.body, { name: "Cafes", parent_id: NORTH, default_playlist_id: PLAYLIST });
    assert.ok(created?.headers?.["idempotency-key"]);
    assert.equal(nested.envelope.data.id, CAFES);

    const patches: Array<Record<string, unknown>> = [];
    const update = async (...flags: string[]) => {
      const result = await cli(["--json", "screen", "folder", "update", NORTH, ...flags], transport, configDir);
      assert.equal(result.code, ExitCode.Success, `${flags.join(" ")}: ${result.stdout}`);
      const patch = transport.calls.filter((call) => call.method === "PATCH").at(-1)!;
      patches.push(patch.body as Record<string, unknown>);
      return patch;
    };
    const renamed = await update("--name", "Northern", "--expect-rev", "1");
    assert.equal(renamed.headers?.["if-match"], '"1"');
    assert.ok(renamed.headers?.["idempotency-key"]);
    await update("--parent", SOUTH);
    await update("--root");
    await update("--default-playlist-id", PLAYLIST);
    await update("--clear-default");
    await update("--name", "Everything", "--parent", SOUTH, "--default-playlist-id", PLAYLIST);
    assert.deepEqual(patches, [
      { name: "Northern" }, { parent_id: SOUTH }, { parent_id: null }, { default_playlist_id: PLAYLIST }, { default_playlist_id: null },
      { name: "Everything", parent_id: SOUTH, default_playlist_id: PLAYLIST },
    ]);

    const deleted = await cli(["--json", "screen", "folder", "delete", NORTH, "--expect-rev", "2"], transport, configDir);
    assert.equal(deleted.code, ExitCode.Success, deleted.stdout);
    assert.equal(transport.calls.filter((call) => call.method === "DELETE").at(-1)?.headers?.["if-match"], '"2"');
    assert.deepEqual(deleted.envelope.data, { id: NORTH, deleted: true });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen folder commands refuse a bad id, name or empty update before any request", async () => {
  const configDir = await enrolled("screen-folders-usage-");
  const transport = new FakeTransport();
  try {
    for (const argv of [
      ["screen", "folder", "show", "North"],
      ["screen", "folder", "show", MEDIA_FOLDER],
      ["screen", "folder", "delete", A],
      ["screen", "folder", "create"],
      ["screen", "folder", "create", "--name", "   "],
      ["screen", "folder", "create", "--name", ".."],
      ["screen", "folder", "create", "--name", "x".repeat(101)],
      ["screen", "folder", "create", "--name", "Cafes", "--parent", "North"],
      ["screen", "folder", "create", "--name", "Cafes", "--default-playlist-id", A],
      ["screen", "folder", "update", NORTH],
      ["screen", "folder", "update", NORTH, "--expect-rev", "1"],
      ["screen", "folder", "update", NORTH, "--parent", SOUTH, "--root"],
      ["screen", "folder", "update", NORTH, "--default-playlist-id", PLAYLIST, "--clear-default"],
      ["screen", "folder", "update", NORTH, "--default-playlist-id", "nope"],
      ["screen", "folder", "update", NORTH, "--name", "x", "--expect-rev", "zero"],
    ]) {
      const result = await cli(["--json", ...argv], transport, configDir);
      assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
    }
    assert.equal(transport.calls.length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen folder list prints the tree with paths, ids, screen counts and default playlists", async () => {
  const configDir = await enrolled("screen-folders-tree-");
  const transport = new FakeTransport().on("GET", "/api/screen-folders", () => json(200, { items: TREE }));
  const empty = new FakeTransport().on("GET", "/api/screen-folders", () => json(200, { items: [] }));
  try {
    const human = await cli(["--human", "screen", "folder", "list"], transport, configDir);
    assert.equal(human.code, ExitCode.Success, human.stdout);
    const lines = human.stdout.split("\n");
    assert.equal(lines[0], "Screen folders (4)");
    assert.match(lines[1]!, /^PATH\s+ID\s+SCREENS\s+DEFAULT_PLAYLIST$/);
    assert.deepEqual(lines.slice(2, 6).map((line) => line.trim().split(/\s+/)), [
      ["North", NORTH, "2", PLAYLIST],
      ["North/Cafes", CAFES, "5"],
      ["North/Cafes/Patio", PATIO, "0"],
      ["South", SOUTH, "1"],
    ]);
    const none = await cli(["--human", "screen", "folder", "list"], empty, configDir);
    assert.equal(none.stdout.trim(), "No screen folders");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen folder update prints the levels gained and lost, and the JSON envelope carries them", async () => {
  const configDir = await enrolled("screen-folders-levels-");
  const levels = {
    gained: [{ source: "campaign", id: CAMPAIGN, name: "Spring menu", playlist_id: PLAYLIST, screens: 3 }],
    lost: [{ source: "folder", id: SOUTH, name: "South", playlist_id: PLAYLIST, screens: 1 }],
  };
  const transport = new FakeTransport().on("PATCH", `/api/screen-folders/${CAFES}`, () => json(200, folder(CAFES, "Cafes", SOUTH, { levels })));
  try {
    const human = await cli(["--human", "screen", "folder", "update", CAFES, "--parent", SOUTH], transport, configDir);
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(human.stdout, new RegExp(`^Updated screen folder ${CAFES}\\.`, "m"));
    assert.match(human.stdout, /^Levels gained:$/m);
    assert.match(human.stdout, new RegExp(`^  campaign ${CAMPAIGN} "Spring menu": playlist ${PLAYLIST}, 3 screens$`, "m"));
    assert.match(human.stdout, /^Levels lost:$/m);
    assert.match(human.stdout, new RegExp(`^  folder ${SOUTH} "South": default playlist ${PLAYLIST}, 1 screen$`, "m"));
    const machine = await cli(["--json", "screen", "folder", "update", CAFES, "--parent", SOUTH], transport, configDir);
    assert.deepEqual(machine.envelope.data.levels, levels);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen folder problems point to the command that fixes them", async () => {
  const configDir = await enrolled("screen-folders-problems-");
  const transport = new FakeTransport()
    .on("GET", `/api/screen-folders/${NORTH}`, () => problem(404, "not_found", "screen folder not found"))
    .on("DELETE", `/api/screen-folders/${CAFES}`, () => problem(409, "resource_conflict", "a campaign audience names this folder"))
    .on("POST", "/api/screen-folders", () => problem(409, "resource_conflict", "a sibling folder has this name"))
    .on("PATCH", `/api/screen-folders/${SOUTH}`, () => problem(412, "revision_conflict", "stale"));
  try {
    const missing = await cli(["--json", "screen", "folder", "show", NORTH], transport, configDir);
    assert.equal(missing.code, ExitCode.NotFound);
    assert.equal(missing.envelope.error?.next?.command, "screenrig screen folder list");
    const refused = await cli(["--json", "screen", "folder", "delete", CAFES], transport, configDir);
    assert.equal(refused.code, ExitCode.Conflict);
    assert.equal(refused.envelope.error?.next?.command, "screenrig campaign list");
    const duplicate = await cli(["--json", "screen", "folder", "create", "--name", "North"], transport, configDir);
    assert.equal(duplicate.code, ExitCode.Conflict);
    assert.equal(duplicate.envelope.error?.next?.command, "screenrig screen folder list");
    const stale = await cli(["--json", "screen", "folder", "update", SOUTH, "--name", "Far", "--expect-rev", "1"], transport, configDir);
    assert.equal(stale.code, ExitCode.Precondition);
    assert.equal(stale.envelope.error?.next?.command, `screenrig screen folder show ${SOUTH}`);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen move sends screens and folders by prefix to a folder or the project root and prints the levels", async () => {
  const configDir = await enrolled("screen-move-");
  const levels = { gained: [{ source: "folder", id: NORTH, name: "North", playlist_id: PLAYLIST, screens: 2 }], lost: [] };
  const transport = new FakeTransport().on("POST", "/api/screens/move", () => json(200, { screens: 2, folders: 1, levels }));
  try {
    const into = await cli(["--json", "screen", "move", A, B, CAFES, "--folder", NORTH], transport, configDir);
    assert.equal(into.code, ExitCode.Success, into.stdout);
    const call = transport.calls.at(-1);
    assert.deepEqual(call?.body, { folder_id: NORTH, screen_ids: [A, B], folder_ids: [CAFES] });
    assert.ok(call?.headers?.["idempotency-key"]);
    assert.deepEqual(into.envelope.data, { screens: 2, folders: 1, levels });

    const toRoot = await cli(["--json", "screen", "move", A, "--root"], transport, configDir);
    assert.equal(toRoot.code, ExitCode.Success, toRoot.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { folder_id: null, screen_ids: [A] });

    const foldersOnly = await cli(["--json", "screen", "move", CAFES, PATIO, "--folder", SOUTH], transport, configDir);
    assert.equal(foldersOnly.code, ExitCode.Success, foldersOnly.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { folder_id: SOUTH, folder_ids: [CAFES, PATIO] });

    const human = await cli(["--human", "screen", "move", A, B, CAFES, "--folder", NORTH], transport, configDir);
    assert.match(human.stdout, new RegExp(`^Moved 2 screens and 1 folder into ${NORTH}\\.$`, "m"));
    assert.match(human.stdout, /^Levels gained:$/m);
    assert.match(human.stdout, new RegExp(`^  folder ${NORTH} "North": default playlist ${PLAYLIST}, 2 screens$`, "m"));
    assert.doesNotMatch(human.stdout, /Levels lost/);
    const rootHuman = await cli(["--human", "screen", "move", A, "--root"], new FakeTransport().on("POST", "/api/screens/move", () => json(200, { screens: 0, folders: 0, levels: { gained: [], lost: [] } })), configDir);
    assert.match(rootHuman.stdout, /^Moved 0 screens and 0 folders to the project root\.$/m);
    assert.match(rootHuman.stdout, /^No levels gained or lost/m);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen move refuses a missing or double destination, odd or repeated ids and too many ids before any request", async () => {
  const configDir = await enrolled("screen-move-usage-");
  const transport = new FakeTransport();
  const many = Array.from({ length: 1001 }, (_, index) => `scr_${String(index).padStart(8, "0")}`);
  try {
    for (const argv of [
      ["screen", "move", A],
      ["screen", "move", A, "--folder", NORTH, "--root"],
      ["screen", "move", "--folder", NORTH],
      ["screen", "move", "poster.png", "--folder", NORTH],
      ["screen", "move", MEDIA_FOLDER, "--folder", NORTH],
      ["screen", "move", A, "--folder", "North"],
      ["screen", "move", A, "--folder", MEDIA_FOLDER],
      ["screen", "move", A, A, "--folder", NORTH],
      ["screen", "move", NORTH, "--folder", NORTH],
      ["screen", "move", ...many, "--folder", NORTH],
    ]) {
      const result = await cli(["--json", ...argv], transport, configDir);
      assert.equal(result.code, ExitCode.Usage, `${argv.slice(0, 6).join(" ")}: ${result.stdout}`);
    }
    assert.equal(transport.calls.length, 0);
    const exactly = await cli(["--json", "screen", "move", A], transport, configDir);
    assert.match(exactly.envelope.error?.detail ?? "", /exactly one of --folder or --root/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen list --folder sends the folder, accepts root, refuses a bad id, and adds a FOLDER column", async () => {
  const configDir = await enrolled("screen-list-folder-");
  const transport = new FakeTransport().on("GET", "/api/screens", (req) => json(200, {
    items: req.query?.folder === NORTH ? [screen(A, { folder_id: NORTH })] : req.query?.folder === "root" ? [screen(B)] : [screen(A, { folder_id: NORTH }), screen(B)],
    next_cursor: null,
  }));
  try {
    const list = async (...folder: string[]) => {
      const result = await cli(["--json", "screen", "list", ...folder], transport, configDir);
      assert.equal(result.code, ExitCode.Success, result.stdout);
      return result.envelope.data.items.map((item: { id: string }) => item.id);
    };
    assert.deepEqual(await list("--folder", NORTH), [A]);
    assert.equal(transport.calls.at(-1)?.query?.folder, NORTH);
    assert.deepEqual(await list("--folder", "root"), [B]);
    assert.equal(transport.calls.at(-1)?.query?.folder, "root");
    assert.equal((await list()).length, 2);
    assert.equal(transport.calls.at(-1)?.query?.folder, undefined);

    const human = await cli(["--human", "screen", "list"], transport, configDir);
    assert.match(human.stdout, /^ID\s+LABEL\s+STATE\s+FOLDER$/m);
    assert.match(human.stdout, new RegExp(`^${A}\\s+AAAA\\s+active\\s+${NORTH}$`, "m"));
    const rootOnly = await cli(["--human", "screen", "list", "--folder", "root"], transport, configDir);
    assert.doesNotMatch(rootOnly.stdout, /FOLDER/);

    transport.calls.length = 0;
    for (const bad of ["North", MEDIA_FOLDER, "Root"]) {
      const refused = await cli(["--json", "screen", "list", "--folder", bad], transport, configDir);
      assert.equal(refused.code, ExitCode.Usage, bad);
    }
    assert.equal(transport.calls.length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("--folder selects a fleet like --tag and is refused with ids, a tag or a malformed id", async () => {
  const configDir = await enrolled("screen-fleet-folder-");
  const transport = new FakeTransport().on("POST", "/api/screens/actions", (req) => {
    const body = req.body as { action: { type: string }; selector: { by: string } };
    return json(200, { action: body.action.type, matched: 2, succeeded: 2, failed: 0, results: [
      { screen_id: A, status: "ok", revision: 4 }, { screen_id: B, status: "ok", revision: 4 },
    ] });
  });
  const actions = () => transport.calls.filter((call) => call.path === "/api/screens/actions");
  try {
    const assigned = await cli(["--json", "screen", "assign", "--folder", NORTH, "--playlist-id", PLAYLIST], transport, configDir);
    assert.equal(assigned.code, ExitCode.Success, assigned.stdout);
    assert.deepEqual(actions().at(-1)?.body, { selector: { by: "folder", folder_id: NORTH }, action: { type: "assign", playlist_id: PLAYLIST } });
    assert.equal(assigned.envelope.data.matched, 2);

    for (const [argv, action] of [
      [["screen", "reload", "--folder", NORTH], { type: "reload" }],
      [["screen", "tag", "--folder", NORTH, "--add", "Spring"], { type: "add_tags", tags: ["Spring"] }],
      [["screen", "toast", "--folder", NORTH, "--text", "Closing soon"], { type: "toast", level: "info", text: "Closing soon" }],
      [["screen", "takeover", "--folder", NORTH, "--playlist-id", PLAYLIST, "--until", "none"], { type: "takeover", playlist_id: PLAYLIST, until: null }],
      [["screen", "takeover", "clear", "--folder", NORTH], { type: "takeover_clear" }],
      [["screen", "display", "--folder", NORTH, "--power", "off"], { type: "display", power: "off" }],
      [["screen", "display", "clear", "--folder", NORTH], { type: "display_clear" }],
      [["screen", "volume", "--folder", NORTH, "--level", "30", "--mute"], { type: "volume", level: 30, muted: true }],
      [["screen", "reboot", "--folder", NORTH, "--yes"], { type: "reboot" }],
    ] as Array<[string[], Record<string, unknown>]>) {
      const result = await cli(["--json", ...argv], transport, configDir);
      assert.equal(result.code, ExitCode.Success, `${argv.join(" ")}: ${result.stdout}`);
      const body = actions().at(-1)?.body as { selector: unknown; action: Record<string, unknown> };
      assert.deepEqual(body.selector, { by: "folder", folder_id: NORTH }, argv.join(" "));
      assert.deepEqual(body.action, action, argv.join(" "));
    }

    const reboot = await cli(["--json", "screen", "reboot", "--folder", NORTH], transport, configDir);
    assert.equal(reboot.code, ExitCode.Usage);
    assert.equal(reboot.envelope.error?.next?.command, `screenrig screen reboot --folder ${NORTH} --yes`);

    const before = transport.calls.length;
    for (const [argv, detail] of [
      [["screen", "assign", A, "--folder", NORTH, "--playlist-id", PLAYLIST], /screen ids, --tag TAG or --folder ID; give only one/],
      [["screen", "assign", "--tag", "Lobby", "--folder", NORTH, "--playlist-id", PLAYLIST], /--folder cannot be used with --tag/],
      [["screen", "assign", "--folder", "North", "--playlist-id", PLAYLIST], /--folder must be a screen folder ID \(sfd_/],
      [["screen", "assign", "--folder", MEDIA_FOLDER, "--playlist-id", PLAYLIST], /--folder must be a screen folder ID \(sfd_/],
      [["screen", "assign", "--playlist-id", PLAYLIST], /requires <id>, --tag TAG or --folder ID/],
      [["screen", "toast", "--text", "Hi"], /requires <id>, --tag TAG or --folder ID/],
      [["screen", "toast"], /requires <id>, --tag TAG or --folder ID, and --text/],
      [["screen", "reload", "--folder", NORTH, "--expect-rev", "2"], /does not take --expect-rev/],
    ] as Array<[string[], RegExp]>) {
      const refused = await cli(["--json", ...argv], transport, configDir);
      assert.equal(refused.code, ExitCode.Usage, `${argv.join(" ")}: ${refused.stdout}`);
      assert.match(refused.envelope.error?.detail ?? "", detail, argv.join(" "));
    }
    assert.equal(transport.calls.length, before, "a refused selector sends no request");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen screenshot --folder captures the active screens of the folder and every folder inside it", async () => {
  const configDir = await enrolled("screen-shot-folder-");
  const image = Uint8Array.from(Buffer.from("PIXELS_MUST_NOT_PRINT", "utf8"));
  const imageSha256 = createHash("sha256").update(image).digest("hex");
  const members = [
    { ...screen(B), folder_id: PATIO },
    { ...screen(C, { state: "pairing_pending" }), folder_id: CAFES },
    { ...screen(A), folder_id: NORTH },
  ];
  const transport = new FakeTransport()
    .on("GET", `/api/screen-folders/${NORTH}`, () => json(200, folder(NORTH, "North", null)))
    .on("GET", "/api/screen-folders", () => json(200, { items: TREE }))
    .on("GET", "/api/screens", req => json(200, {
      items: req.query?.folder ? members.filter(row => row.folder_id === req.query!.folder) : members, next_cursor: null,
    }))
    .on("POST", /^\/api\/screens\/[^/]+\/screenshot$/, () => ({ status: 202, headers: {}, body: { capture_id: "shot_AAAAAAAAAAAAAAAA", expires_at: "2026-10-29T17:00:30.000Z" } }))
    .on("GET", /^\/api\/screens\/[^/]+\/screenshot\/status$/, () => ({ status: 200, headers: {}, body: { state: "ready", capture_id: "shot_AAAAAAAAAAAAAAAA", bytes: image.byteLength, sha256: imageSha256, width: 480, height: 270 } }))
    .on("GET", /^\/api\/screens\/[^/]+\/screenshot$/, () => ({ status: 200, headers: { "content-type": "image/webp", "content-length": String(image.byteLength) }, body: image }));
  try {
    const result = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "shots"], transport, configDir);
    const data = result.envelope.data;
    assert.deepEqual(data.selector, { by: "folder", folder_id: NORTH });
    assert.equal(data.action, "screenshot");
    assert.deepEqual(data.results.map((item: { screen_id: string }) => item.screen_id), [A, B], "pairing_pending screens are skipped like the fleet selector");
    const reads = transport.calls.filter((call) => call.method === "GET" && (call.path === "/api/screens" || call.path.startsWith("/api/screen-folders")));
    assert.deepEqual(reads.map(call => call.path), [`/api/screen-folders/${NORTH}`, "/api/screen-folders", "/api/screens"]);
    assert.deepEqual(reads[2]!.query, { audience: JSON.stringify({ folder: NORTH }) });
    assert.deepEqual(data.results.map((item: { status: string }) => item.status), ["ok", "ok"]);
    assert.equal(new Set(data.results.map((item: { path: string }) => item.path)).size, 2);
    assert.ok(!result.stdout.includes("PIXELS_MUST_NOT_PRINT"));
    assert.equal(transport.calls.some((call) => call.path === "/api/screens/actions"), false);
    assert.deepEqual((await readdir(path.join(configDir, "shots"))).sort(), [`${A}.webp`, `${B}.webp`]);

    members[1] = { ...screen(C, { online: false }), folder_id: CAFES };
    const partial = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "partial"], transport, configDir);
    assert.equal(partial.code, ExitCode.Conflict, partial.stdout);
    assert.deepEqual(partial.envelope.data.results.map((item: { screen_id: string; status: string }) => [item.screen_id, item.status]),
      [[A, "ok"], [C, "failed"], [B, "ok"]]);
    assert.equal(partial.envelope.warnings?.[0]?.code, "fleet_partial_failure");
    assert.deepEqual((await readdir(path.join(configDir, "partial"))).sort(), [`${A}.webp`, `${B}.webp`]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

for (const count of [0, 500, 501]) {
  test(`screen screenshot --folder reads a 1000-folder subtree by screen page (${count} active)`, async t => {
    const dir = await enrolled("screen-shot-tree-");
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const folders = [folder(NORTH, "North", null), ...Array.from({ length: 999 }, (_, i) => folder(`sfd_C${i}`, String(i), NORTH))];
    const members = Array.from({ length: count }, (_, i) => {
      const folder_id = i % 3 === 0 ? "sfd_C998" : i % 3 === 1 ? NORTH : "sfd_C0";
      return { ...screen(`scr_${String(i).padStart(24, "A")}`, { online: false }), folder_id };
    });
    const transport = new FakeTransport()
      .on("GET", `/api/screen-folders/${NORTH}`, () => json(200, folders[0]))
      .on("GET", "/api/screen-folders", () => json(200, { items: folders }))
      .on("GET", "/api/screens", req => {
        const offset = req.query?.after ? 500 : 0;
        const rows = req.query?.folder ? members.filter(row => row.folder_id === req.query!.folder) : members;
        return json(200, { items: rows.slice(offset, offset + 500), next_cursor: !offset && rows.length > 500 ? "next" : null });
      });
    const result = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "shots"], transport, dir);
    const audience = JSON.stringify({ folder: NORTH });
    assert.equal(transport.calls.length, count > 500 ? 4 : 3);
    assert.deepEqual(transport.calls.slice(2).map(call => call.query),
      count > 500 ? [{ audience }, { audience, after: "next" }] : [{ audience }]);
    assert.equal(result.code, count ? ExitCode.Conflict : ExitCode.Success);
    const expected = [NORTH, "sfd_C0", "sfd_C998"].flatMap(id => members.filter(row => row.folder_id === id).map(row => row.id));
    assert.deepEqual(result.envelope.data.results.map((item: { screen_id: string }) => item.screen_id), expected);
    assert.equal(result.envelope.data.failed, count);
  });
}

test("screen screenshot --folder reads each folder of the subtree when the credential spans projects and none is selected", async t => {
  const dir = await testTemp("screen-shot-projects-");
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const token = fakeSessionJwt({ sub: "agent:agt_EXAMPLE", sid: "grt_SHOT", exp: 4102444800, scope: "identity", projects: {
    prj_NORTHAAAAAAAAAAAAAAAAAAA: ["screens"], prj_SOUTHAAAAAAAAAAAAAAAAAAA: ["screens"],
  } });
  await writeConfigAtomic(path.join(dir, "screenrig", "config.json"), { api_url: API_URL, token, identity_token: token }, realFs(dir));
  const image = Uint8Array.from(Buffer.from("PIXELS", "utf8"));
  const sha256 = createHash("sha256").update(image).digest("hex");
  const members = [{ ...screen(B), folder_id: PATIO }, { ...screen(C), folder_id: CAFES }, { ...screen(A), folder_id: NORTH }];
  const transport = new FakeTransport()
    .on("GET", `/api/screen-folders/${NORTH}`, () => json(200, folder(NORTH, "North", null)))
    .on("GET", "/api/screen-folders", () => json(200, { items: TREE }))
    // ScreenAudienceQuery: an audience names one project's screens, so a list
    // across the caller's projects answers invalid_request at audience.
    .on("GET", "/api/screens", req => req.query?.audience !== undefined && !req.query.project
      ? problem(400, "invalid_request", "audience names one project's screens.")
      : json(200, { items: members.filter(row => row.folder_id === req.query?.folder), next_cursor: null }))
    .on("POST", /^\/api\/screens\/[^/]+\/screenshot$/, () => ({ status: 202, headers: {}, body: { capture_id: "shot_AAAAAAAAAAAAAAAA", expires_at: "2026-10-29T17:00:30.000Z" } }))
    .on("GET", /^\/api\/screens\/[^/]+\/screenshot\/status$/, () => ({ status: 200, headers: {}, body: { state: "ready", capture_id: "shot_AAAAAAAAAAAAAAAA", bytes: image.byteLength, sha256, width: 480, height: 270 } }))
    .on("GET", /^\/api\/screens\/[^/]+\/screenshot$/, () => ({ status: 200, headers: { "content-type": "image/webp", "content-length": String(image.byteLength) }, body: image }));
  const result = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "shots"], transport, dir);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.deepEqual(transport.calls.filter(call => call.method === "GET" && call.path === "/api/screens").map(call => call.query),
    [{ folder: NORTH }, { folder: CAFES }, { folder: PATIO }]);
  assert.deepEqual(result.envelope.data.results.map((item: { screen_id: string; status: string }) => [item.screen_id, item.status]),
    [[A, "ok"], [C, "ok"], [B, "ok"]]);
  assert.deepEqual((await readdir(path.join(dir, "shots"))).sort(), [`${A}.webp`, `${B}.webp`, `${C}.webp`]);
});

test("screen screenshot --folder keeps scoped ancestry, offline screens and individual capture errors", async t => {
  const dir = await enrolled("screen-shot-scoped-");
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const transport = new FakeTransport()
    .on("GET", `/api/screen-folders/${NORTH}`, () => json(200, folder(NORTH, "North", null)))
    .on("GET", "/api/screen-folders", () => json(200, { items: TREE.filter(item => item.id !== SOUTH) }))
    .on("GET", "/api/screens", () => json(200, { items: [
      // A separately authorized screen can belong to a hidden sibling folder.
      screen(C, { folder_id: "sfd_HIDDEN" }),
      screen(B, { folder_id: PATIO }),
      screen(A, { folder_id: CAFES, online: false, last_online_at: when }),
    ] }))
    .on("POST", `/api/screens/${B}/screenshot`, () => problem(403, "outside_screen_scope", "Screen moved."));
  const result = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "shots"], transport, dir);
  assert.equal(result.code, ExitCode.Conflict, result.stdout);
  assert.deepEqual(result.envelope.data.results.map((row: { screen_id: string; problem: { code: string } }) => [row.screen_id, row.problem.code]),
    [[A, "screenshot_unavailable"], [B, "outside_screen_scope"]]);
  assert.match(result.envelope.data.results[0].problem.detail, /last online/);
  assert.deepEqual(transport.calls.filter(req => req.method === "POST").map(req => req.path), [`/api/screens/${B}/screenshot`]);
});

for (const mode of ["hidden root", "missing", "list refused", "page refused", "repeated cursor", "missing folder", "leaf", "empty tree"] as const) {
  test(`screen screenshot --folder finishes selection before capture (${mode})`, async t => {
    const dir = await enrolled("screen-shot-lookup-");
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const denied = problem(403, "outside_screen_scope", "Not in scope.");
    const leaf = mode === "leaf" || mode === "empty tree";
    const transport = new FakeTransport()
      .on("GET", `/api/screen-folders/${NORTH}`, () => mode === "hidden root" ? denied :
        mode === "missing" ? problem(404, "not_found", "No such folder.") : json(200, folder(NORTH, "North", null)))
      .on("GET", "/api/screen-folders", () => mode === "list refused" ? denied :
        json(200, { items: mode === "leaf" ? [folder(NORTH, "North", null)] : mode === "empty tree" ? [] : TREE }))
      .on("GET", "/api/screens", req => {
        if (leaf) return json(200, { items: [] });
        if (mode === "missing folder") return json(200, { items: [screen(A)] });
        if (req.query?.after && mode === "page refused") return denied;
        return json(200, { items: [screen(A, { folder_id: NORTH })], next_cursor: "again" });
      });
    const result = await cli(["--json", "screen", "screenshot", "--folder", NORTH, "--output", "shots"], transport, dir);
    if (leaf) {
      assert.equal(result.code, ExitCode.Success);
      assert.deepEqual(transport.calls[2]!.query, { folder: NORTH });
      assert.equal(result.envelope.data.matched, 0);
    } else {
      const code = mode === "missing" ? "not_found" : mode === "repeated cursor" ? "unexpected_response" :
        mode === "missing folder" ? "usage_error" : "outside_screen_scope";
      assert.equal(result.envelope.error?.code, code, result.stdout);
    }
    assert.equal(transport.calls.length, mode === "hidden root" || mode === "missing" ? 1 :
      mode === "list refused" ? 2 : mode === "missing folder" || leaf ? 3 : 4);
    assert.ok(transport.calls.every(req => req.method === "GET"));
    assert.ok(!(await readdir(dir)).includes("shots"));
  });
}

test("screen show names the folder, and the folder default reads as an effective playlist source", async () => {
  const configDir = await enrolled("screen-show-folder-");
  const transport = new FakeTransport().on("GET", `/api/screens/${A}`, () => json(200, screen(A, {
    folder_id: CAFES, effective_playlist: { id: PLAYLIST, source: "folder", entry_id: NORTH },
  })));
  try {
    const human = await cli(["--human", "screen", "show", A], transport, configDir);
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(human.stdout, new RegExp(`^Folder: ${CAFES} \\(screen folder show ${CAFES}\\)$`, "m"));
    assert.match(human.stdout, new RegExp(`^Assigned: ${PLAYLIST} \\(folder ${NORTH} default\\)$`, "m"));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
  assert.equal(effectivePlaylistText({ id: PLAYLIST, source: "folder" }), `${PLAYLIST} (folder default)`);
  assert.equal(effectivePlaylistText({ id: PLAYLIST, source: "folder", entry_id: NORTH, until: "2026-10-29T18:00:00Z" }), `${PLAYLIST} (folder ${NORTH} default, a campaign or schedule changes it until 2026-10-29 18:00 UTC)`);
  assert.equal(effectivePlaylistText({ id: PLAYLIST, source: "default" }), `${PLAYLIST} (default)`);
});

test("folder rows, subtrees, names, levels and project routing", async () => {
  assert.deepEqual(folderRows(TREE).map((row) => row.path), ["North", "North/Cafes", "North/Cafes/Patio", "South"]);
  // A folder whose parent is missing from the list is a root; a cycle is still listed.
  assert.deepEqual(folderRows([folder("sfd_ORPHAN", "Orphan", "sfd_GONE")] as unknown as ScreenFolder[]).map((row) => row.path), ["Orphan"]);
  assert.equal(folderRows([folder("sfd_ONE", "One", "sfd_TWO"), folder("sfd_TWO", "Two", "sfd_ONE")] as unknown as ScreenFolder[]).length, 2);
  assert.deepEqual(folderSubtree(TREE, NORTH), [NORTH, CAFES, PATIO]);
  assert.deepEqual(folderSubtree(TREE, PATIO), [PATIO]);
  assert.deepEqual(folderSubtree(TREE, "sfd_ELSEWHERE"), ["sfd_ELSEWHERE"]);
  assert.equal(folderListLines([folder(NORTH, "Bad\u0007Name", null)] as unknown as ScreenFolder[])[2]!.startsWith("Bad Name"), true, "control characters never reach a row");

  assert.equal(screenFolderName("  North  "), "North");
  for (const bad of ["", "  ", ".", "..", "x".repeat(101), "Bad\u0007"]) assert.throws(() => screenFolderName(bad), /1 to 100 characters/, JSON.stringify(bad));
  assert.equal(screenFolderName("é".repeat(100)).length, 100);

  assert.deepEqual(levelsLines(undefined), []);
  assert.deepEqual(levelsLines({ gained: [], lost: [] }), ["No levels gained or lost: no campaign or folder default playlist changed for these screens."]);

  assert.deepEqual(await screenTarget({ command: ["screen", "assign"], positionals: ["screen", "assign"], flags: { folder: NORTH } }, "screen assign", {} as CliRuntime), { kind: "fleet", selector: { by: "folder", folder_id: NORTH } });

  const list: { method: "GET"; path: string; query?: Record<string, string | undefined> } = { method: "GET", path: "/api/screen-folders" };
  assert.deepEqual(projectRequest(list, "prj_X").query, { project: "prj_X" });
  assert.equal(projectRequest({ method: "POST", path: "/api/screen-folders" }, "prj_X").path, "/api/projects/prj_X/screen-folders");
  assert.equal(projectRequest({ method: "POST", path: "/api/screens/move" }, "prj_X").path, "/api/projects/prj_X/screens/move");
  assert.equal(projectRequest({ method: "PATCH", path: `/api/screen-folders/${NORTH}` }, "prj_X").path, `/api/screen-folders/${NORTH}`, "instance IDs stay global");
});

const LOBBY_PROMO: ScreenLevelChange = { source: "campaign", id: CAMPAIGN, name: "Lobby promo", playlist_id: PLAYLIST, screens: 1, reach_before: 7, reach_after: 6 };

test("screen folder delete answers 200 levels and prints them with the campaign's reach, and still tolerates an empty 204", async () => {
  const configDir = await enrolled("screen-folder-delete-levels-");
  const levels = { gained: [{ source: "folder", id: NORTH, name: "North", playlist_id: PLAYLIST, screens: 2 }], lost: [LOBBY_PROMO] };
  try {
    const transport = new FakeTransport().on("DELETE", `/api/screen-folders/${CAFES}`, () => json(200, { levels }));
    const deleted = await cli(["--json", "screen", "folder", "delete", CAFES, "--expect-rev", "2"], transport, configDir);
    assert.equal(deleted.code, ExitCode.Success, deleted.stdout);
    assert.deepEqual(deleted.envelope.data, { id: CAFES, deleted: true, levels });
    assert.equal(transport.calls.at(-1)?.headers?.["if-match"], '"2"');
    const human = await cli(["--human", "screen", "folder", "delete", CAFES], transport, configDir);
    assert.match(human.stdout, new RegExp(`^Deleted screen folder ${CAFES};`, "m"));
    assert.match(human.stdout, /^Levels gained:$/m);
    assert.match(human.stdout, /^Levels lost:$/m);
    assert.match(human.stdout, new RegExp(`^  campaign ${CAMPAIGN} "Lobby promo": playlist ${PLAYLIST}, 1 screen, reach 7 -> 6$`, "m"));
    assert.doesNotMatch(human.stdout.split("Levels gained:")[1]!.split("Levels lost:")[0]!, /reach/, "a folder default playlist has no reach");
    const old = await cli(["--json", "screen", "folder", "delete", CAFES], new FakeTransport().on("DELETE", `/api/screen-folders/${CAFES}`, () => ({ status: 204, headers: {}, body: undefined })), configDir);
    assert.equal(old.code, ExitCode.Success, old.stdout);
    assert.deepEqual(old.envelope.data, { id: CAFES, deleted: true });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen move and folder levels show a campaign's reach before and after when the server sends it", () => {
  assert.deepEqual(levelsLines({ gained: [], lost: [LOBBY_PROMO] }), ["Levels lost:", `  campaign ${CAMPAIGN} "Lobby promo": playlist ${PLAYLIST}, 1 screen, reach 7 -> 6`]);
  const without = { ...LOBBY_PROMO, reach_before: undefined, reach_after: undefined };
  assert.deepEqual(levelsLines({ gained: [without], lost: [] }), ["Levels gained:", `  campaign ${CAMPAIGN} "Lobby promo": playlist ${PLAYLIST}, 1 screen`]);
});

test("the levels of several fleet pages add up: screens add and reach moves by what each page moved it", () => {
  const page = (screens: number, before: number, after: number) => ({ gained: [], lost: [{ ...LOBBY_PROMO, screens, reach_before: before, reach_after: after }] });
  const sum = sumLevels([page(2, 7, 5), undefined, page(3, 7, 4)]);
  assert.deepEqual(sum?.lost, [{ ...LOBBY_PROMO, screens: 5, reach_before: 7, reach_after: 2 }]);
  assert.equal(sumLevels([undefined]), undefined);
  assert.deepEqual(sumLevels([{ gained: [{ source: "folder", id: NORTH, playlist_id: PLAYLIST, screens: 1 }], lost: [] }, { gained: [{ source: "folder", id: NORTH, playlist_id: PLAYLIST, screens: 2 }], lost: [] }])?.gained[0]?.screens, 3);
});

test("screen tag prints the levels the tag change answers, single screen and fleet", async () => {
  const configDir = await enrolled("screen-tag-levels-");
  const levels = { gained: [], lost: [LOBBY_PROMO] };
  try {
    const transport = new FakeTransport()
      .on("PATCH", `/api/screens/${A}`, () => json(200, screen(A, { tags: ["Cafe"], revision: 4, levels })))
      .on("POST", "/api/screens/actions", () => json(200, { action: "remove_tags", matched: 1, succeeded: 1, failed: 0, results: [{ screen_id: A, status: "ok", tags: ["Cafe"] }], levels }));
    const single = await cli(["--json", "screen", "tag", A, "--set", "Cafe"], transport, configDir);
    assert.equal(single.code, ExitCode.Success, single.stdout);
    assert.deepEqual(single.envelope.data.levels, levels);
    const human = await cli(["--human", "screen", "tag", A, "--set", "Cafe"], transport, configDir);
    assert.match(human.stdout, /^Tagged screen /m);
    assert.match(human.stdout, /^Levels lost:$/m);
    assert.match(human.stdout, /reach 7 -> 6$/m);

    const fleet = await cli(["--json", "screen", "tag", A, B, "--remove", "Lobby"], transport, configDir);
    assert.equal(fleet.code, ExitCode.Success, fleet.stdout);
    assert.deepEqual(fleet.envelope.data.levels, levels);
    const fleetHuman = await cli(["--human", "screen", "tag", A, B, "--remove", "Lobby"], transport, configDir);
    assert.match(fleetHuman.stdout, /^Levels lost:$/m);
    assert.match(fleetHuman.stdout, /campaign cmp_SPRINGAAAAAAAAAAAA "Lobby promo".*reach 7 -> 6$/m);

    const plain = new FakeTransport().on("PATCH", `/api/screens/${A}`, () => json(200, screen(A, { tags: ["Cafe"] })));
    const quiet = await cli(["--human", "screen", "tag", A, "--set", "Cafe"], plain, configDir);
    assert.doesNotMatch(quiet.stdout, /Levels/, "an answer without levels prints none");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a fleet tag action over several pages carries the levels added up", async () => {
  const configDir = await enrolled("screen-tag-levels-pages-");
  try {
    let page = 0;
    const transport = new FakeTransport().on("POST", "/api/screens/actions", () => {
      page += 1;
      const lost = [{ ...LOBBY_PROMO, screens: 1, reach_before: 7, reach_after: page === 1 ? 6 : 6 }];
      return page === 1
        ? { status: 202, headers: { "retry-after": "0", "content-type": "application/json" }, body: { action: "remove_tags", matched: 1, total: 2, offset: 0, next_cursor: "1", succeeded: 1, failed: 0, results: [{ screen_id: A, status: "ok", tags: [] }], levels: { gained: [], lost } } }
        : json(200, { action: "remove_tags", matched: 1, total: 2, offset: 1, succeeded: 1, failed: 0, results: [{ screen_id: B, status: "ok", tags: [] }], levels: { gained: [], lost } });
    });
    const result = await cli(["--json", "screen", "tag", A, B, "--remove", "Lobby"], transport, configDir);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal(result.envelope.data.matched, 2);
    assert.deepEqual(result.envelope.data.levels.lost, [{ ...LOBBY_PROMO, screens: 2, reach_before: 7, reach_after: 5 }]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen update prints the levels an answer carries", async () => {
  const configDir = await enrolled("screen-update-levels-");
  try {
    const transport = new FakeTransport().on("PATCH", `/api/screens/${A}`, () => json(200, screen(A, { levels: { gained: [LOBBY_PROMO], lost: [] } })));
    const result = await cli(["--human", "screen", "update", A, "--name", "Lobby TV"], transport, configDir);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.match(result.stdout, /^Levels gained:$/m);
    assert.match(result.stdout, /reach 7 -> 6$/m);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

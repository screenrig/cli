import assert from "node:assert/strict";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { auditAnchor, auditEntryLines, auditHeadLines, auditId, auditListLines, auditVerifyLines } from "./audit.js";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { run } from "./main.js";
import { type CliRuntime } from "./runtime.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport } from "./transport/fake.js";

const NOW = new Date("2026-10-29T17:00:00.000Z");
const ENTRY_ID = "aud_AAAAAAAAAAAAAAAAAAAAAA";
const HASH = "a".repeat(64);

interface Envelope { ok: boolean; data?: any; error?: { code: string; detail: string }; warnings?: Array<{ code: string }> }
interface Env { fs: ConfigFs; cwd: string }

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

async function enrolled(): Promise<Env> {
  const configDir = await testTemp("audit-cfg-");
  const cwd = await testTemp("audit-cwd-");
  const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" }, fs);
  return { fs, cwd };
}

async function cli(argv: string[], transport: FakeTransport, env: Env): Promise<{ code: number; stdout: string; envelope: Envelope }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = collect(stdout);
  const err = collect(stderr);
  const runtime: CliRuntime = { argv, settings: env.fs.settings, stdout, stderr, now: () => NOW, sleep: async () => undefined, homedir: env.fs.homedir, cwd: () => env.cwd, fs: env.fs, transport };
  const code = await run(runtime);
  stdout.end();
  stderr.end();
  const text = await out;
  await err;
  let envelope: Envelope = { ok: false };
  try { envelope = JSON.parse(text) as Envelope; } catch { /* human output */ }
  return { code, stdout: text, envelope };
}

const json = (body: unknown) => ({ status: 200, headers: { "content-type": "application/json" }, body, rawText: JSON.stringify(body) });
const file = (type: string, bytes: Buffer) => ({ status: 200, headers: { "content-type": type }, body: { async *[Symbol.asyncIterator]() { yield bytes; } } });

const ENTRY = {
  id: ENTRY_ID, at: "2026-10-29T16:00:00.000Z", scope: "prj_1", source: "cli", action: "screen.update",
  actor: { kind: "agent", id: "agt_1", name: "Claude" }, resource: { type: "screen", id: "scr_1", name: "Lobby north" },
  changes: [{ path: "/label", before: "Lobby", after: "Lobby north" }, { path: "/signing_secret", before: "(redacted)", after: "(redacted)", redacted: true }],
  revision: { type: "screen", before: 3, after: 4 }, request_id: "req_1", client: { kind: "cli", version: "26.10.1" }, seq: 12, hash: HASH,
};
const HEAD = { scope: "prj_1", seq: 12, hash: HASH, floor_seq: 1, floor_hash: "c".repeat(64), unsealed: 0, oldest_retained_seq: 1, format: 1 };

test("audit list sends only the filters it was given and prints a table with the next page", async () => {
  const env = await enrolled();
  const transport = new FakeTransport().on("GET", "/api/audit", () => json({ items: [ENTRY], next_cursor: "au1_next" }));
  const result = await cli(["--json", "audit", "list", "--resource-type", "screen", "--actor-kind", "agent", "--source", "cli", "--action", "screen.*", "--field", "/label", "--since", "2026-10-01T00:00:00Z", "--limit", "20", "--after", "au1_x"], transport, env);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.deepEqual(JSON.parse(JSON.stringify(transport.calls[0]!.query)), {
    resource_type: "screen", actor_kind: "agent", source: "cli", action: "screen.*", field: "/label", since: "2026-10-01T00:00:00Z", limit: "20", cursor: "au1_x",
  });
  assert.equal(result.envelope.data.items[0].changes[0].before, "Lobby");
  const lines = auditListLines([ENTRY], "au1_next").join("\n");
  assert.match(lines, /screen\.update/);
  assert.match(lines, /More: --after au1_next/);
  assert.equal(auditListLines([], null)[0], "No audit entries");
});

test("audit show prints every changed field's before and after and keeps a credential redacted", async () => {
  const env = await enrolled();
  const transport = new FakeTransport().on("GET", `/api/audit/${ENTRY_ID}`, () => json(ENTRY));
  const result = await cli(["--json", "audit", "show", ENTRY_ID], transport, env);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const text = auditEntryLines(ENTRY).join("\n");
  assert.match(text, /\/label\n\s+before: "Lobby"\n\s+after:\s+"Lobby north"/);
  assert.match(text, /\/signing_secret \(redacted\)/);
  assert.match(text, /chain 12 a+/);
  assert.equal((await cli(["audit", "show", "scr_1"], transport, env)).code, ExitCode.Usage);
});

test("audit verify exits 13 with the problems when the chain does not verify, and sends the anchor", async () => {
  const env = await enrolled();
  const bad = { ok: false, checked: 5, first_seq: 1, last_seq: 5, head: { seq: 5, hash: HASH, unsealed: 0 }, problems: [{ seq: 3, code: "hash_mismatch", detail: "the entry's content does not match its hash" }] };
  const transport = new FakeTransport().on("GET", "/api/audit/verify", () => json(bad));
  const anchor = `4:${"b".repeat(64)}`;
  const result = await cli(["audit", "verify", "--anchor", anchor, "--from-seq", "2"], transport, env);
  assert.equal(result.code, ExitCode.OperationFailed, result.stdout);
  assert.equal(result.envelope.data.ok, false);
  assert.equal(result.envelope.data.problems[0].code, "hash_mismatch");
  const human = auditVerifyLines(bad).join("\n");
  assert.match(human, /does not verify/);
  assert.match(human, /3: hash_mismatch/);
  assert.deepEqual(JSON.parse(JSON.stringify(transport.calls[0]!.query)), { from_seq: "2", anchor });
  const good = new FakeTransport().on("GET", "/api/audit/verify", () => json({ ok: true, checked: 2, first_seq: 1, last_seq: 2, head: { seq: 2, hash: HASH, unsealed: 3 }, problems: [] }));
  const ok = await cli(["audit", "verify"], good, env);
  assert.equal(ok.code, ExitCode.Success);
  assert.equal(ok.envelope.data.ok, true);
  const intact = auditVerifyLines({ ok: true, checked: 2, first_seq: 1, last_seq: 2, head: { unsealed: 3 } }).join("\n");
  assert.match(intact, /The chain is intact/);
  assert.match(intact, /3 newer entries are waiting to be chained/);
  assert.throws(() => auditAnchor("12:xyz"), /SEQ:HASH/);
  assert.equal((await cli(["audit", "verify", "--anchor", "nope"], good, env)).code, ExitCode.Usage);
  assert.match(auditVerifyLines({ ok: true, checked: 1, first_seq: 1, last_seq: 1, next_seq: 2 }).join("\n"), /--from-seq 2/);
});

test("audit head prints the anchor to keep", () => {
  const text = auditHeadLines({ scope: "prj_1", seq: 7, hash: HASH, floor_seq: 0, floor_hash: "c".repeat(64), unsealed: 1, oldest_retained_seq: 1 }).join("\n");
  assert.match(text, new RegExp(`head: 7:${HASH}`));
  assert.match(text, /waiting to be chained: 1/);
  assert.equal(auditId(ENTRY_ID, "show"), ENTRY_ID);
});

test("audit export builds CSV and XLSX locally with the chain head, downloads PDF, and requires a file format", async () => {
  const env = await enrolled();
  const entry = {
    id: ENTRY_ID, at: "2026-10-29T10:00:00Z", source: "cli", action: "playlist.update",
    actor: { kind: "agent", id: "agt_1", name: "Claude" }, resource: { type: "playlist", id: "pl_1", name: "Main" },
    changes: [{ path: "/name", before: "Old", after: "Main" }], seq: 12, hash: HASH,
  };
  const transport = new FakeTransport()
    .on("GET", "/api/audit", () => json({ items: [entry], next_cursor: null }))
    .on("GET", "/api/audit/head", () => json(HEAD))
    .onDownload("GET", "/api/audit", () => file("application/pdf", Buffer.from("%PDF-1.7\n%%EOF\n")));
  const result = await cli(["--json", "audit", "export", "--format", "csv", "--output", "audit.csv", "--since", "2026-07-01T00:00:00Z", "--resource-type", "playlist"], transport, env);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.deepEqual(JSON.parse(JSON.stringify(transport.calls[0]!.query)), { resource_type: "playlist", since: "2026-07-01T00:00:00Z", limit: "200" });
  const csvText = await readFile(path.join(env.cwd, "audit.csv"), "utf8");
  assert.ok(csvText.includes("Claude"));
  assert.ok(csvText.includes("/name"));
  assert.ok(csvText.includes(HASH));
  const xlsx = await cli(["--json", "audit", "export", "--format", "xlsx", "--output", "audit.xlsx"], transport, env);
  assert.equal(xlsx.code, ExitCode.Success, xlsx.stdout);
  assert.deepEqual([...(await readFile(path.join(env.cwd, "audit.xlsx"))).subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const pdf = await cli(["--json", "audit", "export", "--format", "pdf", "--output", "audit.pdf"], transport, env);
  assert.equal(pdf.code, ExitCode.Success, pdf.stdout);
  assert.equal(await readFile(path.join(env.cwd, "audit.pdf"), "utf8"), "%PDF-1.7\n%%EOF\n");
  assert.equal((await cli(["audit", "export"], transport, env)).code, ExitCode.Usage);
  assert.equal((await cli(["audit", "export", "--format", "json"], transport, env)).code, ExitCode.Usage);
});

test("CSV and XLSX audit exports follow the 61st page and keep the oldest entries first", async () => {
  const env = await enrolled();
  for (const format of ["csv", "xlsx"]) {
    let remaining = 12_001;
    const transport = new FakeTransport()
      .on("GET", "/api/audit", ({ query }) => {
        assert.equal(query?.limit, "200");
        assert.equal(query?.since, "2026-09-29T17:00:00.000Z");
        assert.equal(query?.action, "screen.update");
        assert.equal(query?.cursor, remaining === 12_001 ? undefined : `au1_${remaining}`);
        const items = Array.from({ length: Math.min(remaining, 200) }, () => ({
          id: `aud_${String(remaining--).padStart(5, "0")}`, at: ENTRY.at, source: ENTRY.source, action: ENTRY.action, changes: [],
        }));
        return json({ items, next_cursor: remaining ? `au1_${remaining}` : null });
      })
      .on("GET", "/api/audit/head", () => json(HEAD));
    const result = await cli(["--json", "audit", "export", "--format", format, "--action", "screen.update"], transport, env);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal(remaining, 0);
    assert.equal(transport.calls.length, 62);
    assert.equal(result.envelope.data.truncated, false);
    assert.deepEqual(result.envelope.warnings, []);
    const file = await readFile(result.envelope.data.path);
    assert.equal(file.length, result.envelope.data.bytes);
    // The workbook stores its shared strings in first-use order.
    assert.ok(file.indexOf("aud_00001") > 0);
    assert.ok(file.indexOf("aud_00001") < file.indexOf("aud_12001"));
    assert.ok(file.indexOf("aud_12001") < file.indexOf("Chain head"));
    assert.ok(!file.includes("incomplete"));
    if (format === "csv") assert.equal(file.toString().trimEnd().split("\n").length, 12_003);
  }
});

test("audit CSV counts fields, distinguishing an exact 50000 rows from an omitted older change", async () => {
  const env = await enrolled();
  const changes = Array.from({ length: 100 }, (_, i) => ({ path: `/field${i}` }));
  for (const excess of [false, true]) {
    const entries = Array.from({ length: 500 }, (_, i) => ({ id: `aud_${500 - i}`, at: ENTRY.at, source: ENTRY.source, action: ENTRY.action, changes }));
    if (excess) entries.splice(499, 0, { ...entries[0]!, id: "aud_extra", changes: [] });
    const transport = new FakeTransport()
      .on("GET", "/api/audit", () => {
        const items = entries.splice(0, 200);
        return json({ items, next_cursor: entries.length ? `au1_${entries.length}` : null });
      })
      .on("GET", "/api/audit/head", () => json(HEAD));
    const result = await cli(["--json", "audit", "export", "--format", "csv"], transport, env);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal(result.envelope.data.truncated, excess);
    assert.deepEqual(result.envelope.warnings?.map(({ code }) => code), excess ? ["report_truncated"] : []);
    const lines = (await readFile(result.envelope.data.path, "utf8")).trimEnd().split("\n");
    assert.equal(lines.filter((line) => line.startsWith("aud_")).length, 50_000);
    assert.match(lines[1]!, /^aud_1,.*\/field0,/);
    assert.equal(lines[100]?.startsWith("aud_extra,"), excess);
    assert.match(lines[50_000]!, /^aud_500,.*\/field99,/);
    assert.equal(lines.some((line) => line.includes("incomplete")), excess);
    assert.match(lines.at(-1)!, /^Chain head,.*Retention floor/);
  }
});

test("an unreadable page, cursor cycle or failed chain head leaves the previous audit file intact", async () => {
  const env = await enrolled();
  const target = path.join(env.cwd, "audit.csv");
  await writeFile(target, "previous file");
  const failed = { status: 503, headers: { "content-type": "application/problem+json" }, body: { code: "dependency_unavailable", status: 503, detail: "Read failed" } };
  const complete = json({ items: [ENTRY], next_cursor: null });
  for (const [page, head, code] of [
    [failed, json(HEAD), ExitCode.Server],
    [json({ items: [ENTRY] }), json(HEAD), ExitCode.Unexpected],
    [json({ next_cursor: null }), json(HEAD), ExitCode.Unexpected],
    [json({ items: [{ ...ENTRY, changes: [null] }], next_cursor: null }), json(HEAD), ExitCode.Unexpected],
    [json({ items: [], next_cursor: "au1_three" }), json(HEAD), ExitCode.Unexpected],
    [json({ items: [ENTRY], next_cursor: "au1_one" }), json(HEAD), ExitCode.Unexpected],
    [complete, failed, ExitCode.Server],
    [complete, json({}), ExitCode.Unexpected],
  ] as const) {
    let pages = 0;
    const transport = new FakeTransport()
      .on("GET", "/api/audit", () => {
        pages++;
        if (pages <= 2) return json({ items: [ENTRY], next_cursor: pages === 1 ? "au1_one" : "au1_two" });
        return pages === 3 ? page : complete;
      })
      .on("GET", "/api/audit/head", () => head);
    const result = await cli(["--json", "audit", "export", "--format", "csv", "--output", target], transport, env);
    assert.equal(result.code, code, result.stdout);
    assert.equal(pages, 3);
    assert.equal(result.envelope.ok, false);
    assert.equal(await readFile(target, "utf8"), "previous file");
    assert.deepEqual(await readdir(env.cwd), ["audit.csv"]);
  }
});

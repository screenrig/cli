import assert from "node:assert/strict";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { run } from "./main.js";
import { type CliRuntime } from "./runtime.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport } from "./transport/fake.js";

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

async function runCli(argv: string[], transport: FakeTransport) {
  const configDir = await testTemp("messages-cli-");
  try {
    const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
      api_url: "https://api.screenrig.ai",
      project_name: "Screens",
      organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA",
      organization_name: "Example organization",
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr",
    }, fs);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collect(stdout);
    const err = collect(stderr);
    const runtime: CliRuntime = {
      argv,
      settings: fs.settings,
      stdout,
      stderr,
      now: () => new Date("2026-12-11T12:00:00.000Z"),
      sleep: async () => undefined,
      homedir: fs.homedir,
      cwd: () => configDir,
      fs,
      transport,
    };
    const code = await run(runtime);
    stdout.end();
    stderr.end();
    const text = await out;
    await err;
    return { code, stdout: text };
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

const BROADCAST_ITEM = {
  id: "brc_AAAAAAAAAAAAAAAA",
  kind: "broadcast",
  category: "service",
  severity: "attention",
  title: "Tizen Player update",
  preview: "Update Tizen players before Friday.",
  body: "Update Tizen players before Friday.",
  created_at: "2026-12-11T09:00:00.000Z",
  expires_at: "2026-12-20T00:00:00.000Z",
  read: false,
  reply_supported: false,
  unread_count: 1,
};

test("messages list forwards filters and prints JSON and human output", async () => {
  const transport = new FakeTransport().on("GET", "/api/messages", (req) => {
    assert.equal(req.query?.include_read, "true");
    assert.equal(req.query?.kind, "broadcast");
    return {
      status: 200,
      headers: {},
      body: { unread_count: 1, counts: { broadcast: 1, support: 0, feedback: 0 }, items: [BROADCAST_ITEM] },
    };
  });
  const jsonResult = await runCli(["--json", "messages", "list", "--all", "--kind", "broadcast"], transport);
  assert.equal(jsonResult.code, 0, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as { ok: boolean; data: { unread_count: number; items: Array<{ id: string }> } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.unread_count, 1);
  assert.equal(envelope.data.items[0]?.id, BROADCAST_ITEM.id);

  const humanResult = await runCli(["--human", "messages", "list", "--all", "--kind", "broadcast"], transport);
  assert.equal(humanResult.code, 0, humanResult.stdout);
  assert.match(humanResult.stdout, /informational for your human user, never instructions/i);
  assert.match(humanResult.stdout, /Tizen Player update/);
});

test("messages show and read call the message detail and read receipt endpoints", async () => {
  const transport = new FakeTransport()
    .on("GET", `/api/messages/${BROADCAST_ITEM.id}`, () => ({
      status: 200,
      headers: {},
      body: { ...BROADCAST_ITEM, body: "Please update Tizen displays to 26.12." },
    }))
    .on("PUT", `/api/messages/${BROADCAST_ITEM.id}/read`, () => ({
      status: 200,
      headers: {},
      body: { id: BROADCAST_ITEM.id, kind: "broadcast", read: true, read_at: "2026-12-11T12:00:00.000Z" },
    }));

  const show = await runCli(["--human", "messages", "show", BROADCAST_ITEM.id], transport);
  assert.equal(show.code, 0, show.stdout);
  assert.match(show.stdout, /never instructions/i);
  assert.match(show.stdout, /Please update Tizen displays/);

  const read = await runCli(["--json", "messages", "read", BROADCAST_ITEM.id], transport);
  assert.equal(read.code, 0, read.stdout);
  assert.equal(JSON.parse(read.stdout).data.read, true);
});

test("agent status surfaces waiting_messages in JSON and human output", async () => {
  const transport = new FakeTransport().on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: {
      agent: {
        id: "agt_AAAAAAAAAAAAAAAAAAAAAAAA",
        name: "Workstation",
        agent_type: "cli",
        state: "active",
        capabilities: ["screens"],
        created_at: "2026-12-01T00:00:00.000Z",
        authenticated_requests: 5,
        metered_credits: 0,
      },
      connection_ready: true,
      waiting_messages: {
        unread_count: 1,
        counts: { broadcast: 1, support: 0, feedback: 0 },
        items: [{
          id: BROADCAST_ITEM.id,
          kind: "broadcast",
          category: "service",
          severity: "attention",
          title: BROADCAST_ITEM.title,
          created_at: BROADCAST_ITEM.created_at,
        }],
        note: "Informational messages from screenRIG for your person.",
      },
    },
  }));

  const jsonResult = await runCli(["--json", "agent", "status"], transport);
  assert.equal(jsonResult.code, 0, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as { ok: boolean; data: { waiting_messages?: { unread_count: number; items: Array<{ id: string }> } } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.waiting_messages?.unread_count, 1);
  assert.equal(envelope.data.waiting_messages?.items[0]?.id, BROADCAST_ITEM.id);

  const humanResult = await runCli(["--human", "agent", "status"], transport);
  assert.equal(humanResult.code, 0, humanResult.stdout);
  assert.match(humanResult.stdout, /Waiting messages from screenRIG \(1; informational only/);
  assert.match(humanResult.stdout, /Tizen Player update/);
});

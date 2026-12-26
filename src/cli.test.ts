import { LIMITS_HELP } from "./help-text.js";
import { commandHelp } from "./help-tree.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdir, open, readFile, readdir, rename, chmod, stat, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { EVENT_STREAM_BACKOFF_CAP_MS, EVENT_STREAM_BACKOFF_MS, sleepWhileOpen } from "./commands.js";
import { formatEventLine } from "./handlers/events.js";
import { installationName } from "./installation-name.js";
import { CLI_VERSION } from "./version.js";
import { run } from "./main.js";
import { processRuntime, type CliRuntime } from "./runtime.js";
import { fakeSessionJwt, FakeTransport, memoryBackend } from "./transport/fake.js";
import type { TransportResponse } from "./transport/types.js";
import { ExitCode } from "./exit-codes.js";
import { CliError, makeProblem, networkError, timeoutError } from "./problems.js";
import type { ConfigFs } from "./config.js";
import { isWorldOrGroupReadable, writeConfigAtomic, readConfigFile } from "./config.js";
import type { Operation, Screen } from "./adapters/protocol.js";
import { AGENT_CAPABILITIES } from "./adapters/protocol.js";
import { SDK_PROTOCOL_VERSION } from "./adapters/sdk-injection.js";
import { testTemp } from "./test-temp.js";
import { resetFfmpegToolchainCache } from "./media/ffmpeg.js";
import { createMemoryLogger } from "./log/logger.js";

const TEST_AGENT = {
  id: "agt_AAAAAAAAAAAAAAAAAAAAAAAA",
  name: "ScreenRig CLI",
  agent_type: "cli",
  capabilities: [...AGENT_CAPABILITIES],
  state: "active",
  authenticated_requests: 1,
  metered_credits: 0,
  created_at: "2026-08-14T17:00:00.000Z",
  connected_at: "2026-08-14T17:00:00.000Z",
} as const;

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

async function withRuntime(
  argv: string[],
  transport: FakeTransport,
  extra?: Partial<CliRuntime>,
): Promise<{ code: number; stdout: string; stderr: string; configDir: string }> {
  const configDir = extra?.fs ? "" : await testTemp("cfg-");
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outP = collect(stdout);
  const errP = collect(stderr);
  const fsLike: ConfigFs = extra?.fs ?? {
    mkdir,
    open,
    rename,
    rm,
    chmod,
    stat,
    homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir },
  };
  const runtime: CliRuntime = {
    argv,
    settings: fsLike.settings,
    stdout,
    stderr,
    now: () => new Date("2026-08-14T17:00:00.000Z"),
    sleep: async () => undefined,
    homedir: fsLike.homedir,
    cwd: () => process.cwd(),
    fs: fsLike,
    transport,
    // Signed PUTs (media and application archives) are accepted by storage unless a test says otherwise.
    signedRawPut: async () => ({ status: 200 }),
    ...extra,
  };
  const code = await run(runtime);
  stdout.end();
  stderr.end();
  return { code, stdout: await outP, stderr: await errP, configDir };
}

async function withAuthenticatedRuntime(
  argv: string[],
  transport: FakeTransport,
  extra?: Partial<CliRuntime>,
): Promise<{ code: number; stdout: string; stderr: string; configDir: string }> {
  const configDir = extra?.fs ? "" : await testTemp("cfg-authenticated-");
  const fsLike: ConfigFs = extra?.fs ?? {
    mkdir,
    open,
    rename,
    rm,
    chmod,
    stat,
    homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir },
  };
  const configPath = fsLike.settings.SCREENRIG_CONFIG
    ?? path.join(fsLike.settings.XDG_CONFIG_HOME ?? fsLike.homedir(), "screenrig", "config.json");
  const existing = await readConfigFile(configPath, fsLike);
  if (!existing?.token) {
    await writeConfigAtomic(configPath, {
      ...(existing ?? {}),
      api_url: existing?.api_url ?? "https://api.screenrig.ai",
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
      agent_id: TEST_AGENT.id,
      project_name: "Screens",
      organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA",
      organization_name: "Example organization",
    }, fsLike);
  } else if (!existing.project_name || !existing.organization_name) {
    await writeConfigAtomic(configPath, { ...existing, project_name: existing.project_name ?? "Screens", organization_id: existing.organization_id ?? "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: existing.organization_name ?? "Example organization" }, fsLike);
  }
  const result = await withRuntime(argv, transport, { ...extra, fs: fsLike });
  return { ...result, configDir };
}

test("--request-id goes on the first HTTP request of the invocation and every request gets its own id", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("request-id-per-request-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const requested = "req_CALLERCORRELATION01";
  const enrolled = await withRuntime(["--json", "--request-id", requested, "agent", "enroll", "--organization", "Example organization", "--email", "Owner@example.com"], transport, { fs: fsLike });
  assert.equal(enrolled.code, 0, enrolled.stdout);
  const sent = transport.calls.map((call) => call.headers?.["x-request-id"]);
  assert.ok(sent.length > 1, JSON.stringify(sent));
  assert.equal(sent[0], requested);
  assert.equal(new Set(sent).size, sent.length);
  const tooLong = await withRuntime(["--json", "--request-id", `req_${"a".repeat(65)}`, "screen", "pair", "--context", "Test context.", "abc234", "--name", "Lobby"], transport, { fs: fsLike });
  assert.equal((JSON.parse(tooLong.stdout) as { error: { code: string } }).error.code, "usage_error");
});

test("pairing requires explicit enrollment and then preserves the original pairing behavior", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("explicit-enrollment-pair-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const missing = await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "abc234", "--name", "Lobby"], transport, { fs: fsLike });
  assert.equal(missing.code, ExitCode.Auth);
  const blocked = JSON.parse(missing.stdout) as { error: { code: string; next: { command: string } } };
  assert.equal(blocked.error.code, "not_enrolled");
  assert.equal(blocked.error.next.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  assert.equal(transport.calls.length, 0);

  const enrolled = await withRuntime(
    ["--json", "agent", "enroll", "--organization", "Example organization", "--email", "Owner@example.com"],
    transport,
    { fs: fsLike },
  );
  assert.equal(enrolled.code, 0, enrolled.stdout);
  const paired = await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "abc234", "--name", "Lobby"], transport, { fs: fsLike });
  assert.equal(paired.code, 0, paired.stdout);
  const envelope = JSON.parse(paired.stdout) as {
    ok: boolean;
    data: { public_url: string; screen: { id: string; label: string } };
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.screen.label, "Lobby");
  assert.equal(envelope.data.public_url, "https://play.screenrig.ai/player/s/scr_public_pairing");
  const next = (envelope.data as unknown as { next?: { command: string; reason: string } }).next;
  assert.equal(next?.command, "screenrig screen show scr_PAIRINGAAAAAAAAAAAAAAAA", "a pending pairing names how to watch it finish");
  assert.match(next?.reason ?? "", /state active and online true/);
  assert.ok(!paired.stdout.includes("eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAA"));
  const methods = transport.calls.map((call) => `${call.method} ${call.path}`);
  assert.deepEqual(methods, [
    "POST /api/enrollments",
    "GET /api/project",
    "GET /api/agents/self",
    "POST /api/screens/pair",
  ]);
  assert.ok(transport.calls[0]?.headers?.["idempotency-key"]);
  assert.ok(transport.calls[0]?.headers?.["x-request-id"]);
  const { name, ...enrollBody } = transport.calls[0]?.body as { name?: string; client_id?: string; email?: string };
  assert.equal(name, installationName({}, undefined));
  assert.match(enrollBody.client_id ?? "", /^cli_[A-Za-z0-9_-]{43}$/);
  assert.equal(enrollBody.email, "Owner@example.com");
  assert.deepEqual(Object.keys(enrollBody).sort(), ["agent_type", "client_id", "credential_format", "email", "organization", "platform", "version"]);
  const verification = transport.calls.find((call) => call.path === "/api/project");
  assert.match(verification?.headers?.authorization ?? "", /^Bearer eyJ/);
  const pairing = transport.calls.find((call) => call.path === "/api/screens/pair");
  assert.deepEqual(pairing?.body, { code: "ABC234", label: "Lobby", context: "Test context." });
  for (const call of transport.calls) {
    assert.ok(!call.path.includes("/bootstrap"));
    assert.ok(!JSON.stringify(call.body ?? {}).includes("bootstrap"));
  }
  const cfgPath = path.join(configDir, "screenrig", "config.json");
  const st = await stat(cfgPath);
  if (process.platform !== "win32") assert.equal(st.mode & 0o777, 0o600);
  const config = await readConfigFile(cfgPath, {
    mkdir,
    open,
    rename,
    rm,
    chmod,
    stat,
    homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir },
  });
  assert.equal(config?.project_id, "prj_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.ok(config?.token);
  assert.equal(config?.enrollment, undefined);
  assert.ok(!JSON.stringify(config).includes("pairing"));
  await rm(configDir, { recursive: true, force: true });
});

test("agent enroll preserves a generic invalid_request with no invented next", async () => {
  const transport = new FakeTransport().on("POST", "/api/enrollments", () => ({
    status: 400,
    headers: { "content-type": "application/problem+json", "cache-control": "no-store" },
    body: {
      type: "https://screenrig.ai/problems/invalid-request",
      title: "Request is invalid",
      status: 400,
      detail: "Enrollment request is invalid.",
      code: "invalid_request",
      errors: [],
    },
  }));
  const { code, stdout, configDir } = await withRuntime(
    ["--json", "agent", "enroll", "--organization", "Example organization", "--email", "owner@example.com"],
    transport,
  );
  assert.equal(code, ExitCode.Client, stdout);
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    error: { code: string; detail: string; next?: { command: string } };
  };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "invalid_request");
  assert.equal(envelope.error.detail, "Enrollment request is invalid.");
  assert.equal(envelope.error.next, undefined);
  assert.ok(!stdout.includes("owner@example.com"));
  await rm(configDir, { recursive: true, force: true });
});

test("enrollment sends no beta_key: the flag is gone and SCREENRIG_BETA_KEY is not read", async () => {
  const configDir = await testTemp("enroll-no-beta-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir, SCREENRIG_BETA_KEY: "ignored", SCREENRIG_NO_HOSTNAME: "1" } };
  const transport = memoryBackend();
  try {
    const { code, stdout } = await withRuntime(
      ["--json", "agent", "enroll", "--organization", "Example organization", "--email", "owner@example.com"],
      transport,
      { fs: fsLike, settings: fsLike.settings },
    );
    assert.equal(code, 0, stdout);
    const body = transport.calls.find((call) => call.path === "/api/enrollments")?.body as Record<string, unknown>;
    assert.match(String(body.client_id), /^cli_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(Object.keys(body).sort(), ["agent_type", "client_id", "credential_format", "email", "organization", "platform", "version"]);
    const refused = await withRuntime(["--json", "--beta-key", "x", "agent", "enroll", "--email", "owner@example.com"], new FakeTransport());
    assert.equal(refused.code, ExitCode.Usage, refused.stdout);
    await rm(refused.configDir, { recursive: true, force: true });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("agent enroll --agentid-claim sends the claim instead of an email and stores the credential", async () => {
  const transport = memoryBackend();
  const claim = `agid_${"K".repeat(43)}`;
  const configDir = await testTemp("enroll-agentid-claim-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const result = await withRuntime(
    ["--json", "agent", "enroll", "--agentid-claim", claim, "--organization", "Example organization"],
    transport,
    { fs: fsLike, settings: { ...fsLike.settings, CODESPACES: "true" } },
  );
  assert.equal(result.code, 0, result.stdout);
  const enroll = transport.calls.find((call) => call.path === "/api/enrollments");
  assert.deepEqual(enroll?.body, {
    client_id: (enroll?.body as { client_id: string }).client_id,
    credential_format: "oauth",
    agentid_claim: claim,
    name: "CLI · Cloud",
    organization: "Example organization",
    agent_type: "cli",
    platform: `${process.platform}/${process.arch}`,
    version: CLI_VERSION,
  });
  const stored = await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike);
  assert.ok(stored?.token);
  assert.equal(stored?.project_name, "Screens");
  assert.equal(stored?.enrollment, undefined);
  assert.ok(!result.stdout.includes(claim));
  await rm(configDir, { recursive: true, force: true });
});

test("a pending AgentID claim enrollment resumes without flags and reuses the saved claim", async () => {
  const transport = memoryBackend();
  const claim = `agid_${"R".repeat(43)}`;
  const configDir = await testTemp("enroll-agentid-resume-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    enrollment: { client_id: `cli_${"S".repeat(43)}`, idempotency_key: "enroll-agentid-resume", credential_format: "oauth", agentid_claim: claim },
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "enroll"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const enroll = transport.calls.find((call) => call.path === "/api/enrollments");
  assert.equal(enroll?.headers?.["idempotency-key"], "enroll-agentid-resume");
  assert.deepEqual(enroll?.body, {
    client_id: `cli_${"S".repeat(43)}`,
    credential_format: "oauth",
    agentid_claim: claim,
    agent_type: "cli",
    platform: `${process.platform}/${process.arch}`,
    version: CLI_VERSION,
  });
  assert.ok(!result.stdout.includes(claim));
  await rm(configDir, { recursive: true, force: true });
});

test("agentid_claim_invalid names signing in at the API host or enrolling by email", async () => {
  const claim = `agid_${"I".repeat(43)}`;
  const transport = memoryBackend({ agentidClaims: { [claim]: "invalid" } });
  const { code, stdout, configDir } = await withRuntime(
    ["--json", "agent", "enroll", "--agentid-claim", claim, "--organization", "Example organization"],
    transport,
  );
  assert.equal(code, ExitCode.Client, stdout);
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    error: { code: string; next?: { command: string; reason: string } };
  };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "agentid_claim_invalid");
  assert.equal(envelope.error.next?.command, "https://api.screenrig.ai/agentid/start");
  assert.match(envelope.error.next?.reason ?? "", /--email ADDRESS --organization NAME/);
  assert.ok(!stdout.includes(claim));
  await rm(configDir, { recursive: true, force: true });
});

test("an AgentID enrollment refused as feature_unavailable leaves no pending claim behind", async () => {
  const claim = `agid_${"F".repeat(43)}`;
  const configDir = await testTemp("enroll-agentid-off-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const off = new FakeTransport().on("POST", "/api/enrollments", () => ({
    status: 404, headers: { "content-type": "application/problem+json" },
    body: { status: 404, code: "feature_unavailable", title: "Feature unavailable", detail: "AgentID enrollment is not enabled here.", retryable: false },
  }));
  try {
    const refused = await withRuntime(["--json", "agent", "enroll", "--agentid-claim", claim, "--organization", "Example organization"], off, { fs: fsLike });
    assert.equal(JSON.parse(refused.stdout).error.code, "feature_unavailable");
    const saved = await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike);
    assert.equal(saved?.enrollment, undefined);
    assert.equal(JSON.stringify(saved ?? {}).includes(claim), false);
    const byEmail = await withRuntime(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Example organization"], memoryBackend(), { fs: fsLike });
    assert.equal(byEmail.code, ExitCode.Success, byEmail.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("agentid_already_enrolled names screenrig login", async () => {
  const claim = `agid_${"E".repeat(43)}`;
  const transport = memoryBackend({ agentidClaims: { [claim]: "already_enrolled" } });
  const { code, stdout, configDir } = await withRuntime(
    ["--json", "agent", "enroll", "--agentid-claim", claim, "--organization", "Example organization"],
    transport,
  );
  assert.equal(code, ExitCode.Conflict, stdout);
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    error: { code: string; next?: { command: string; reason: string } };
  };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "agentid_already_enrolled");
  assert.equal(envelope.error.next?.command, "screenrig login");
  assert.match(envelope.error.next?.reason ?? "", /existing project/i);
  assert.ok(!stdout.includes(claim));
  await rm(configDir, { recursive: true, force: true });
});

test("agent enroll rejects both credential sources and a malformed AgentID claim before the network", async () => {
  const both = new FakeTransport();
  const conflict = await withRuntime(
    ["--json", "agent", "enroll", "--email", "owner@example.com", "--agentid-claim", `agid_${"M".repeat(43)}`, "--organization", "Example organization"],
    both,
  );
  assert.equal(conflict.code, ExitCode.Usage);
  assert.match(JSON.parse(conflict.stdout).error.detail, /at most one/i);
  assert.equal(both.calls.length, 0);
  const malformedTransport = new FakeTransport();
  const malformed = await withRuntime(
    ["--json", "agent", "enroll", "--agentid-claim", "not-a-claim", "--organization", "Example organization"],
    malformedTransport,
  );
  assert.equal(malformed.code, ExitCode.Usage);
  assert.ok(!malformed.stdout.includes("not-a-claim"));
  assert.equal(malformedTransport.calls.length, 0);
  await rm(conflict.configDir, { recursive: true, force: true });
  await rm(malformed.configDir, { recursive: true, force: true });
});

test("agent enroll --setup-code sends upper-case XXXX-XXXX with an email or an AgentID claim", async () => {
  const claim = `agid_${"S".repeat(43)}`;
  for (const [spelling, credential] of [
    ["K7QX-2MPD", { email: "owner@example.com" }],
    ["k7qx-2mpd", { email: "owner@example.com" }],
    ["k7qx2mpd", { agentid_claim: claim }],
    [" K7QX2MPD ", { email: "owner@example.com" }],
  ] as const) {
    const transport = memoryBackend();
    const flag = "email" in credential ? ["--email", credential.email] : ["--agentid-claim", credential.agentid_claim];
    const result = await withRuntime(
      ["--json", "agent", "enroll", ...flag, "--organization", "Example organization", "--setup-code", spelling, "--name", "Lobby"],
      transport,
    );
    assert.equal(result.code, 0, `${spelling}: ${result.stdout}`);
    const enroll = transport.calls.find((call) => call.path === "/api/enrollments");
    assert.deepEqual(enroll?.body, {
      client_id: (enroll?.body as { client_id: string }).client_id,
      credential_format: "oauth",
      ...credential,
      name: "Lobby",
      organization: "Example organization",
      setup_code: "K7QX-2MPD",
      agent_type: "cli",
      platform: `${process.platform}/${process.arch}`,
      version: CLI_VERSION,
    }, spelling);
    assert.ok(!result.stdout.includes(claim));
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("agent enroll rejects a malformed --setup-code before the network and leaves a pending enrollment as it was", async () => {
  const configDir = await testTemp("enroll-setup-code-malformed-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const pending = {
    client_id: `cli_${"T".repeat(43)}`,
    idempotency_key: "enroll-setup-code-malformed",
    credential_format: "oauth" as const,
    email: "owner@example.com",
    setup_code: "K7QX-2MPD",
  };
  await writeConfigAtomic(configPath, { api_url: "https://api.screenrig.ai", enrollment: pending }, fsLike);
  try {
    // --force would discard the pending enrollment, so the check has to come first.
    for (const malformed of ["K7QX-2MP", "K7QX-2MPDD", "K7Q-X2MPD", "K7QX_2MPD", "K7QX 2MPD", "K7QX-2MPD.", "KÄQX-2MPD", "   "]) {
      const transport = new FakeTransport();
      const result = await withRuntime(
        ["--json", "agent", "enroll", "--force", "--email", "owner@example.com", "--organization", "Example organization", "--setup-code", malformed],
        transport,
        { fs: fsLike },
      );
      assert.equal(result.code, ExitCode.Usage, `${malformed}: ${result.stdout}`);
      const error = (JSON.parse(result.stdout) as { error: { code: string; detail: string } }).error;
      assert.equal(error.code, "usage_error");
      assert.equal(error.detail, "agent enroll --setup-code must be a setup code: two groups of four letters and digits, such as K7QX-2MPD.");
      assert.equal(transport.calls.length, 0, malformed);
      assert.deepEqual((await readConfigFile(configPath, fsLike))?.enrollment, pending, malformed);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

/** A backend that takes the first enrollment but loses its answer, so the CLI keeps the pending enrollment and its idempotency key. */
function backendLosingFirstEnrollment(): FakeTransport {
  const transport = memoryBackend();
  const serve = transport.request.bind(transport);
  let lost = false;
  transport.request = async (req) => {
    const response = await serve(req);
    if (req.path === "/api/enrollments" && !lost) {
      lost = true;
      throw networkError("connection reset by peer");
    }
    return response;
  };
  return transport;
}

const ENROLL_BY_EMAIL = ["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Example organization"];

test("an incomplete enrollment success replays the same request and installs the complete answer", async () => {
  for (const missing of ["refresh_token", "agent", "cache-control"]) {
    const home = await testTemp("enroll-incomplete-");
    const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings: { XDG_CONFIG_HOME: home } };
    const configPath = path.join(home, "screenrig", "config.json");
    const transport = memoryBackend();
    const serve = transport.request.bind(transport);
    transport.request = async (req) => {
      const response = await serve(req);
      if (req.path !== "/api/enrollments") return response;
      if (missing === "cache-control") return { ...response, headers: {} };
      return { ...response, body: { ...response.body as object, [missing]: undefined } };
    };
    try {
      const failed = await withRuntime(ENROLL_BY_EMAIL, transport, { fs });
      assert.equal(JSON.parse(failed.stdout).error.code, "unexpected_response", failed.stdout);
      const pending = await readConfigFile(configPath, fs);
      assert.ok(pending?.enrollment?.idempotency_key);
      assert.equal(pending.token, undefined);
      transport.request = serve;
      const resumed = await withRuntime(["--json", "agent", "enroll"], transport, { fs });
      assert.equal(resumed.code, ExitCode.Success, resumed.stdout);
      const calls = transport.calls.filter((req) => req.path === "/api/enrollments");
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0]?.body, calls[1]?.body);
      for (const call of calls) assert.equal(call.headers?.["idempotency-key"], pending.enrollment.idempotency_key);
      const completed = await readConfigFile(configPath, fs);
      assert.ok(completed?.oauth?.refresh_token);
      assert.equal(completed.enrollment, undefined);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("an issued enrollment survives --force and finishes with a renewed credential on the first try or resume", async () => {
  for (const interrupt of [false, true]) {
    const home = await testTemp("enroll-renew-");
    const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings: { XDG_CONFIG_HOME: home } };
    const configPath = path.join(home, "screenrig", "config.json");
    const issuer = "https://api.screenrig.ai";
    const transport = memoryBackend();
    const serve = transport.request.bind(transport);
    let renewed = "";
    const successor = fakeSessionJwt({ sid: "grt_fake", gen: 2, exp: 4102444800 });
    transport.on("GET", "/.well-known/oauth-authorization-server", () => ({
      status: 200, headers: {}, body: { issuer, token_endpoint: issuer + "/oauth/token" },
    })).on("POST", "/oauth/token", () => ({
      status: 200, headers: {}, body: { token_type: "Bearer", access_token: renewed, refresh_token: successor },
    }));
    let interrupted = false;
    transport.request = async (req) => {
      const response = await serve(req);
      if (req.path === "/api/project" && !renewed) {
        if (interrupt && !interrupted) {
          interrupted = true;
          throw networkError("connection reset during verification");
        }
        renewed = fakeSessionJwt({ sid: "grt_fake", prj: (response.body as { id: string }).id, exp: 4102444800, scope: "project identity" });
        return { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' }, body: { code: "unauthorized" } };
      }
      return response;
    };
    try {
      let result = await withRuntime(ENROLL_BY_EMAIL, transport, { fs });
      if (interrupt) {
        assert.equal(result.code, ExitCode.Network, result.stdout);
        const issued = await readConfigFile(configPath, fs);
        assert.ok(issued?.token && issued.oauth && issued.enrollment);
        const forced = await withRuntime([...ENROLL_BY_EMAIL, "--force"], transport, { fs });
        assert.equal(forced.code, ExitCode.Config, forced.stdout);
        assert.match(forced.stdout, /without --force/);
        assert.deepEqual(await readConfigFile(configPath, fs), issued);
        result = await withRuntime(["--json", "agent", "enroll"], transport, { fs });
      }
      assert.equal(result.code, ExitCode.Success, result.stdout);
      assert.equal(transport.calls.filter((req) => req.path === "/api/enrollments").length, 1);
      assert.equal(transport.oauthCalls.filter((req) => req.path === "/oauth/token").length, 1);
      const completed = await readConfigFile(configPath, fs);
      assert.equal(completed?.enrollment, undefined);
      assert.equal(completed?.token, renewed);
      assert.equal(completed?.oauth?.refresh_token, successor);
      assert.equal(transport.calls.find((req) => req.path === "/api/agents/self")?.headers?.authorization, "Bearer " + renewed);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("an interrupted enrollment keeps its original installation after a change of client", async () => {
  const configDir = await testTemp("enroll-installation-");
  const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir,
    settings: { XDG_CONFIG_HOME: configDir, SCREENRIG_INSTALL_SOURCE: "codex/screenrig", CODESPACES: "true" } };
  const transport = backendLosingFirstEnrollment();
  try {
    const failed = await withRuntime(ENROLL_BY_EMAIL, transport, { fs });
    assert.equal(failed.code, ExitCode.Network, failed.stdout);
    fs.settings = { XDG_CONFIG_HOME: configDir, SCREENRIG_INSTALL_SOURCE: "claude/screenrig" };
    const changed = await withRuntime(["agent", "enroll", "--name", "Different"], transport, { fs });
    assert.equal(changed.code, ExitCode.Config, changed.stdout);
    const resumed = await withRuntime(["agent", "enroll"], transport, { fs });
    assert.equal(resumed.code, ExitCode.Success, resumed.stdout);
    const sent = transport.calls.filter((call) => call.path === "/api/enrollments");
    assert.equal(sent.length, 2);
    assert.equal((sent[0]?.body as { name: string }).name, "Codex · Cloud");
    assert.equal(sent[1]?.headers?.["idempotency-key"], sent[0]?.headers?.["idempotency-key"]);
    assert.deepEqual(sent[1]?.body, sent[0]?.body);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("an interrupted enrollment replays the same setup code under the same idempotency key", async () => {
  // The bare resume, the first command without the flag, and the flag in either spelling all send the first request again.
  for (const resume of [
    ["--json", "agent", "enroll"],
    ENROLL_BY_EMAIL,
    [...ENROLL_BY_EMAIL, "--setup-code", "K7QX-2MPD"],
    [...ENROLL_BY_EMAIL, "--setup-code", "k7qx2mpd"],
  ]) {
    const configDir = await testTemp("enroll-setup-code-replay-");
    const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    const configPath = path.join(configDir, "screenrig", "config.json");
    const transport = backendLosingFirstEnrollment();
    try {
      const failed = await withRuntime([...ENROLL_BY_EMAIL, "--setup-code", "k7qx2mpd"], transport, { fs: fsLike });
      assert.equal(failed.code, ExitCode.Network, failed.stdout);
      assert.equal((await readConfigFile(configPath, fsLike))?.enrollment?.setup_code, "K7QX-2MPD");

      const resumed = await withRuntime(resume, transport, { fs: fsLike });
      assert.equal(resumed.code, ExitCode.Success, `${resume.join(" ")}: ${resumed.stdout}`);
      const sent = transport.calls.filter((call) => call.path === "/api/enrollments");
      assert.equal(sent.length, 2);
      assert.ok(sent[0]?.headers?.["idempotency-key"]);
      assert.equal(sent[1]?.headers?.["idempotency-key"], sent[0]?.headers?.["idempotency-key"]);
      assert.deepEqual(sent[1]?.body, sent[0]?.body);
      assert.equal((sent[1]?.body as { setup_code?: string }).setup_code, "K7QX-2MPD");
      const stored = await readConfigFile(configPath, fsLike);
      assert.equal(stored?.enrollment, undefined);
      assert.ok(stored?.token);
      assert.equal(JSON.stringify(stored).includes("K7QX-2MPD"), false);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
});

test("a pending enrollment refuses a different or added setup code before the network", async () => {
  for (const [started, supplied, refusal] of [
    [["--setup-code", "K7QX-2MPD"], "ABCD-EFGH", /different setup code/],
    [[], "K7QX-2MPD", /started without a setup code/],
  ] as const) {
    const configDir = await testTemp("enroll-setup-code-refused-");
    const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    const configPath = path.join(configDir, "screenrig", "config.json");
    const transport = backendLosingFirstEnrollment();
    try {
      const failed = await withRuntime([...ENROLL_BY_EMAIL, ...started], transport, { fs: fsLike });
      assert.equal(failed.code, ExitCode.Network, failed.stdout);
      const pending = (await readConfigFile(configPath, fsLike))?.enrollment;
      assert.ok(pending);
      // The saved key and body belong together; changing the body under that key would only be refused by the server.
      const sentBefore = transport.calls.length;
      const refused = await withRuntime([...ENROLL_BY_EMAIL, "--setup-code", supplied], transport, { fs: fsLike });
      assert.equal(refused.code, ExitCode.Config, refused.stdout);
      assert.match((JSON.parse(refused.stdout) as { error: { detail: string } }).error.detail, refusal);
      assert.match((JSON.parse(refused.stdout) as { error: { detail: string } }).error.detail, /agent enroll --force/);
      assert.equal(transport.calls.length, sentBefore);
      assert.deepEqual((await readConfigFile(configPath, fsLike))?.enrollment, pending);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
});

test("agent enroll --force replaces a pending enrollment's setup code instead of carrying it over", async () => {
  const configDir = await testTemp("enroll-setup-code-force-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const pending = {
    api_url: "https://api.screenrig.ai",
    enrollment: {
      client_id: `cli_${"U".repeat(43)}`,
      idempotency_key: "enroll-setup-code-force",
      credential_format: "oauth" as const,
      email: "owner@example.com",
      organization: "Example organization",
      setup_code: "K7QX-2MPD",
    },
  };
  try {
    for (const [extra, expected] of [[["--setup-code", "abcd-efgh"], "ABCD-EFGH"], [[], undefined]] as const) {
      await writeConfigAtomic(configPath, pending, fsLike);
      const transport = memoryBackend();
      const result = await withRuntime(
        ["--json", "agent", "enroll", "--force", "--email", "owner@example.com", "--organization", "Example organization", ...extra],
        transport,
        { fs: fsLike },
      );
      assert.equal(result.code, ExitCode.Success, result.stdout);
      const body = transport.calls.find((call) => call.path === "/api/enrollments")?.body as Record<string, unknown>;
      assert.equal(body.setup_code, expected);
      assert.equal("setup_code" in body, expected !== undefined);
      assert.notEqual(transport.calls.find((call) => call.path === "/api/enrollments")?.headers?.["idempotency-key"], "enroll-setup-code-force");
      await rm(path.dirname(configPath), { recursive: true, force: true });
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("agent enroll sends data_region only when --data-region is given and refuses an unknown region before the network", async () => {
  for (const region of ["us", "ca", "eu", "apac"]) {
    const transport = memoryBackend();
    const result = await withRuntime([...ENROLL_BY_EMAIL, "--data-region", region], transport);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal((transport.calls.find((call) => call.path === "/api/enrollments")?.body as { data_region?: string }).data_region, region);
    await rm(result.configDir, { recursive: true, force: true });
  }
  const plain = memoryBackend();
  const sent = await withRuntime(ENROLL_BY_EMAIL, plain);
  assert.equal("data_region" in (plain.calls.find((call) => call.path === "/api/enrollments")?.body as object), false);
  await rm(sent.configDir, { recursive: true, force: true });
  const unknown = memoryBackend();
  const refused = await withRuntime([...ENROLL_BY_EMAIL, "--data-region", "mars"], unknown);
  assert.equal(refused.code, ExitCode.Usage, refused.stdout);
  assert.equal(unknown.calls.length, 0);
  await rm(refused.configDir, { recursive: true, force: true });
});

test("an interrupted enrollment replays its data region; a pending one refuses a changed or added region and --force replaces it", async () => {
  for (const resume of [["--json", "agent", "enroll"], [...ENROLL_BY_EMAIL, "--data-region", "eu"]]) {
    const configDir = await testTemp("enroll-data-region-replay-");
    const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    const configPath = path.join(configDir, "screenrig", "config.json");
    const transport = backendLosingFirstEnrollment();
    try {
      const failed = await withRuntime([...ENROLL_BY_EMAIL, "--data-region", "eu"], transport, { fs: fsLike });
      assert.equal(failed.code, ExitCode.Network, failed.stdout);
      assert.equal((await readConfigFile(configPath, fsLike))?.enrollment?.data_region, "eu");
      const resumed = await withRuntime(resume, transport, { fs: fsLike });
      assert.equal(resumed.code, ExitCode.Success, `${resume.join(" ")}: ${resumed.stdout}`);
      const sent = transport.calls.filter((call) => call.path === "/api/enrollments");
      assert.equal(sent.length, 2);
      assert.equal(sent[1]?.headers?.["idempotency-key"], sent[0]?.headers?.["idempotency-key"]);
      assert.deepEqual(sent[1]?.body, sent[0]?.body);
      assert.equal((sent[1]?.body as { data_region?: string }).data_region, "eu");
      assert.equal((await readConfigFile(configPath, fsLike))?.enrollment, undefined);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
  for (const [started, supplied] of [[["--data-region", "eu"], "apac"], [[], "eu"]] as const) {
    const configDir = await testTemp("enroll-data-region-refused-");
    const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    const configPath = path.join(configDir, "screenrig", "config.json");
    const transport = backendLosingFirstEnrollment();
    try {
      assert.equal((await withRuntime([...ENROLL_BY_EMAIL, ...started], transport, { fs: fsLike })).code, ExitCode.Network);
      const pending = (await readConfigFile(configPath, fsLike))?.enrollment;
      const sentBefore = transport.calls.length;
      const refused = await withRuntime([...ENROLL_BY_EMAIL, "--data-region", supplied], transport, { fs: fsLike });
      assert.equal(refused.code, ExitCode.Config, refused.stdout);
      assert.match((JSON.parse(refused.stdout) as { error: { detail: string } }).error.detail, /different data region.*agent enroll --force/);
      assert.equal(transport.calls.length, sentBefore);
      assert.deepEqual((await readConfigFile(configPath, fsLike))?.enrollment, pending);
      const forced = await withRuntime(["--json", "agent", "enroll", "--force", "--email", "owner@example.com", "--organization", "Example organization", "--data-region", supplied], transport, { fs: fsLike });
      assert.equal(forced.code, ExitCode.Success, forced.stdout);
      assert.equal((transport.calls.filter((call) => call.path === "/api/enrollments").at(-1)?.body as { data_region?: string }).data_region, supplied);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }
});

test("agent enroll names the organization independently of its agent and reports the member invitation safely", async () => {
  const transport = memoryBackend();
  const result = await withRuntime(["--json", "agent", "enroll", "--email", " Owner@example.com ", "--organization", "Office Screens", "--name", "Office Codex"], transport);
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as { data: { status: string; connection_ready: boolean; agent: { id: string; name: string }; project: { id: string; name: string }; invitation: string } };
  assert.equal(envelope.data.status, "active");
  assert.equal(envelope.data.connection_ready, false);
  assert.equal(envelope.data.agent.id, TEST_AGENT.id);
  assert.deepEqual(envelope.data.project, { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Screens" });
  assert.equal(envelope.data.invitation, "emailed to the contact address");
  const enrollment = transport.calls.find((call) => call.path === "/api/enrollments");
  assert.deepEqual(enrollment?.body, {
    client_id: (enrollment?.body as { client_id: string }).client_id,
    credential_format: "oauth",
    email: "Owner@example.com",
    name: "Office Codex",
    organization: "Office Screens",
    agent_type: "cli",
    platform: `${process.platform}/${process.arch}`,
    version: CLI_VERSION,
  });
  assert.deepEqual(transport.calls.map((call) => call.path), [
    "/api/enrollments",
    "/api/project",
    "/api/agents/self",
  ]);
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|issuance|client_id|Owner@example\.com/);
  await rm(result.configDir, { recursive: true, force: true });
});

test("agent enroll rejects missing or malformed contact email before the network without echoing input", async () => {
  const missingTransport = new FakeTransport();
  const missing = await withRuntime(["--json", "agent", "enroll"], missingTransport);
  assert.equal(missing.code, ExitCode.Usage);
  assert.match(JSON.parse(missing.stdout).error.detail, /requires --email ADDRESS/i);
  assert.equal(missingTransport.calls.length, 0);

  const malformedAddress = "Private Person <private@example.com>";
  const malformedTransport = new FakeTransport();
  const malformed = await withRuntime(
    ["--json", "agent", "enroll", "--organization", "Example organization", "--email", malformedAddress],
    malformedTransport,
  );
  assert.equal(malformed.code, ExitCode.Usage);
  assert.doesNotMatch(malformed.stdout, /Private Person|private@example\.com/);
  assert.equal(malformedTransport.calls.length, 0);

  await rm(missing.configDir, { recursive: true, force: true });
  await rm(malformed.configDir, { recursive: true, force: true });
});

test("every authenticated command reports not_enrolled instead of enrolling", async () => {
  for (const argv of [
    ["--json", "project", "show"],
    ["--json", "invitations", "create", "--email", "guest@example.com"],
    ["--json", "screen", "list"],
    ["--json", "media", "list"],
    ["--json", "playlist", "list"],
    ["--json", "events", "list"],
    ["--json", "feedback", "list"],
  ]) {
    const transport = memoryBackend();
    const result = await withRuntime(argv, transport);
    assert.equal(result.code, ExitCode.Auth, argv.join(" "));
    const envelope = JSON.parse(result.stdout) as { ok: boolean; error: { code: string; next: { command: string } } };
    assert.equal(envelope.ok, false, argv.join(" "));
    assert.equal(envelope.error.code, "not_enrolled", argv.join(" "));
    assert.equal(envelope.error.next.command, "screenrig agent enroll --email ADDRESS --organization NAME", argv.join(" "));
    assert.equal(transport.calls.length, 0, argv.join(" "));
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("revoked agent history without a pending reconnect directs authenticated commands to enroll", async () => {
  const configDir = await testTemp("revoked-prefers-enroll-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    last_agent: {
      id: TEST_AGENT.id,
      name: TEST_AGENT.name,
      agent_type: TEST_AGENT.agent_type,
      capabilities: [...AGENT_CAPABILITIES],
      state: "revoked",
      revoked_at: "2026-09-21T00:00:00.000Z",
    },
  }, fsLike);
  const result = await withRuntime(["--json", "project", "show"], new FakeTransport(), { fs: fsLike });
  assert.equal(result.code, ExitCode.Auth, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    error: { code: string; next: { command: string; reason: string } };
  };
  assert.equal(envelope.error.code, "not_enrolled");
  assert.equal(envelope.error.next.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  assert.match(envelope.error.next.reason, /contact email/i);
  await rm(configDir, { recursive: true, force: true });
});

test("agent status never enrolls a missing installation", async () => {
  const transport = new FakeTransport();
  const status = await withRuntime(["--json", "agent", "status"], transport);
  assert.equal(status.code, 0, status.stdout);
  assert.equal(JSON.parse(status.stdout).data.status, "not_enrolled");
  assert.equal(JSON.parse(status.stdout).data.path, "first_run_enroll");
  assert.equal(transport.calls.length, 0);
  await rm(status.configDir, { recursive: true, force: true });
});

test("unsupported auth aliases do not make requests or enroll", async () => {
  const transport = new FakeTransport();
  for (const command of [[], ["status"], ["revoke", "--yes"]]) {
    const result = await withRuntime(["--json", "auth", ...command], transport);
    assert.equal(result.code, ExitCode.Usage, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, "usage_error");
    assert.equal(transport.calls.length, 0);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("agent status reports whether a persisted passkey can authorize another agent", async () => {
  const transport = new FakeTransport();
  const configDir = await testTemp("agent-status-ready-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    token: `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_status_${"S".repeat(43)}`,
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    agent_id: TEST_AGENT.id,
  }, fsLike);
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: true },
  }));
  const result = await withRuntime(["--json", "agent", "status"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).data.connection_ready, true);
  assert.deepEqual(transport.calls.map((call) => call.path), ["/api/agents/self"]);
  await rm(configDir, { recursive: true, force: true });
});

test("agent status reports granted capabilities and capability denials give replacement guidance", async () => {
  const transport = new FakeTransport().on("GET", "/api/agents/self", () => ({
    status: 200, headers: { "cache-control": "private, no-store" },
    body: { agent: { ...TEST_AGENT, capabilities: ["advertising"] }, connection_ready: true },
  }));
  const status = await withAuthenticatedRuntime(["agent", "status"], transport);
  assert.equal(status.code, ExitCode.Success, status.stdout);
  assert.deepEqual(JSON.parse(status.stdout).data.agent.capabilities, ["advertising"]);
  const human = await withAuthenticatedRuntime(["agent", "status", "--human"], transport);
  assert.match(human.stdout, /capabilities: advertising/);
  assert.doesNotMatch(human.stdout, /credit|metered/i, "human output prints no credit counter");
  assert.equal(JSON.parse(status.stdout).data.agent.metered_credits, 0, "JSON passes the member through");
  transport.on("GET", "/api/screens", () => ({
    status: 403, headers: { "content-type": "application/problem+json" },
    body: { code: "forbidden", title: "Forbidden", status: 403, detail: "This agent credential lacks the screens capability." },
  }));
  const denied = await withAuthenticatedRuntime(["screen", "list"], transport);
  assert.equal(denied.code, ExitCode.Auth, denied.stdout);
  const problem = JSON.parse(denied.stdout).error;
  assert.equal(problem.code, "forbidden");
  assert.equal(problem.detail, "This agent credential lacks the screens capability.");
  assert.equal(problem.next.command, "screenrig login");
  assert.match(problem.next.reason, /grant screens/);
  for (const result of [status, human, denied]) await rm(result.configDir, { recursive: true, force: true });
});

test("agent disconnect locally cleans an unauthorized credential without retrying revoke", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 401,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/unauthorized",
      title: "Authentication is required",
      status: 401,
      detail: "A valid agent credential is required.",
      code: "unauthorized",
    },
  }));
  const configDir = await testTemp("agent-disconnect-unauthorized-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  await writeConfigAtomic(configPath, {
    api_url: "https://api.screenrig.ai",
    token: `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_rejected_${"R".repeat(43)}`,
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    agent_id: TEST_AGENT.id,
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(JSON.parse(result.stdout).data.status, "disconnected");
  assert.equal(JSON.parse(result.stdout).data.local_credential_removed, true);
  assert.equal(JSON.parse(result.stdout).data.credential_accepted, false);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0]?.path, "/api/agents/self");
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|project_id|token/i);
  const local = await readConfigFile(configPath, fsLike);
  assert.equal(local?.token, undefined);
  assert.equal(local?.project_id, undefined);
  assert.equal(local?.agent_id, undefined);
  const status = await withRuntime(["--json", "agent", "status"], new FakeTransport(), { fs: fsLike });
  assert.deepEqual(JSON.parse(status.stdout).data, {
    status: "not_enrolled",
    path: "first_run_enroll",
  });
  await rm(configDir, { recursive: true, force: true });
});

test("agent status names disconnect --yes when the stored credential is rejected", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 401,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/unauthorized",
      title: "Authentication is required",
      status: 401,
      detail: "A valid agent credential is required.",
      code: "unauthorized",
    },
  }));
  const configDir = await testTemp("agent-status-unauthorized-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    token: `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_rejected_${"S".repeat(43)}`,
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "status"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const data = JSON.parse(result.stdout).data as {
    status: string;
    credential_accepted: boolean;
    local_cleanup_required: boolean;
    next: { command: string };
  };
  assert.equal(data.status, "disconnected");
  assert.equal(data.credential_accepted, false);
  assert.equal(data.local_cleanup_required, true);
  assert.equal(data.next.command, "screenrig agent disconnect --yes");
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|token/i);
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect revokes only this installation and preserves safe disconnected status", async () => {
  const transport = new FakeTransport();
  const active = { ...TEST_AGENT, name: "Office Codex" };
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: active, connection_ready: true },
  }));
  transport.on("POST", "/api/agents/self/disconnect", (req) => {
    assert.equal(req.body, undefined);
    return { status: 204, headers: { "cache-control": "private, no-store" }, body: undefined };
  });
  const configDir = await testTemp("agent-disconnect-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    token: `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_disconnect_${"D".repeat(43)}`,
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    agent_id: active.id,
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).data, {
    status: "disconnected",
    local_credential_removed: true,
    project_preserved: true,
    screens_preserved: true,
    other_agents_preserved: true,
  });
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|project_id|token/i);
  const local = await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike);
  assert.equal(local?.token, undefined);
  assert.equal(local?.project_id, undefined);
  assert.equal(local?.last_agent?.id, active.id);
  const status = await withRuntime(["--json", "agent", "status"], new FakeTransport(), { fs: fsLike });
  assert.equal(JSON.parse(status.stdout).data.status, "disconnected");
  assert.equal(JSON.parse(status.stdout).data.path, "first_run_enroll");
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect keeps the credential on lockout risk and names the explicit override", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: false },
  }));
  transport.on("POST", "/api/agents/self/disconnect", () => ({
    status: 409,
    headers: { "content-type": "application/problem+json" },
    body: {
      status: 409,
      code: "agent_lockout_risk",
      title: "Agent lockout risk",
      detail: "Disconnecting the last active agent requires explicit override.",
    },
  }));
  const configDir = await testTemp("agent-lockout-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const token = `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_lockout_${"L".repeat(43)}`;
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    token,
    agent_id: TEST_AGENT.id,
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Conflict);
  assert.equal(JSON.parse(result.stdout).error.next.command, "screenrig agent disconnect --yes --allow-lockout");
  assert.equal((await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike))?.token, token);
  assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
  await rm(configDir, { recursive: true, force: true });
});

test("existing credential skips enrollment and directly runs the original command", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("existing-command-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const result = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(transport.calls.some((call) => call.path === "/api/enrollments"), false);
  assert.equal(transport.calls[0]?.path, "/api/screens");
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect requires explicit confirmation and never auto-enrolls", async () => {
  const transport = new FakeTransport();
  const configDir = await testTemp("revoke-confirm-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const original = { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_current_private_secret" };
  await writeConfigAtomic(configPath, original, fsLike);

  let result = await withRuntime(["--json", "agent", "disconnect"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Usage);
  assert.match((JSON.parse(result.stdout) as { error: { detail: string } }).error.detail, /requires --yes/);
  assert.deepEqual(await readConfigFile(configPath, fsLike), original);
  assert.equal(transport.calls.length, 0);

  await rm(configPath, { force: true });
  result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Usage);
  assert.match((JSON.parse(result.stdout) as { error: { detail: string } }).error.detail, /No stored ScreenRig agent credential/);
  assert.equal(transport.calls.length, 0);
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect confirms server success before atomically removing all local credential state", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: true },
  }));
  transport.on("POST", "/api/agents/self/disconnect", () => ({
    status: 204,
    headers: { "cache-control": "private, no-store", "x-request-id": "req_revokeAAAAAAAAAAAAAAAA" },
    body: undefined,
  }));
  const configDir = await testTemp("revoke-success-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const token = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_current_private_secret";
  await writeConfigAtomic(configPath, {
    api_url: "https://api.screenrig.ai",
    token,
    project_id: "prj_current",
    enrollment: { client_id: `cli_${"a".repeat(43)}`, idempotency_key: "enrollment-retry-key" },
    screen_provision: { idempotency_key: "screen-provision-key", label: "Demo" },
    browser_setup: { idempotency_key: "browser-setup-key", code: "ABC234" },
  }, fsLike);

  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as { ok: true; data: Record<string, unknown>; warnings: Array<{ code: string }> };
  assert.deepEqual(envelope.data, {
    status: "disconnected",
    local_credential_removed: true,
    project_preserved: true,
    screens_preserved: true,
    other_agents_preserved: true,
  });
  assert.deepEqual(envelope.warnings, []);
  assert.doesNotMatch(result.stdout, /current_private_secret|prj_current|enrollment-retry-key|browser-setup-key/);
  assert.deepEqual(transport.calls.map((call) => call.path), ["/api/agents/self", "/api/agents/self/disconnect"]);
  assert.equal(transport.calls[1]?.headers?.authorization, `Bearer ${token}`);
  assert.equal(transport.calls[1]?.headers?.["idempotency-key"], undefined);
  const cleaned = await readConfigFile(configPath, fsLike);
  assert.equal(cleaned?.api_url, "https://api.screenrig.ai");
  assert.equal(cleaned?.token, undefined);
  assert.equal(cleaned?.last_agent?.id, TEST_AGENT.id);
  if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect retains local state on a server failure and gives a safe retry", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: true },
  }));
  transport.on("POST", "/api/agents/self/disconnect", () => ({
    status: 503,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/dependency-unavailable",
      title: "Required dependency is unavailable",
      status: 503,
      detail: "Credential revocation is temporarily unavailable.",
      code: "dependency_unavailable",
    },
  }));
  const configDir = await testTemp("revoke-failure-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const original = {
    api_url: "https://api.screenrig.ai",
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_current_private_secret",
    project_id: "prj_current",
    browser_setup: { idempotency_key: "browser-setup-key", code: "ABC234" },
  };
  await writeConfigAtomic(configPath, original, fsLike);

  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Server);
  const envelope = JSON.parse(result.stdout) as { error: { code: string; next: { command: string; reason: string } } };
  assert.equal(envelope.error.code, "dependency_unavailable");
  assert.equal(envelope.error.next.command, "screenrig agent disconnect --yes");
  assert.match(envelope.error.next.reason, /Local credential state was retained/);
  assert.deepEqual(await readConfigFile(configPath, fsLike), original);
  assert.doesNotMatch(result.stdout, /current_private_secret|browser-setup-key/);
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect retries the exact revoked bearer after cleanup failure and completes local cleanup", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: true },
  }));
  transport.on("POST", "/api/agents/self/disconnect", () => ({
    status: 204,
    headers: { "cache-control": "private, no-store" },
    body: undefined,
  }));
  const configDir = await testTemp("revoke-cleanup-failure-");
  const configPath = path.join(configDir, "screenrig", "config.json");
  const realFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const original = {
    api_url: "https://api.screenrig.ai",
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_current_private_secret",
    project_id: "prj_current",
  };
  await writeConfigAtomic(configPath, original, realFs);
  const interruptedFs: ConfigFs = {
    ...realFs,
    rename: async (from, to) => {
      if (to === configPath) {
        throw new Error("simulated cleanup failure eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_current_private_secret");
      }
      await rename(from, to);
    },
  };

  const result = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: interruptedFs });
  assert.equal(result.code, ExitCode.Config);
  const envelope = JSON.parse(result.stdout) as { error: { detail: string; next: { command: string } } };
  assert.match(envelope.error.detail, /server disconnected.*atomic local cleanup failed/i);
  assert.equal(envelope.error.next.command, "screenrig agent disconnect --yes");
  assert.doesNotMatch(result.stdout, /current_private_secret/);
  assert.deepEqual(await readConfigFile(configPath, realFs), original);

  const retry = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: realFs });
  assert.equal(retry.code, 0, retry.stdout);
  assert.equal(transport.calls.length, 4);
  assert.equal(transport.calls[3]?.headers?.authorization, `Bearer ${original.token}`);
  const cleaned = await readConfigFile(configPath, realFs);
  assert.equal(cleaned?.token, undefined);
  assert.equal(cleaned?.last_agent?.id, TEST_AGENT.id);
  await rm(configDir, { recursive: true, force: true });
});

test("agent disconnect shares the last-agent guard and explicit allow-lockout override", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/agents/self", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { agent: TEST_AGENT, connection_ready: true },
  }));
  transport.on("POST", "/api/agents/self/disconnect", (req) => {
    if (req.body) {
      return { status: 204, headers: { "cache-control": "private, no-store" } as Record<string, string>, body: undefined };
    }
    return {
      status: 409,
      headers: { "content-type": "application/problem+json" } as Record<string, string>,
      body: { status: 409, code: "agent_lockout_risk", title: "Lockout risk", detail: "Last active agent." },
    };
  });
  const configDir = await testTemp("auth-revoke-lockout-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const token = `eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_auth_lockout_${"L".repeat(43)}`;
  await writeConfigAtomic(configPath, { api_url: "https://api.screenrig.ai", token, agent_id: TEST_AGENT.id }, fsLike);
  const guarded = await withRuntime(["--json", "agent", "disconnect", "--yes"], transport, { fs: fsLike });
  assert.equal(guarded.code, ExitCode.Conflict);
  assert.equal((JSON.parse(guarded.stdout) as { error: { next: { command: string } } }).error.next.command,
    "screenrig agent disconnect --yes --allow-lockout");
  assert.equal((await readConfigFile(configPath, fsLike))?.token, token);
  const override = await withRuntime(["--json", "agent", "disconnect", "--yes", "--allow-lockout"], transport, { fs: fsLike });
  assert.equal(override.code, 0, override.stdout);
  assert.deepEqual(transport.calls[3]?.body, { allow_last_agent: true });
  assert.equal((await readConfigFile(configPath, fsLike))?.token, undefined);
  await rm(configDir, { recursive: true, force: true });
});

test("screen pair normalizes safe lowercase input and reports canonical uppercase", async () => {
  const transport = memoryBackend();
  const result = await withAuthenticatedRuntime(["--human", "screen", "pair", "--context", "Test context.", "abc234", "--name", "Lobby"], transport);
  assert.equal(result.code, 0, result.stdout);
  assert.match(result.stdout, /Screen paired/);
  assert.match(result.stdout, /code: ABC234/);
  assert.deepEqual(transport.calls.at(-1)?.body, { code: "ABC234", label: "Lobby", context: "Test context." });
});

test("screen pair accepts the code as the Player groups it", async () => {
  for (const code of [["ABC 234"], ["ABC", "234"], ["abc-234"], [" abc\t234 "]]) {
    const transport = memoryBackend();
    const result = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", ...code], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { code: "ABC234", context: "Test context." });
  }
});

test("screen pair rejects ambiguous or malformed codes before claiming", async () => {
  const transport = memoryBackend();
  const result = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABCI01"], transport);
  assert.equal(result.code, ExitCode.Usage);
  assert.equal(transport.calls.some((call) => call.path === "/api/screens/pair"), false);
  assert.match(result.stdout, /23456789ABCDEFGHJKMNPQRSTUVWXYZ/);
});

function provisionTransport(publicUrl: string, provisioningUrl: string): FakeTransport {
  return new FakeTransport().on("POST", "/api/screens/provision", () => ({
    status: 201,
    headers: { "cache-control": "private, no-store" },
    body: {
      screen: { id: "scr_PROVISIONAAAAAAAAAAAAAA", public_id: "browser-provisioned-screen", state: "pairing_pending", revision: 1, manifest_revision: 1, content_access_generation: 1, online: false, created_at: "2026-08-15T17:00:00.000Z", updated_at: "2026-08-15T17:00:00.000Z" },
      public_url: publicUrl,
      provisioning_url: provisioningUrl,
      expires_at: "2026-08-15T17:10:00.000Z",
    },
  }));
}

test("screen provision --print-url accepts the backend's /s/ Player path", async () => {
  const secret = "P".repeat(43);
  const transport = provisionTransport("https://play.screenrig.ai/s/browser-provisioned-screen", `https://play.screenrig.ai/s/browser-provisioned-screen#provision=${secret}`);
  const result = await withAuthenticatedRuntime(["--json", "screen", "provision", "--print-url"], transport);
  try {
    assert.equal(result.code, 0, result.stdout);
    const data = JSON.parse(result.stdout).data;
    assert.equal(data.screen_id, "scr_PROVISIONAAAAAAAAAAAAAA");
    assert.equal(data.provisioning_url, `https://play.screenrig.ai/s/browser-provisioned-screen#provision=${secret}`);
  } finally {
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("screen provision reports the created screen and withholds an unsafe URL instead of a usage error", async () => {
  const secret = "P".repeat(43);
  const transport = provisionTransport("https://play.screenrig.ai/s/browser-provisioned-screen", `https://elsewhere.example/s/browser-provisioned-screen#provision=${secret}`);
  const result = await withAuthenticatedRuntime(["--json", "screen", "provision", "--print-url"], transport);
  try {
    assert.equal(result.code, 0, result.stdout);
    const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown>; warnings: Array<{ code: string }> };
    assert.equal(envelope.data.screen_id, "scr_PROVISIONAAAAAAAAAAAAAA");
    assert.equal(envelope.data.provisioning_url, undefined);
    assert.match(String(envelope.data.url_withheld), /same Player page/);
    assert.equal(envelope.warnings[0]?.code, "provisioning_url_withheld");
    assert.doesNotMatch(result.stdout, new RegExp(secret));
  } finally {
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("browser setup on a custom origin accepts that origin's Player /s/ URL and reports the claimed screen", async () => {
  const configDir = await testTemp("custom-setup-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), { api_url: "https://api.example.test" }, fsLike);
  const claim = (publicUrl: string) => new FakeTransport().on("POST", "/api/project/browser-links/claim", () => ({
    status: 201,
    headers: { "cache-control": "private, no-store" },
    body: { session_id: "blink_AAAAAAAAAAAAAAAAAAAAAAAA", status: "claimed", screen: { id: "scr_BROWSERLINKAAAAAAAAAAAAA", public_id: "browser-link-screen", state: "pairing_pending", public_url: publicUrl } },
  }));
  try {
    const ok = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], claim("https://play.example.test/s/browser-link-screen"), { fs: fsLike });
    assert.equal(ok.code, 0, ok.stdout);
    assert.equal(JSON.parse(ok.stdout).data.player_public_url, "https://play.example.test/s/browser-link-screen");
    const odd = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC235"], claim("https://play.screenrig.ai/s/browser-link-screen"), { fs: fsLike });
    assert.equal(odd.code, 0, odd.stdout);
    const envelope = JSON.parse(odd.stdout) as { data: Record<string, unknown>; warnings: Array<{ code: string }> };
    assert.equal(envelope.data.screen_id, "scr_BROWSERLINKAAAAAAAAAAAAA");
    assert.equal(envelope.data.player_public_url, undefined);
    assert.equal(envelope.warnings[0]?.code, "player_url_withheld");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen provision rejects conflicting delivery modes", async () => {
  for (const argv of [
    ["--json", "screen", "provision", "--open", "--print-url"],
  ]) {
    const transport = memoryBackend();
    const result = await withAuthenticatedRuntime(argv, transport);
    assert.equal(result.code, ExitCode.Usage);
    assert.equal(transport.calls.some((call) => call.path === "/api/screens/provision"), false);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("screen provision --open launches by argv and returns only safe fields", async () => {
  const transport = memoryBackend();
  const opened: string[] = [];
  const result = await withAuthenticatedRuntime(
    ["--json", "screen", "provision", "--open", "--name", "Demo"],
    transport,
    { openUrl: async (url) => { opened.push(url); return true; } },
  );
  assert.equal(result.code, 0, result.stdout);
  assert.match(opened[0] ?? "", /#provision=[A-Za-z0-9_-]{43}$/);
  const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown> };
  assert.deepEqual(Object.keys(envelope.data).sort(), ["expires_at", "opened", "public_url", "screen_id"]);
  assert.equal(envelope.data.opened, true);
  assert.ok(!result.stdout.includes("#provision="));
  assert.ok(!result.stdout.includes("P".repeat(43)));
  const provision = transport.calls.find((call) => call.path === "/api/screens/provision");
  assert.equal(provision?.headers?.["idempotency-key"]?.length !== 0, true);
  assert.deepEqual(provision?.body, { label: "Demo" });
  const configPath = path.join(result.configDir, "screenrig", "config.json");
  assert.equal((await readConfigFile(configPath, { mkdir, open, rename, rm, chmod, stat, homedir: () => result.configDir, settings: { XDG_CONFIG_HOME: result.configDir } }))?.screen_provision, undefined);
  await rm(result.configDir, { recursive: true, force: true });
});

test("screen provision --print-url explicitly returns the one-time URL without opening it", async () => {
  const transport = memoryBackend();
  let opens = 0;
  const result = await withAuthenticatedRuntime(
    ["--json", "screen", "provision", "--print-url"],
    transport,
    { openUrl: async () => { opens += 1; return true; } },
  );
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as { data: { provisioning_url: string; public_url: string } };
  assert.match(envelope.data.provisioning_url, /#provision=[A-Za-z0-9_-]{43}$/);
  assert.equal(new URL(envelope.data.public_url).hash, "");
  assert.equal(opens, 0);
  await rm(result.configDir, { recursive: true, force: true });
});

test("failed browser launch retains only the exact retry key and label", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("provision-retry-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const argv = ["--json", "screen", "provision", "--open", "--name", "Retry demo"];
  const first = await withAuthenticatedRuntime(argv, transport, { fs: fsLike, openUrl: async () => false });
  const second = await withAuthenticatedRuntime(argv, transport, { fs: fsLike, openUrl: async () => false });
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  const calls = transport.calls.filter((call) => call.path === "/api/screens/provision");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.headers?.["idempotency-key"], calls[1]?.headers?.["idempotency-key"]);
  assert.deepEqual((await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike))?.screen_provision, {
    idempotency_key: calls[0]?.headers?.["idempotency-key"],
    label: "Retry demo",
  });
  const persisted = JSON.stringify(await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike));
  assert.ok(!persisted.includes("#provision="));
  assert.ok(!persisted.includes("P".repeat(43)));
  await rm(configDir, { recursive: true, force: true });
});

test("an enrolled agent completes browser setup with safe fragment-free output", async () => {
  const transport = memoryBackend();
  const result = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "abc-234"], transport);
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown> };
  assert.deepEqual(envelope.data, {
    code: "ABC-234",
    status: "claimed",
    screen_id: "scr_BROWSERLINKAAAAAAAAAAAAA",
    player_public_url: "https://play.screenrig.ai/player/s/browser-link-screen",
  });
  assert.deepEqual(transport.calls.map((call) => `${call.method} ${call.path}`), [
    "POST /api/project/browser-links/claim",
  ]);
  const claim = transport.calls.at(-1);
  assert.deepEqual(claim?.body, { code: "ABC234" });
  assert.ok(claim?.headers?.["idempotency-key"]);
  assert.doesNotMatch(result.stdout, /#provision=|provisioning_url|token|cookie|proof/i);
  const config = await readConfigFile(path.join(result.configDir, "screenrig", "config.json"), {
    mkdir, open, rename, rm, chmod, stat,
    homedir: () => result.configDir,
    settings: { XDG_CONFIG_HOME: result.configDir },
  });
  assert.equal(config?.browser_setup, undefined);
  await rm(result.configDir, { recursive: true, force: true });
});

test("browser setup --open opens only the public handoff URL by argv", async () => {
  const transport = memoryBackend();
  const opened: string[] = [];
  const result = await withAuthenticatedRuntime(
    ["--json", "browser", "setup", "--code", "ABC234", "--open"],
    transport,
    { openUrl: async (url) => { opened.push(url); return true; } },
  );
  assert.equal(result.code, 0, result.stdout);
  assert.deepEqual(opened, ["https://screenrig.ai/ABC-234"]);
  const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown> };
  assert.equal(envelope.data.opened, true);
  assert.equal(envelope.data.code, "ABC-234");
  assert.equal(envelope.data.player_public_url, "https://play.screenrig.ai/player/s/browser-link-screen");
  assert.doesNotMatch(JSON.stringify({ opened, envelope }), /#provision=|provisioning_url|token|cookie|proof/i);
  await rm(result.configDir, { recursive: true, force: true });
});

test("browser setup --open on a custom API origin opens its apex handoff", async () => {
  const transport = memoryBackend();
  const opened: string[] = [];
  const configDir = await testTemp("custom-handoff-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), { api_url: "https://api.example.test" }, fsLike);
  try {
    const result = await withAuthenticatedRuntime(
      ["--json", "browser", "setup", "--code", "ABC234", "--open"],
      transport,
      { fs: fsLike, openUrl: async (url) => { opened.push(url); return true; } },
    );
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(opened, ["https://example.test/ABC-234"]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a stored credential is never sent to another --api-url or SCREENRIG_API_URL origin", async () => {
  const configDir = await testTemp("credential-origin-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } as Record<string, string> };
  try {
    for (const [argv, env] of [
      [["--api-url", "http://127.0.0.1:18977"], {}],
      [["--api-url", "https://example.com"], {}],
      [[], { SCREENRIG_API_URL: "https://api.example.test" }],
    ] as const) {
      const transport = new FakeTransport();
      const result = await withAuthenticatedRuntime(["--json", "project", "show", ...argv], transport, { fs: { ...fsLike, settings: { ...fsLike.settings, ...env } } });
      assert.equal(result.code, ExitCode.Config, result.stdout);
      const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string } };
      assert.equal(envelope.error.code, "config_error");
      assert.match(envelope.error.detail, /issued for https:\/\/api\.screenrig\.ai; it is never sent to /);
      assert.equal(transport.calls.length, 0, "nothing reaches the other origin");
      assert.doesNotMatch(result.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
    }
    // The same origin with a trailing slash is the same origin.
    const same = await withAuthenticatedRuntime(["--json", "project", "show", "--api-url", "https://api.screenrig.ai/"], memoryBackend(), { fs: fsLike });
    assert.equal(same.code, 0, same.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a config without api_url binds its credential to the default origin", async () => {
  const configDir = await testTemp("credential-origin-default-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(configPath, JSON.stringify({ token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" }), { mode: 0o600 });
  const transport = new FakeTransport();
  try {
    const result = await withRuntime(["--json", "project", "show", "--api-url", "https://example.com"], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Config, result.stdout);
    assert.match(JSON.parse(result.stdout).error.detail, /issued for https:\/\/api\.screenrig\.ai; it is never sent to https:\/\/example\.com/);
    assert.equal(transport.calls.length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("plain http API URLs are refused except to this machine", async () => {
  for (const url of ["http://api.screenrig.ai", "http://192.0.2.10:8080"]) {
    const transport = new FakeTransport();
    const result = await withRuntime(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme", "--api-url", url], transport);
    try {
      assert.equal(result.code, ExitCode.Config, result.stdout);
      assert.match(JSON.parse(result.stdout).error.detail, /is not HTTPS/);
      assert.equal(transport.calls.length, 0);
    } finally {
      await rm(result.configDir, { recursive: true, force: true });
    }
  }
});

test("dashboard and dashboard open launch the public origin without authentication or network access", async () => {
  for (const args of [["dashboard"], ["dashboard", "open"]]) {
    const transport = new FakeTransport();
    const opened: string[] = [];
    const result = await withRuntime(["--json", ...args], transport, {
      openUrl: async (url) => { opened.push(url); return true; },
    });
    try {
      assert.equal(result.code, ExitCode.Success, result.stdout);
      assert.deepEqual(opened, ["https://screenrig.ai/dashboard/"]);
      assert.deepEqual(JSON.parse(result.stdout).data, { opened: true });
      assert.equal(transport.calls.length, 0);
      assert.equal(await readConfigFile(path.join(result.configDir, "screenrig", "config.json"), {
        mkdir, open, rename, rm, chmod, stat, homedir: () => result.configDir,
        settings: { XDG_CONFIG_HOME: result.configDir },
      }), undefined);
    } finally {
      await rm(result.configDir, { recursive: true, force: true });
    }
  }
});

test("dashboard open maps a custom API origin to its apex dashboard", async () => {
  const transport = new FakeTransport();
  const opened: string[] = [];
  const result = await withRuntime(["--json", "dashboard", "open", "--api-url", "https://api.example.test"], transport, {
    openUrl: async (url) => { opened.push(url); return true; },
  });
  try {
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.deepEqual(opened, ["https://example.test/dashboard/"]);
    assert.equal(transport.calls.length, 0);
  } finally {
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("dashboard prints only the public origin when no browser can open", async () => {
  const transport = new FakeTransport();
  const result = await withRuntime(["--json", "dashboard"], transport, { openUrl: async () => false });
  try {
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).data, { opened: false, url: "https://screenrig.ai/dashboard/" });
    assert.equal(transport.calls.length, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /#|token|credential|expires_at/);
  } finally {
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("removed identity commands and dashboard credential switches fail before network access", async () => {
  for (const args of [
    ["account", "show"],
    ["account", "invite", "--email", "guest@example.com"],
    ["account", "recover", "--email", "owner@example.com"],
    ["ads", "invites", "list"],
    ["dashboard", "--print-url"],
    ["agent", "enroll", "--organization", "Example organization", "--email", "owner@example.com", "--open-dashboard"],
  ]) {
    const transport = new FakeTransport();
    const result = await withRuntime(["--json", ...args], transport);
    assert.equal(result.code, ExitCode.Usage);
    assert.equal(transport.calls.length, 0);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

const BROWSER_CLAIM_SCREEN = {
  id: "scr_browser_link",
  public_id: "browser-link-screen",
  state: "pairing_pending" as const,
  public_url: "https://play.screenrig.ai/player/s/browser-link-screen",
};

function browserSetupClaimTransport(body: unknown): FakeTransport {
  const transport = new FakeTransport();
  transport.on("POST", "/api/enrollments", () => ({
    status: 201,
    headers: { "cache-control": "private, no-store" },
    body: {
      project: { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" },
      agent: TEST_AGENT,
      connection_ready: false,
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      issuance_id: "iss_AAAAAAAAAAAAAAAAAAAAAAAA",
      issuance_expires_at: "2026-08-14T17:10:00.000Z",
    },
  }));
  transport.on("GET", "/api/project", () => ({ status: 200, headers: {}, body: { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" } }));
  transport.on("POST", "/api/project/browser-links/claim", () => ({
    status: 201,
    headers: { "cache-control": "private, no-store" },
    body,
  }));
  return transport;
}

test("browser setup ignores extra claim and screen keys without echoing them", async () => {
  const secret = `https://play.screenrig.ai/player/s/browser-link-screen#provision=${"S".repeat(43)}`;
  const transport = browserSetupClaimTransport({
    session_id: "bls_fixture",
    status: "claimed",
    screen: {
      ...BROWSER_CLAIM_SCREEN,
      timezone: "America/Los_Angeles",
      observation: {
        observed_at: "2026-08-14T17:00:00.000Z",
        surfaces: [{ id: "primary", width: 1920, height: 1080, pixel_ratio: 1, presentation: "output" }],
      },
    },
    provisioning_url: secret,
  });
  const result = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], transport);
  assert.equal(result.code, 0, result.stdout);
  const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown> };
  assert.deepEqual(envelope.data, {
    code: "ABC-234",
    status: "claimed",
    screen_id: "scr_browser_link",
    player_public_url: "https://play.screenrig.ai/player/s/browser-link-screen",
  });
  assert.doesNotMatch(result.stdout, /#provision=|provisioning_url|SSSSSS|timezone|observation|America\/Los_Angeles/i);
  await rm(result.configDir, { recursive: true, force: true });
});

test("browser setup reports malformed claims as unexpected responses and withholds unsafe public URLs", async () => {
  const malformed: Array<{ name: string; body: Record<string, unknown> }> = [
    { name: "missing session_id", body: { status: "claimed", screen: BROWSER_CLAIM_SCREEN } },
    { name: "bad status", body: { session_id: "bls_fixture", status: "waiting", screen: BROWSER_CLAIM_SCREEN } },
    { name: "missing screen", body: { session_id: "bls_fixture", status: "claimed" } },
    { name: "missing screen id", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, id: "" } } },
    { name: "missing public_id", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_id: "" } } },
    { name: "bad screen state", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, state: "active" } } },
    { name: "missing public_url", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "" } } },
  ];
  for (const item of malformed) {
    const result = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], browserSetupClaimTransport(item.body));
    assert.equal(result.code, ExitCode.Unexpected, item.name);
    assert.equal(JSON.parse(result.stdout).error.code, "unexpected_response", item.name);
    await rm(result.configDir, { recursive: true, force: true });
  }
  const cases: Array<{ name: string; body: Record<string, unknown> }> = [
    { name: "hash in public_url", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "https://play.screenrig.ai/player/s/browser-link-screen#provision=SSS" } } },
    { name: "search in public_url", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "https://play.screenrig.ai/player/s/browser-link-screen?q=1" } } },
    { name: "userinfo in public_url", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "https://user:pass@play.screenrig.ai/player/s/browser-link-screen" } } },
    { name: "wrong origin", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "https://example.invalid/s/browser-link-screen" } } },
    { name: "pathname mismatch", body: { session_id: "bls_fixture", status: "claimed", screen: { ...BROWSER_CLAIM_SCREEN, public_url: "https://play.screenrig.ai/player/s/other-id" } } },
  ];
  for (const item of cases) {
    const result = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], browserSetupClaimTransport(item.body));
    assert.equal(result.code, ExitCode.Success, item.name);
    const envelope = JSON.parse(result.stdout) as { data: Record<string, unknown>; warnings: Array<{ code: string }> };
    assert.equal(envelope.data.player_public_url, undefined, item.name);
    assert.equal(envelope.warnings[0]?.code, "player_url_withheld", item.name);
    assert.doesNotMatch(result.stdout, /#provision=|user:pass|token|cookie|proof/i, item.name);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

for (const refusal of [
  { status: 404, code: "handoff_code_invalid" },
  { status: 410, code: "handoff_code_expired" },
]) {
  for (const nested of [false, true]) {
    test(`browser setup releases ${refusal.code} (${nested ? "nested" : "flat"}) retries for a replacement code`, async () => {
      const configDir = await testTemp("browser-claim-refusal-");
      const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
      const configPath = path.join(configDir, "screenrig", "config.json");
      try {
        await withAuthenticatedRuntime(["--json", "version"], new FakeTransport(), { fs: fsLike });
        const original = (await readConfigFile(configPath, fsLike))!;
        const pending = { code: "ABC234", idempotency_key: "pending-browser-claim" };
        const otherProject = { browser_setup: { code: "GHT789", idempotency_key: "other-browser-claim" } };
        const provision = { idempotency_key: "pending-provision", label: "Other screen" };
        await writeConfigAtomic(configPath, {
          ...original,
          browser_setup: pending,
          screen_provision: provision,
          projects: {
            [original.project_id!]: { browser_setup: pending, screen_provision: provision },
            prj_other: otherProject,
          },
        }, fsLike);
        let calls = 0;
        const transport = new FakeTransport().on("POST", "/api/project/browser-links/claim", (): TransportResponse => {
          if (calls++ === 0) {
            const problem = { ...refusal, title: "Browser setup refused", detail: "Use a fresh setup code." };
            return {
              status: refusal.status,
              headers: { "content-type": "application/problem+json" },
              body: nested ? { errors: [problem] } : problem,
            };
          }
          return {
            status: 201,
            headers: { "cache-control": "private, no-store" },
            body: { session_id: "bls_replacement", status: "claimed", screen: BROWSER_CLAIM_SCREEN },
          };
        });
        const rejected = await withRuntime(["--json", "browser", "setup", "--code", "ABC234"], transport, { fs: fsLike });
        assert.notEqual(rejected.code, ExitCode.Success);
        assert.equal(JSON.parse(rejected.stdout).error.code, refusal.code);
        assert.equal(JSON.parse(rejected.stdout).error.status, refusal.status);
        const cleared = (await readConfigFile(configPath, fsLike))!;
        assert.equal(cleared.browser_setup, undefined);
        assert.equal(cleared.projects?.[original.project_id!]?.browser_setup, undefined);
        assert.deepEqual(cleared.projects?.prj_other, otherProject);
        assert.deepEqual(cleared.screen_provision, provision);
        assert.deepEqual(cleared.projects?.[original.project_id!]?.screen_provision, provision);
        assert.equal(cleared.token, original.token);
        assert.equal(cleared.project_id, original.project_id);

        const replacement = await withRuntime([
          "--json", "browser", "setup", "--code", "DEF567", "--idempotency-key", "replacement-browser-claim",
        ], transport, { fs: fsLike });
        assert.equal(replacement.code, ExitCode.Success, replacement.stdout);
        assert.deepEqual(transport.calls.map(call => call.body), [{ code: "ABC234" }, { code: "DEF567" }]);
        assert.deepEqual(transport.calls.map(call => call.headers?.["idempotency-key"]), [pending.idempotency_key, "replacement-browser-claim"]);
        const completed = (await readConfigFile(configPath, fsLike))!;
        assert.equal(completed.browser_setup, undefined);
        assert.equal(completed.projects?.[original.project_id!]?.browser_setup, undefined);
        assert.deepEqual(completed.projects?.prj_other, otherProject);
      } finally {
        await rm(configDir, { recursive: true, force: true });
      }
    });
  }
}

const browserClaimFailures: Array<{ name: string; response?: TransportResponse; error?: CliError }> = [
  { name: "transport failure", error: networkError("connection reset by peer") },
  { name: "transport timeout", error: timeoutError("claim timed out") },
  ...[
    { status: 408, code: "request_timeout" },
    { status: 503, code: "dependency_unavailable" },
    { status: 429, code: "handoff_session_rate_limited" },
    { status: 404, code: "not_found" },
    { status: 500, code: "handoff_code_invalid" },
    { status: 404, code: "handoff_code_expired" },
  ].map(problem => ({
    name: `${problem.status} ${problem.code}`,
    response: {
      status: problem.status,
      headers: { "content-type": "application/problem+json" },
      body: { errors: [{ ...problem, title: "Claim failed", detail: "Retry the same claim." }] },
    },
  })),
  {
    name: "malformed success",
    response: { status: 201, headers: { "cache-control": "private, no-store" }, body: { status: "claimed" } },
  },
];

for (const failure of browserClaimFailures) {
  test(`browser setup retains its exact retry after ${failure.name}`, async () => {
    const configDir = await testTemp("browser-claim-uncertain-");
    const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
    const configPath = path.join(configDir, "screenrig", "config.json");
    const transport = new FakeTransport().on("POST", "/api/project/browser-links/claim", () => {
      if (failure.error) throw failure.error;
      return failure.response!;
    });
    try {
      const first = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], transport, { fs: fsLike });
      assert.notEqual(first.code, ExitCode.Success);
      const pending = (await readConfigFile(configPath, fsLike))?.browser_setup;
      assert.deepEqual(pending, { code: "ABC234", idempotency_key: transport.calls[0]?.headers?.["idempotency-key"] });
      for (const args of [["--code", "DEF567"], ["--code", "ABC234", "--idempotency-key", "another-browser-claim"]]) {
        const blocked = await withRuntime(["--json", "browser", "setup", ...args], transport, { fs: fsLike });
        assert.equal(blocked.code, ExitCode.Usage);
        assert.equal(transport.calls.length, 1, "a different code or key must be blocked locally");
      }
      const replay = await withRuntime(["--json", "browser", "setup", "--code", "ABC-234"], transport, { fs: fsLike });
      assert.equal(replay.code, first.code);
      assert.equal(transport.calls.length, 2);
      assert.equal(transport.calls[1]?.headers?.["idempotency-key"], pending?.idempotency_key);
      assert.deepEqual((await readConfigFile(configPath, fsLike))?.browser_setup, pending);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });
}

test("browser setup rejects malformed codes before claim and keeps exact ambiguous retry state", async () => {
  const invalid = await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC10I"], memoryBackend());
  assert.equal(invalid.code, ExitCode.Usage);
  await rm(invalid.configDir, { recursive: true, force: true });

  const transport = new FakeTransport();
  transport.on("POST", "/api/enrollments", () => ({
    status: 201,
    headers: { "cache-control": "private, no-store" },
    body: {
      project: { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" },
      agent: TEST_AGENT,
      connection_ready: false,
      token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      issuance_id: "iss_AAAAAAAAAAAAAAAAAAAAAAAA",
      issuance_expires_at: "2026-08-14T17:10:00.000Z",
    },
  }));
  transport.on("GET", "/api/project", () => ({ status: 200, headers: {}, body: { id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" } }));
  transport.on("POST", "/api/project/browser-links/claim", () => ({
    status: 503,
    headers: { "content-type": "application/problem+json" },
    body: { status: 503, code: "dependency_unavailable", title: "Unavailable", detail: "Retry." },
  }));
  const configDir = await testTemp("browser-claim-retry-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC234"], transport, { fs: fsLike });
  await withAuthenticatedRuntime(["--json", "browser", "setup", "--code", "ABC-234"], transport, { fs: fsLike });
  const claims = transport.calls.filter((call) => call.path === "/api/project/browser-links/claim");
  assert.equal(claims.length, 2);
  assert.equal(claims[0]?.headers?.["idempotency-key"], claims[1]?.headers?.["idempotency-key"]);
  assert.deepEqual((await readConfigFile(path.join(configDir, "screenrig", "config.json"), fsLike))?.browser_setup, {
    idempotency_key: claims[0]?.headers?.["idempotency-key"],
    code: "ABC234",
  });
  await rm(configDir, { recursive: true, force: true });
});

test("expired enrollment replay surfaces 410 and reuses the persisted identity without pairing", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/enrollments", () => ({
    status: 410,
    headers: { "content-type": "application/problem+json" },
    body: {
      status: 410,
      code: "credential_issuance_expired",
      title: "Credential issuance expired",
      detail: "The exact enrollment delivery window expired.",
    },
  }));
  const configDir = await testTemp("expired-enrollment-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const retryState = {
    client_id: `cli_${"E".repeat(43)}`,
    idempotency_key: "enroll-expired-exact-retry",
    credential_format: "oauth" as const,
    email: "owner@example.com",
  };
  await writeConfigAtomic(configPath, {
    api_url: "https://api.screenrig.ai",
    enrollment: retryState,
  }, fsLike);
  const result = await withRuntime(["--json", "agent", "enroll"], transport, { fs: fsLike });
  assert.notEqual(result.code, 0);
  assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, "credential_issuance_expired");
  assert.deepEqual(transport.calls.map((call) => call.path), ["/api/enrollments"]);
  assert.equal(transport.calls[0]?.headers?.["idempotency-key"], retryState.idempotency_key);
  assert.deepEqual(transport.calls[0]?.body, {
    client_id: retryState.client_id,
    credential_format: "oauth",
    email: retryState.email,
    agent_type: "cli",
    platform: `${process.platform}/${process.arch}`,
    version: CLI_VERSION,
  });
  assert.deepEqual((await readConfigFile(configPath, fsLike))?.enrollment, retryState);
  await rm(configDir, { recursive: true, force: true });
});

test("refuses group-readable config unless repairing", { skip: process.platform === "win32" }, async () => {
  const configDir = await testTemp("insecure-");
  const cfgPath = path.join(configDir, "screenrig", "config.json");
  await mkdir(path.dirname(cfgPath), { recursive: true });
  await writeFile(cfgPath, JSON.stringify({ api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_abc_def" }), { mode: 0o644 });
  await chmod(cfgPath, 0o644);
  const transport = memoryBackend();
  const { code, stdout } = await withRuntime(["--json", "project", "show"], transport, {
    fs: {
      mkdir,
      open,
      rename,
      rm,
      chmod,
      stat,
      homedir: () => configDir,
      settings: { XDG_CONFIG_HOME: configDir },
    },
  });
  assert.equal(code, ExitCode.Config);
  const envelope = JSON.parse(stdout) as { ok: boolean; error: { code: string } };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "config_error");
  await rm(configDir, { recursive: true, force: true });
});

test("normalizes RFC 9457 problems and maps exit codes", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/project", () => ({
    status: 412,
    headers: { "x-request-id": "req_AAAAAAAAAAAAAAAAAAAAAAAA" },
    body: {
      type: "https://screenrig.ai/problems/revision-conflict",
      title: "Resource revision does not match",
      status: 412,
      detail: "Playlist changed after revision 7 was read.",
      code: "revision_conflict",
      request_id: "req_AAAAAAAAAAAAAAAAAAAAAAAA",
      current_revision: 8,
      next: {
        command: "screenrig playlist show pl_01 --json",
        reason: "Fetch revision 8, reapply the intended edit, and retry.",
      },
    },
  }));
  const configDir = await testTemp("prob-");
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } },
  );
  const { code, stdout } = await withRuntime(["--json", "project", "show"], transport, {
    fs: { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } },
  });
  assert.equal(code, ExitCode.Precondition);
  const envelope = JSON.parse(stdout) as { ok: false; error: { code: string; next: { command: string } } };
  assert.equal(envelope.error.code, "revision_conflict");
  assert.equal(envelope.error.next.command, "screenrig playlist show pl_01 --json");
  await rm(configDir, { recursive: true, force: true });
});

test("operations wait polls until a terminal success", async () => {
  const transport = new FakeTransport();
  let calls = 0;
  transport.on("GET", "/api/operations/op_wait", () => {
    calls += 1;
    const state = calls === 1 ? "running" : "succeeded";
    const operation: Operation = {
      id: "op_wait",
      kind: "application.upload",
      state,
      created_at: "2026-08-14T17:00:00.000Z",
      updated_at: "2026-08-14T17:00:01.000Z",
    };
    return { status: 200, headers: {}, body: operation };
  });
  const configDir = await testTemp("op-");
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } },
  );
  const { code, stdout } = await withRuntime(["--json", "operations", "wait", "op_wait", "--poll-ms", "1"], transport, {
    fs: { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } },
  });
  assert.equal(code, 0);
  assert.ok(calls >= 2);
  const envelope = JSON.parse(stdout) as { ok: true; data: { state: string }; operation_id: string };
  assert.equal(envelope.data.state, "succeeded");
  await rm(configDir, { recursive: true, force: true });
});

test("events list sends after and limit when the user supplies them", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("ev-list-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );

  const limited = await withRuntime(
    ["--json", "events", "list", "--after", "ev1_0", "--limit", "25"],
    transport,
    { fs: fsLike },
  );
  assert.equal(limited.code, 0, limited.stdout);
  const limitedCall = transport.calls.find((call) => call.path === "/api/events");
  assert.equal(limitedCall?.query?.after, "ev1_0");
  assert.equal(limitedCall?.query?.limit, "25");

  const unscoped = await withRuntime(["--json", "events", "list"], transport, { fs: fsLike });
  assert.equal(unscoped.code, 0, unscoped.stdout);
  const emptyPage = JSON.parse(unscoped.stdout) as { ok: true; data: { items: unknown[] } };
  assert.deepEqual(emptyPage.data.items, []);
  const defaultCall = transport.calls.filter((call) => call.path === "/api/events").at(-1);
  assert.equal(defaultCall?.query?.after, undefined);
  assert.equal(defaultCall?.query?.limit, undefined);
  await rm(configDir, { recursive: true, force: true });
});

test("events list treats a null next_cursor as the end of history and surfaces the server's limit bound", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("ev-page-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    const last = await withRuntime(["--json", "events", "list"], transport, { fs: fsLike });
    assert.equal(last.code, ExitCode.Success, last.stdout);
    const page = JSON.parse(last.stdout) as { ok: true; data: { items: unknown[]; next_cursor: string | null } };
    assert.strictEqual(page.data.next_cursor, null, "null terminates paging and is not an error");

    const capped = await withRuntime(["--json", "events", "list", "--limit", "500"], transport, { fs: fsLike });
    assert.notEqual(capped.code, ExitCode.Success);
    const problem = JSON.parse(capped.stdout) as { ok: false; error: { code: string; status: number; errors: Array<{ field?: string }> } };
    assert.equal(problem.error.status, 400);
    assert.equal(problem.error.code, "invalid_request");
    assert.equal(problem.error.errors[0]?.field, "limit", "the server's field name must reach the envelope");
    const call = transport.calls.filter((item) => item.path === "/api/events").at(-1);
    assert.equal(call?.query?.limit, "500", "the CLI must not cap --limit locally");

    const missing = await withRuntime(["--json", "events", "list", "--limit"], transport, { fs: fsLike });
    assert.equal(missing.code, ExitCode.Usage, missing.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("formatEventLine prints logfmt, never canned messages", () => {
  assert.equal(
    formatEventLine({
      cursor: "ev1_1",
      sequence: 1,
      type: "application.event",
      severity: "info",
      message: "cta.pressed",
      details: { extra: { nested: true }, count: 2, primitive_id: "weather", code: "cta.pressed" },
      at: "2026-08-14T17:00:00.000Z",
    }),
    "at=2026-08-14T17:00:00.000Z type=application.event severity=info code=cta.pressed primitive_id=weather count=2",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_2",
      sequence: 2,
      type: "runtime.reported",
      severity: "warning",
      message: "decoder.stalled",
      details: { code: "decoder.stalled" },
      at: "2026-08-14T17:00:01.000Z",
    }),
    "at=2026-08-14T17:00:01.000Z type=runtime.reported severity=warning code=decoder.stalled",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_3",
      sequence: 3,
      type: "project.created",
      severity: "info",
      message: "created",
      at: "2026-08-14T17:00:02.000Z",
    }),
    "at=2026-08-14T17:00:02.000Z type=project.created severity=info message=created",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_4",
      sequence: 4,
      type: "",
      severity: "info",
      message: "",
      at: "",
    }),
    undefined,
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_5",
      sequence: 5,
      type: "application.event",
      severity: "info",
      message: "",
      at: "2026-08-14T17:00:03.000Z",
    }),
    undefined,
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_6",
      sequence: 6,
      type: "runtime.reported",
      severity: "warning",
      message: "",
      at: "2026-08-14T17:00:04.000Z",
    }),
    undefined,
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_7",
      sequence: 7,
      type: "project.enrolled",
      severity: "info",
      message: "project.enrolled",
      at: "2026-08-14T17:00:05.000Z",
    }),
    "at=2026-08-14T17:00:05.000Z type=project.enrolled severity=info",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_8",
      sequence: 8,
      type: "application.event",
      severity: "info",
      message: "Doors open",
      resource: { type: "screen", id: "scr_1", revision: 3 },
      details: { code: "cta.pressed", primitive_id: "weather", note: 'said "hi"' },
      at: "2026-08-18T19:30:48.471Z",
    }),
    'at=2026-08-18T19:30:48.471Z type=application.event severity=info resource_type=screen resource_id=scr_1 code=cta.pressed primitive_id=weather note="said \\"hi\\"" message="Doors open"',
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_9",
      sequence: 9,
      type: "screen.screenshot_ready",
      severity: "info",
      message: "",
      resource: { type: "screen", id: "scr_1" },
      details: {
        capture_id: "shot_1",
        token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr",
        authorization: "Bearer secret",
        pixels: "data:image/webp;base64,AAAA",
      },
      at: "2026-08-14T17:00:06.000Z",
    }),
    "at=2026-08-14T17:00:06.000Z type=screen.screenshot_ready severity=info resource_type=screen resource_id=scr_1 capture_id=shot_1",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_10",
      sequence: 10,
      type: "application.event",
      severity: "info",
      message: "cta.pressed",
      details: { code: "cta.pressed", primitive_id: "weather" },
      at: "2026-08-14T17:00:07.000Z",
    }),
    "at=2026-08-14T17:00:07.000Z type=application.event severity=info code=cta.pressed primitive_id=weather",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_11",
      sequence: 11,
      type: "screen.screenshot_ready",
      severity: "info",
      message: "shot_1",
      resource: { type: "screen", id: "scr_1" },
      details: { capture_id: "shot_1" },
      at: "2026-08-14T17:00:08.000Z",
    }),
    "at=2026-08-14T17:00:08.000Z type=screen.screenshot_ready severity=info resource_type=screen resource_id=scr_1 capture_id=shot_1 message=shot_1",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_12",
      sequence: 12,
      type: "stream.cursor",
      severity: "info",
      message: "Stream cursor advanced",
      at: "2026-08-14T17:00:09.000Z",
    }),
    "at=2026-08-14T17:00:09.000Z type=stream.cursor severity=info",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_13",
      sequence: 13,
      type: "stream.resync_required",
      severity: "info",
      message: "Stream replay state is no longer retained",
      at: "2026-08-14T17:00:10.000Z",
    }),
    "at=2026-08-14T17:00:10.000Z type=stream.resync_required severity=info",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_14",
      sequence: 14,
      type: "runtime.reported",
      severity: "warning",
      message: "decoder.stalled",
      details: { code: "decoder.stalled" },
      at: "2026-08-14T17:00:11.000Z",
    }),
    "at=2026-08-14T17:00:11.000Z type=runtime.reported severity=warning code=decoder.stalled",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_15",
      sequence: 15,
      type: "screen.screenshot_requested",
      severity: "info",
      message: "",
      details: { capture_id: "shot_1" },
      at: "2026-08-14T17:00:12.000Z",
    }),
    "at=2026-08-14T17:00:12.000Z type=screen.screenshot_requested severity=info capture_id=shot_1",
  );
  assert.equal(
    formatEventLine({
      cursor: "ev1_16",
      sequence: 16,
      type: "application.event",
      severity: "info",
      message: "Doors open",
      details: {
        extra_token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_identifier_secret",
        object_key: "projects/acc/objects/obj",
        upload_url: "https://example.invalid/put?X-Amz-Signature=abc",
        completion_nonce: "nonce-value",
        signed_url: "https://example.invalid/get?signature=abc",
        access_token: "secret-material",
        cookie: "session=abc",
        password: "secret-material",
        secret: "secret-material",
        note: "use eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_identifier_secret now",
        header: "Bearer secret-material",
        preview: "data:image/webp;base64,AAAA",
        code: "cta.pressed",
      },
      at: "2026-08-14T17:00:13.000Z",
    }),
    "at=2026-08-14T17:00:13.000Z type=application.event severity=info code=cta.pressed message=\"Doors open\"",
  );
});

test("events list prints data or silence", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/events", () => ({
    status: 200,
    headers: { "x-request-id": "req_events" },
    body: {
      items: [
        {
          cursor: "ev1_1",
          sequence: 1,
          type: "application.event",
          severity: "info",
          message: "cta.pressed",
          details: { code: "cta.pressed", primitive_id: "weather" },
          at: "2026-08-14T17:00:00.000Z",
        },
        {
          cursor: "ev1_2",
          sequence: 2,
          type: "runtime.reported",
          severity: "warning",
          message: "decoder.stalled",
          details: { code: "decoder.stalled" },
          at: "2026-08-14T17:00:01.000Z",
        },
        {
          cursor: "ev1_3",
          sequence: 3,
          type: "",
          severity: "info",
          message: "",
          at: "",
        },
      ],
      next_cursor: "ev1_3",
    },
  }));
  const configDir = await testTemp("ev-list-human-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const printed = await withRuntime(["--human", "events", "list"], transport, { fs: fsLike });
  assert.equal(printed.code, 0, printed.stdout);
  assert.equal(
    printed.stdout,
    "organization: Example organization\nproject: Screens (prj_AAAAAAAAAAAAAAAAAAAAAAAA)\nat=2026-08-14T17:00:00.000Z type=application.event severity=info code=cta.pressed primitive_id=weather\nat=2026-08-14T17:00:01.000Z type=runtime.reported severity=warning code=decoder.stalled\n",
  );

  const emptyTransport = new FakeTransport();
  emptyTransport.on("GET", "/api/events", () => ({
    status: 200,
    headers: { "x-request-id": "req_events_empty" },
    body: { items: [], next_cursor: "" },
  }));
  const silent = await withRuntime(["--human", "events", "list"], emptyTransport, { fs: fsLike });
  assert.equal(silent.code, 0, silent.stdout);
  assert.equal(silent.stdout, "organization: Example organization\nproject: Screens (prj_AAAAAAAAAAAAAAAAAAAAAAAA)\n");
  await rm(configDir, { recursive: true, force: true });
});

test("events follow parses SSE frames from the transport stream", async () => {
  const transport = memoryBackend();
  transport.pushStream(
    "id: ev1_1\nevent: message\ndata: {\"cursor\":\"ev1_1\",\"type\":\"project.created\",\"severity\":\"info\",\"message\":\"created\",\"at\":\"2026-08-14T17:00:00.000Z\"}\n\n",
  );
  transport.pushStream(
    "id: ev1_2\nevent: message\ndata: {\"cursor\":\"ev1_2\",\"type\":\"screen.paired\",\"severity\":\"info\",\"message\":\"paired\",\"at\":\"2026-08-14T17:00:01.000Z\"}\n\n",
  );
  const configDir = await testTemp("ev-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout } = await withRuntime(
    ["--json", "events", "follow", "--after", "ev1_0", "--timeout", "50"],
    transport,
    { fs: fsLike },
  );
  assert.equal(code, 0);
  const lines = stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 2, stdout);
  const first = JSON.parse(lines[0] ?? "") as { ok: true; data: { type: string } };
  const second = JSON.parse(lines[1] ?? "") as { ok: true; data: { type: string } };
  assert.equal(first.data.type, "project.created");
  assert.equal(second.data.type, "screen.paired");
  assert.equal(transport.calls.at(-1)?.query?.after, "ev1_0");
  assert.equal(transport.calls.at(-1)?.query?.cursor, undefined);

  const human = await withRuntime(["--human", "events", "follow", "--timeout", "50"], transport, { fs: fsLike });
  assert.equal(human.code, 0, human.stdout);
  assert.equal(
    human.stdout,
    "organization: Example organization\nproject: Screens (prj_AAAAAAAAAAAAAAAAAAAAAAAA)\nat=2026-08-14T17:00:00.000Z type=project.created severity=info message=created\nat=2026-08-14T17:00:01.000Z type=screen.paired severity=info message=paired\n",
  );
  await rm(configDir, { recursive: true, force: true });
});

test("events follow writes a human line before the stream closes", async () => {
  const transport = memoryBackend();
  transport.pushStream(
    "id: ev1_1\nevent: message\ndata: {\"cursor\":\"ev1_1\",\"type\":\"project.created\",\"severity\":\"info\",\"message\":\"created\",\"at\":\"2026-08-14T17:00:00.000Z\"}\n\n",
  );
  const writes: string[] = [];
  let wroteBeforeClose = false;
  transport.afterStreamChunks = async (req) => {
    wroteBeforeClose = writes.some((chunk) => chunk.includes("project.created"));
    await new Promise<void>((resolve) => {
      if (req.signal?.aborted) {
        resolve();
        return;
      }
      req.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  const configDir = await testTemp("ev-live-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const stdout = new PassThrough();
  const origWrite = stdout.write.bind(stdout);
  stdout.write = ((chunk: unknown, encoding?: BufferEncoding | ((error?: Error | null) => void), cb?: (error?: Error | null) => void) => {
    writes.push(String(chunk));
    return origWrite(chunk as string | Buffer, encoding as BufferEncoding, cb);
  }) as typeof stdout.write;
  const code = await run({
    argv: ["--human", "events", "follow", "--timeout", "50"],
    settings: fsLike.settings,
    stdout,
    stderr: new PassThrough(),
    now: () => new Date("2026-08-14T17:00:00.000Z"),
    sleep: async () => undefined,
    homedir: fsLike.homedir,
    cwd: () => process.cwd(),
    fs: fsLike,
    transport,
  });
  assert.equal(code, 0);
  assert.equal(wroteBeforeClose, true, `stdout before abort: ${JSON.stringify(writes)}`);
  assert.equal(writes.join(""), "organization: Example organization\nproject: Screens (prj_AAAAAAAAAAAAAAAAAAAAAAAA)\nat=2026-08-14T17:00:00.000Z type=project.created severity=info message=created\n");
  await rm(configDir, { recursive: true, force: true });
});

test("events follow is silent when no events arrive", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("ev-empty-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const human = await withRuntime(["--human", "events", "follow", "--timeout", "50"], transport, { fs: fsLike });
  assert.equal(human.code, 0, human.stdout);
  assert.equal(human.stdout, "");
  const json = await withRuntime(["--json", "events", "follow", "--timeout", "50"], transport, { fs: fsLike });
  assert.equal(json.code, 0, json.stdout);
  const lines = json.stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 1, json.stdout);
  const envelope = JSON.parse(lines[0] ?? "") as { ok: true; data: { items: unknown[] } };
  assert.deepEqual(envelope.data.items, []);
  await rm(configDir, { recursive: true, force: true });
});

test("events --json omits tokens, pixels, authorization, and object keys", async () => {
  const leakedToken = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_evtAAAAAAAAAAAAAAAA_eventsecreeventsecreeventsecreeve";
  const leakedPixels = "data:image/webp;base64,QUFBQQ";
  const leakedAuth = "Bearer event-secret-material";
  const leakedObjectKey = "projects/acc/objects/obj_eventsecret";
  const event = {
    cursor: "ev1_9",
    sequence: 9,
    type: "screen.screenshot_ready",
    severity: "info",
    message: "shot_1",
    resource: { type: "screen", id: "scr_1" },
    details: {
      capture_id: "shot_1",
      token: leakedToken,
      authorization: leakedAuth,
      pixels: leakedPixels,
      object_key: leakedObjectKey,
      upload_url: "https://example.invalid/put?X-Amz-Signature=abc",
      completion_nonce: "nonce-event-secret",
    },
    at: "2026-08-14T17:00:06.000Z",
  };
  const transport = new FakeTransport();
  transport.on("GET", "/api/events", () => ({
    status: 200,
    headers: { "x-request-id": "req_events_json" },
    body: { items: [event], next_cursor: "ev1_9" },
  }));
  const configDir = await testTemp("ev-json-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const listed = await withRuntime(["--json", "events", "list"], transport, { fs: fsLike });
  assert.equal(listed.code, 0, listed.stdout);
  const listedEnvelope = JSON.parse(listed.stdout) as {
    ok: true;
    data: { items: Array<{ message: string; details: Record<string, unknown> }> };
  };
  assert.equal(listedEnvelope.data.items[0]?.message, "shot_1");
  assert.deepEqual(listedEnvelope.data.items[0]?.details, { capture_id: "shot_1" });
  assert.ok(!listed.stdout.includes(leakedToken));
  assert.ok(!listed.stdout.includes(leakedPixels));
  assert.ok(!listed.stdout.includes(leakedAuth));
  assert.ok(!listed.stdout.includes(leakedObjectKey));
  assert.ok(!listed.stdout.includes("X-Amz-Signature"));
  assert.ok(!listed.stdout.includes("nonce-event-secret"));

  const followTransport = memoryBackend();
  followTransport.pushStream(`id: ev1_9\nevent: message\ndata: ${JSON.stringify(event)}\n\n`);
  const followed = await withRuntime(["--json", "events", "follow", "--timeout", "50"], followTransport, { fs: fsLike });
  assert.equal(followed.code, 0, followed.stdout);
  const followLine = followed.stdout.split("\n").find((line) => line.length > 0) ?? "";
  const followEnvelope = JSON.parse(followLine) as { ok: true; data: { message: string; details: Record<string, unknown> } };
  assert.equal(followEnvelope.data.message, "shot_1");
  assert.deepEqual(followEnvelope.data.details, { capture_id: "shot_1" });
  assert.ok(!followed.stdout.includes(leakedToken));
  assert.ok(!followed.stdout.includes(leakedPixels));
  assert.ok(!followed.stdout.includes(leakedAuth));
  assert.ok(!followed.stdout.includes(leakedObjectKey));
  await rm(configDir, { recursive: true, force: true });
});

test("events follow prints scalar details and skips empty frames", async () => {
  const transport = memoryBackend();
  transport.pushStream(
    "id: ev1_1\nevent: message\ndata: {\"cursor\":\"ev1_1\",\"type\":\"application.event\",\"severity\":\"info\",\"message\":\"cta.pressed\",\"details\":{\"code\":\"cta.pressed\",\"primitive_id\":\"weather\"},\"at\":\"2026-08-14T17:00:00.000Z\"}\n\n",
  );
  transport.pushStream(
    "id: ev1_2\nevent: message\ndata: {\"cursor\":\"ev1_2\",\"type\":\"runtime.reported\",\"severity\":\"warning\",\"message\":\"decoder.stalled\",\"details\":{\"code\":\"decoder.stalled\"},\"at\":\"2026-08-14T17:00:01.000Z\"}\n\n",
  );
  transport.pushStream("id: ev1_3\nevent: message\ndata: not-json\n\n");
  transport.pushStream(
    "id: ev1_4\nevent: message\ndata: {\"cursor\":\"ev1_4\",\"type\":\"\",\"severity\":\"info\",\"message\":\"\",\"at\":\"\"}\n\n",
  );
  const configDir = await testTemp("ev-details-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout } = await withRuntime(["--human", "events", "follow", "--timeout", "50"], transport, { fs: fsLike });
  assert.equal(code, 0, stdout);
  assert.equal(
    stdout,
    "organization: Example organization\nproject: Screens (prj_AAAAAAAAAAAAAAAAAAAAAAAA)\nat=2026-08-14T17:00:00.000Z type=application.event severity=info code=cta.pressed primitive_id=weather\nat=2026-08-14T17:00:01.000Z type=runtime.reported severity=warning code=decoder.stalled\n",
  );
  await rm(configDir, { recursive: true, force: true });
});

function followEventFrame(id: string, type: string, at: string): string {
  return `id: ${id}\nevent: message\ndata: ${JSON.stringify({ cursor: id, type, severity: "info", message: type, at })}\n\n`;
}

test("events follow reconnects after the stream ends and prints both connections", async () => {
  const transport = memoryBackend();
  transport.queueStream({
    chunks: [followEventFrame("ev1_1", "project.created", "2026-08-14T17:00:00.000Z")],
  });
  transport.queueStream({
    chunks: [followEventFrame("ev1_2", "screen.paired", "2026-08-14T17:00:01.000Z")],
  });
  const configDir = await testTemp("ev-reconnect-done-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout, stderr } = await withRuntime(
    ["--json", "events", "follow", "--timeout", "50"],
    transport,
    { fs: fsLike },
  );
  assert.equal(code, 0, stdout);
  const lines = stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 2, stdout);
  const first = JSON.parse(lines[0] ?? "") as { ok: true; data: { type: string } };
  const second = JSON.parse(lines[1] ?? "") as { ok: true; data: { type: string } };
  assert.equal(first.data.type, "project.created");
  assert.equal(second.data.type, "screen.paired");
  assert.ok(transport.calls.length >= 2, `expected reconnect, calls=${transport.calls.length}`);
  assert.equal(stderr, "");
  assert.ok(!stdout.includes("reconnect"));
  await rm(configDir, { recursive: true, force: true });
});

test("events follow reconnects after a mid-stream network error", async () => {
  const transport = memoryBackend();
  transport.queueStream({
    chunks: [followEventFrame("ev1_1", "project.created", "2026-08-14T17:00:00.000Z")],
    error: networkError("socket hang up"),
  });
  transport.queueStream({
    chunks: [followEventFrame("ev1_2", "screen.paired", "2026-08-14T17:00:01.000Z")],
  });
  const configDir = await testTemp("ev-reconnect-net-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout, stderr } = await withRuntime(
    ["--json", "events", "follow", "--timeout", "50"],
    transport,
    { fs: fsLike },
  );
  assert.equal(code, 0, stdout);
  const lines = stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 2, stdout);
  const first = JSON.parse(lines[0] ?? "") as { ok: true; data: { type: string } };
  const second = JSON.parse(lines[1] ?? "") as { ok: true; data: { type: string } };
  assert.equal(first.data.type, "project.created");
  assert.equal(second.data.type, "screen.paired");
  assert.ok(!stderr.includes("secretsecret"));
  assert.ok(!stderr.includes("Bearer"));
  await rm(configDir, { recursive: true, force: true });
});

test("events follow resumes with after equal to the last SSE id", async () => {
  const transport = memoryBackend();
  transport.queueStream({
    chunks: [followEventFrame("ev1_1", "project.created", "2026-08-14T17:00:00.000Z")],
  });
  transport.queueStream({
    chunks: [followEventFrame("ev1_2", "screen.paired", "2026-08-14T17:00:01.000Z")],
  });
  const configDir = await testTemp("ev-reconnect-after-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout } = await withRuntime(
    ["--json", "events", "follow", "--after", "ev1_0", "--timeout", "50"],
    transport,
    { fs: fsLike },
  );
  assert.equal(code, 0, stdout);
  const streamCalls = transport.calls.filter((call) => call.path === "/stream/project");
  assert.ok(streamCalls.length >= 2, `expected reconnect, calls=${streamCalls.length}`);
  assert.equal(streamCalls[0]?.query?.after, "ev1_0");
  assert.equal(streamCalls[1]?.query?.after, "ev1_1");
  await rm(configDir, { recursive: true, force: true });
});

test("events follow does not retry a persistent 401", async () => {
  const transport = memoryBackend();
  transport.streamHandler = async () => {
    throw new CliError(makeProblem("unauthorized", "Unauthorized", 401, "Bearer is not valid."));
  };
  const configDir = await testTemp("ev-reconnect-401-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout, stderr } = await withRuntime(
    ["--json", "events", "follow", "--timeout", "50"],
    transport,
    { fs: fsLike },
  );
  assert.equal(code, ExitCode.Auth, stdout);
  const envelope = JSON.parse(stdout) as { ok: false; error: { code: string; status: number } };
  assert.equal(envelope.error.code, "unauthorized");
  assert.equal(envelope.error.status, 401);
  assert.equal(transport.calls.length, 1);
  assert.ok(!stdout.includes("secretsecret"));
  assert.ok(!stderr.includes("secretsecret"));
  await rm(configDir, { recursive: true, force: true });
});

test("follow releases the real reconnect timer and abort listeners when the stream closes", async () => {
  const { sleep } = processRuntime();
  const controller = new AbortController();
  const { signal } = controller;
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  await sleepWhileOpen(1, signal, sleep);
  assert.deepEqual(getEventListeners(signal, "abort"), []);
  const failure = new Error("sleep failed");
  await assert.rejects(sleepWhileOpen(1, signal, async () => { throw failure; }), (error) => error === failure);
  assert.deepEqual(getEventListeners(signal, "abort"), []);

  const before = timers();
  const waiting = sleepWhileOpen(1000, signal, sleep);
  assert.equal(timers(), before + 1, "the live retry keeps the process running");
  controller.abort();
  await waiting;
  assert.equal(timers(), before, "a cancelled retry must not delay process exit");
  assert.deepEqual(getEventListeners(signal, "abort"), []);
  await sleepWhileOpen(1, signal, async () => assert.fail("already closed"));
});

test("events follow --timeout exits during backoff without hanging", async () => {
  const transport = memoryBackend();
  transport.streamHandler = async () => {
    throw networkError("ECONNRESET");
  };
  const configDir = await testTemp("ev-reconnect-timeout-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const started = Date.now();
  const { code, stdout } = await withRuntime(
    ["--json", "events", "follow", "--timeout", "40"],
    transport,
    {
      fs: fsLike,
      sleep: () => new Promise(() => {
        /* Never resolves; abort ends the wait. */
      }),
    },
  );
  const elapsed = Date.now() - started;
  assert.equal(code, 0, stdout);
  assert.ok(elapsed < 2000, `timed out in backoff too slowly: ${elapsed}ms`);
  const envelope = JSON.parse(stdout) as { ok: true; data: { items: unknown[] } };
  assert.deepEqual(envelope.data.items, []);

  const sequenced: number[] = [];
  transport.calls.length = 0;
  const sequencedRun = await withRuntime(
    ["--json", "events", "follow", "--timeout", "40"],
    transport,
    {
      fs: fsLike,
      sleep: async (ms) => {
        sequenced.push(ms);
        if (sequenced.length >= 4) {
          await new Promise<void>(() => {
            /* Stop spinning; abort ends the wait. */
          });
        }
      },
    },
  );
  assert.equal(sequencedRun.code, 0, sequencedRun.stdout);
  assert.ok(sequenced.length >= 3, `backoff samples=${JSON.stringify(sequenced)}`);
  assert.equal(sequenced[0], EVENT_STREAM_BACKOFF_MS);
  assert.equal(sequenced[1], EVENT_STREAM_BACKOFF_MS * 2);
  assert.equal(sequenced[2], EVENT_STREAM_BACKOFF_MS * 4);
  assert.ok(sequenced.every((ms) => ms <= EVENT_STREAM_BACKOFF_CAP_MS));
  await rm(configDir, { recursive: true, force: true });
});

async function followConfig(prefix: string) {
  const configDir = await testTemp(prefix);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  return { configDir, fsLike };
}

for (const name of ["events", "support"] as const) {
  const frame = (i: number) => name === "events"
    ? followEventFrame(`ev1_${i}`, "screen.paired", "2026-08-14T17:00:00.000Z")
    : `id: ${i}\nevent: support.message\ndata: ${JSON.stringify({ conversation_id: "sc_test", sequence: i, author: "support", body: "Reply" })}\n\n`;

  test(`${name} follow pauses within a chunk until stdout drains, then reconnects from the last frame`, async (t) => {
    const { configDir, fsLike } = await followConfig("follow-drain-");
    t.after(() => rm(configDir, { recursive: true, force: true }));
    const transport = new FakeTransport();
    let pulls = 0;
    transport.streamHandler = async () => {
      if (transport.calls.length > 1) throw new DOMException("Closed", "AbortError");
      return { async *[Symbol.asyncIterator]() {
        pulls++;
        yield frame(1) + frame(2);
        pulls++;
        yield frame(3);
      } };
    };
    const rows: string[] = [];
    let release!: () => void, blocked!: () => void;
    const first = new Promise<void>((resolve) => { blocked = resolve; });
    const stdout = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
      rows.push(chunk.toString());
      if (rows.length !== 1) return done();
      release = done;
      blocked();
    } });
    const running = withRuntime([name, "follow", "--timeout", "2000"], transport, { fs: fsLike, stdout });
    await first;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const queued = stdout.writableLength, seen = pulls;
    release();
    const result = await running;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(queued, Buffer.byteLength(rows[0]!));
    assert.equal(seen, 1);
    assert.deepEqual(rows.map((row) => {
      const { data } = JSON.parse(row);
      return name === "events" ? data.cursor : data.sequence;
    }), name === "events" ? ["ev1_1", "ev1_2", "ev1_3"] : [1, 2, 3]);
    assert.equal(transport.calls[1]?.query?.after, name === "events" ? "ev1_3" : "3");
    assert.deepEqual(stdout.eventNames(), []);
  });

  test(`${name} follow releases a blocked write on timeout, pipe close or error without reconnecting`, async (t) => {
    const { configDir, fsLike } = await followConfig("follow-stop-");
    t.after(() => rm(configDir, { recursive: true, force: true }));
    for (const reason of ["timeout", "close", "error"] as const) {
      const transport = new FakeTransport().pushStream(frame(1) + frame(2));
      let release!: () => void;
      const rows: string[] = [];
      const stdout = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
        rows.push(chunk.toString());
        release = done;
        if (reason !== "timeout") setImmediate(() => stdout.destroy(reason === "error" ? new Error("broken output") : undefined));
      } });
      const result = await withRuntime([name, "follow", "--timeout", reason === "timeout" ? "40" : "2000"], transport, { fs: fsLike, stdout });
      release();
      assert.equal(result.code, reason === "timeout" ? ExitCode.Success : ExitCode.Unexpected);
      assert.equal(rows.length, 1);
      assert.equal(transport.calls.length, 1);
      assert.deepEqual(stdout.eventNames(), []);
      assert.deepEqual(getEventListeners(transport.calls[0]!.signal!, "abort"), []);
      if (reason !== "timeout") assert.match(result.stderr, /could not be written to stdout/);
    }
  });
}

test("follow waits for a rate-limit notice on stderr and stops on a broken pipe", async (t) => {
  const { configDir, fsLike } = await followConfig("follow-notice-");
  t.after(() => rm(configDir, { recursive: true, force: true }));
  for (const fail of [false, true]) {
    const transport = new FakeTransport()
      .queueStream(new CliError({ ...makeProblem("rate_limited", "Too many requests", 429, "Spent."), retry_after_seconds: 90 }))
      .queueStream(new DOMException("Closed", "AbortError"));
    const waits: number[] = [];
    let callsBeforeDrain = 0, notice = "";
    const stderr = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
      notice += chunk;
      setImmediate(() => {
        callsBeforeDrain = transport.calls.length;
        done(fail ? new Error("broken pipe") : undefined);
      });
    } });
    const result = await withRuntime(["events", "follow", "--timeout", "2000"], transport, {
      fs: fsLike, stderr, sleep: async (ms) => { waits.push(ms); },
    });
    assert.deepEqual(waits, [90_000]);
    assert.match(notice, /reconnecting in 90 s/);
    assert.equal(callsBeforeDrain, 1);
    assert.equal(transport.calls.length, fail ? 1 : 2);
    assert.equal(result.code, fail ? ExitCode.Unexpected : ExitCode.Success);
    if (fail) assert.equal(result.stdout, "");
    else assert.deepEqual(JSON.parse(result.stdout).data.items, []);
    assert.deepEqual(stderr.eventNames(), []);
  }
});

test("events follow waits the server's Retry-After after a 429 on connect, not 250 ms", async () => {
  const transport = memoryBackend();
  const limited = () => new CliError({ ...makeProblem("rate_limited", "Too many requests", 429, "The organization's agent requests for this hour are spent."), retry_after_seconds: 1234 });
  transport.queueStream(limited());
  transport.queueStream(limited());
  transport.queueStream({ chunks: [followEventFrame("ev1_1", "project.created", "2026-08-14T17:00:00.000Z")] });
  const { configDir, fsLike } = await followConfig("ev-rate-limited-");
  const waits: number[] = [];
  const run = await withRuntime(["--json", "events", "follow", "--timeout", "60"], transport, {
    fs: fsLike,
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(waits.slice(0, 2), [1_234_000, 1_234_000]);
  assert.match(run.stderr, /request limit reached; reconnecting in 1234 s/);
  assert.equal(run.stdout.split("\n").filter(Boolean).length, 1, "the event of the third connection prints");
  await rm(configDir, { recursive: true, force: true });
});

test("events follow caps a 429 wait at one hour and backs off normally when it names none", async () => {
  const transport = memoryBackend();
  transport.queueStream(new CliError({ ...makeProblem("rate_limited", "Too many requests", 429, "Spent."), retry_after_seconds: 999_999 }));
  transport.queueStream(new CliError(makeProblem("rate_limited", "Too many requests", 429, "Spent.")));
  transport.queueStream(new CliError(makeProblem("rate_limited", "Too many requests", 429, "Spent.")));
  const { configDir, fsLike } = await followConfig("ev-rate-limited-cap-");
  const waits: number[] = [];
  const run = await withRuntime(["--json", "events", "follow", "--timeout", "60"], transport, {
    fs: fsLike,
    sleep: async (ms) => { waits.push(ms); if (waits.length >= 3) await new Promise<void>(() => undefined); },
  });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(waits.slice(0, 3), [3_600_000, EVENT_STREAM_BACKOFF_MS, EVENT_STREAM_BACKOFF_MS * 2]);
  await rm(configDir, { recursive: true, force: true });
});

test("events follow ignores a frame that is not a project event and honours retry:", async () => {
  const transport = memoryBackend();
  const problem = `id: ev1_9\nevent: stream.error\ndata: ${JSON.stringify({ type: "https://screenrig.ai/problems/payment-required", title: "Payment required", status: 402, code: "payment_required", detail: "Refused." })}\n\n`;
  const notAnEvent = `id: ev1_8\nevent: message\ndata: ${JSON.stringify({ type: "https://screenrig.ai/problems/payment-required", title: "Payment required", status: 402, code: "payment_required" })}\n\n`;
  const named = `id: ev1_7\nevent: stream.error\ndata: ${JSON.stringify({ type: "project.created", severity: "info", message: "x", at: "2026-08-14T17:00:00.000Z" })}\n\n`;
  transport.queueStream({ chunks: ["retry: 4000\n\n", followEventFrame("ev1_1", "project.created", "2026-08-14T17:00:00.000Z"), problem, notAnEvent, named] });
  transport.queueStream({ chunks: [followEventFrame("ev1_2", "screen.paired", "2026-08-14T17:00:01.000Z")] });
  const { configDir, fsLike } = await followConfig("ev-frames-");
  const waits: number[] = [];
  const run = await withRuntime(["--json", "events", "follow", "--timeout", "60"], transport, {
    fs: fsLike,
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(run.code, 0, run.stdout);
  const types = run.stdout.split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { data: { type: string } }).data.type);
  assert.deepEqual(types.slice(0, 2), ["project.created", "screen.paired"]);
  assert.ok(!run.stdout.includes("payment"), run.stdout);
  const streams = transport.calls.filter((call) => call.path === "/stream/project");
  assert.equal(streams[1]?.query?.after, "ev1_1", "a refused or foreign frame never moves the cursor");
  assert.equal(waits[0], 4000, "the server's retry: sets the reconnect wait");
  await rm(configDir, { recursive: true, force: true });
});

test("support follow waits the server's Retry-After after a 429 on connect", async () => {
  const transport = memoryBackend();
  transport.queueStream(new CliError({ ...makeProblem("rate_limited", "Too many requests", 429, "Spent."), retry_after_seconds: 90 }));
  transport.queueStream({ chunks: [] });
  const { configDir, fsLike } = await followConfig("support-rate-limited-");
  const waits: number[] = [];
  const run = await withRuntime(["--json", "support", "follow", "--timeout", "60"], transport, {
    fs: fsLike,
    sleep: async (ms) => { waits.push(ms); if (waits.length >= 2) await new Promise<void>(() => undefined); },
  });
  assert.equal(run.code, 0, run.stdout);
  assert.equal(waits[0], 90_000);
  assert.match(run.stderr, /reconnecting in 90 s/);
  await rm(configDir, { recursive: true, force: true });
});

test("billing usage shows storage against its limit, the agent requests a minute and an hour, and live agents", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/usage", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: {
      period: "2026-11", usage: { bandwidth_bytes: "10", storage_mcr: "0", api_events: "0" }, stored_bytes: "524288000",
      allowance: { storage_bytes: "1073741824", requests_per_hour: "300", requests_per_minute: "30", agents: "1", members: "1", api_keys: "-1", api_events: "0", storage_mcr_per_gb_month: "0" },
    },
  }));
  const json = await withTokenConfig(transport, ["--json", "billing", "usage"]);
  assert.equal(json.code, 0, json.stdout);
  const envelope = JSON.parse(json.stdout) as { ok: boolean; data: Record<string, unknown> };
  assert.deepEqual(envelope.data, { stored_bytes: "524288000", allowance: { storage_bytes: "1073741824", requests_per_hour: "300", requests_per_minute: "30", agents: "1", members: "1", api_keys: "-1" } });
  assert.doesNotMatch(json.stdout, /api_events|mcr|usage"/);
  const human = await withTokenConfig(transport, ["--human", "billing", "usage"]);
  assert.equal(human.code, 0, human.stdout);
  assert.match(human.stdout, /^storage: 524288000 of 1073741824 bytes$/m);
  assert.match(human.stdout, /^agent_requests_per_hour: 300$/m);
  assert.match(human.stdout, /^agent_requests_per_minute: 30$/m);
  assert.match(human.stdout, /^live_agents: 1$/m);
  assert.match(human.stdout, /^people: 1$/m);
  assert.match(human.stdout, /^api_keys: none$/m);
  assert.doesNotMatch(human.stdout, /credit|\$|per GB|month/i);
});

test("billing usage formats zero caps as unlimited in human output and keeps raw zero in JSON", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/usage", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: {
      period: "2026-11", stored_bytes: "100",
      allowance: { storage_bytes: "10000000000000", requests_per_hour: "10000", requests_per_minute: "300", agents: "0", members: "0", api_keys: "0" },
    },
  }));
  const json = await withTokenConfig(transport, ["--json", "billing", "usage"]);
  assert.equal(json.code, 0, json.stdout);
  const data = (JSON.parse(json.stdout) as { data: { allowance: Record<string, string> } }).data;
  assert.equal(data.allowance.agents, "0");
  assert.equal(data.allowance.api_keys, "0");
  const human = await withTokenConfig(transport, ["--human", "billing", "usage"]);
  assert.equal(human.code, 0, human.stdout);
  assert.match(human.stdout, /^live_agents: unlimited$/m);
  assert.match(human.stdout, /^people: unlimited$/m);
  assert.match(human.stdout, /^api_keys: unlimited$/m);
});

test("billing usage tolerates a server that has not sent the request or agent limits", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/usage", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: { period: "2026-11", stored_bytes: "0", allowance: { storage_bytes: "1073741824", api_events: "10000", storage_mcr_per_gb_month: "140" } },
  }));
  const json = await withTokenConfig(transport, ["--json", "billing", "usage"]);
  assert.equal(json.code, 0, json.stdout);
  const envelope = JSON.parse(json.stdout) as { data: { allowance: Record<string, string> } };
  assert.deepEqual(envelope.data.allowance, { storage_bytes: "1073741824" });
  const human = await withTokenConfig(transport, ["--human", "billing", "usage"]);
  assert.doesNotMatch(human.stdout, /agent_requests_per_hour|agent_requests_per_minute|live_agents/);
  assert.match(human.stdout, /storage: 0 of 1073741824 bytes/);
});

test("media generate is not a command", async () => {
  const transport = new FakeTransport();
  const result = await withRuntime(["--json", "media", "generate", "--prompt", "x"], transport);
  assert.notEqual(result.code, 0);
  assert.equal(transport.calls.length, 0);
  assert.doesNotMatch(commandHelp(["media"]).usage, /generate/);
  await rm(result.configDir, { recursive: true, force: true });
});

test("billing balance prints dollars and never credits, and keeps the raw mcr members in JSON", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/balance", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: {
      wallet_revision: 3, remaining_mcr: "125000000", reserved_mcr: "10000000", available_mcr: "115000000",
      sources: { nonredeemable: { remaining_mcr: "0", reserved_mcr: "0" }, purchased: { remaining_mcr: "0", reserved_mcr: "0" }, ad_earned: { remaining_mcr: "125000000", reserved_mcr: "0" } },
      withdrawal: { allowed: false, eligible_earned_mcr: "150000", rails_available: false, unavailable_reason: "financial_rails_unavailable", blockers: [] },
    },
  }));
  const json = await withTokenConfig(transport, ["--json", "billing", "balance"]);
  assert.equal(json.code, 0, json.stdout);
  const data = (JSON.parse(json.stdout) as { data: { remaining_mcr: string; withdrawal: { eligible_earned_mcr: string } } }).data;
  assert.equal(data.remaining_mcr, "125000000");
  assert.equal(data.withdrawal.eligible_earned_mcr, "150000");
  const human = await withTokenConfig(transport, ["--human", "billing", "balance"]);
  assert.equal(human.code, 0, human.stdout);
  assert.match(human.stdout, /^remaining: \$12\.50$/m);
  assert.match(human.stdout, /^reserved: \$1\.00$/m);
  assert.match(human.stdout, /^available: \$11\.50$/m);
  assert.match(human.stdout, /^payable_earnings: \$0\.015$/m);
  assert.match(human.stdout, /card or x402 machine payment/);
  assert.match(human.stdout, /Payouts start 1 January 2027/);
  assert.doesNotMatch(human.stdout, /credit|wallet|prepaid|mcr/i);
});

test("billing statement prints each entry in dollars and keeps the raw JSON", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/statement", () => ({
    status: 200,
    headers: { "cache-control": "private, no-store" },
    body: {
      entries: [
        { sequence: 7, journal_id: "j7", kind: "ad_spend", amount_mcr: "-12345678", amount_credits: "-1234.5678", amount_usd: "1.2345678", occurred_at: "2026-11-10T12:00:00Z" },
        { sequence: 8, journal_id: "j8", kind: "ad_earning", amount_mcr: "10000000", amount_credits: "10000", amount_usd: "1", occurred_at: "2026-11-10T13:00:00Z", category: "ads" },
      ],
      next_cursor: "",
    },
  }));
  const json = await withTokenConfig(transport, ["--json", "billing", "statement"]);
  assert.match(json.stdout, /"amount_mcr":"-12345678"/);
  const human = await withTokenConfig(transport, ["--human", "billing", "statement"]);
  assert.equal(human.code, 0, human.stdout);
  assert.match(human.stdout, /7  2026-11-10T12:00:00Z  ad_spend  -\$1\.2345678/);
  assert.match(human.stdout, /8  2026-11-10T13:00:00Z  ad_earning  \$1\.00  ads/);
  assert.doesNotMatch(human.stdout, /credit|mcr|wallet/i);
});

test("billing statement refuses a response without private, no-store", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/billing/statement", () => ({
    status: 200,
    headers: {},
    body: { entries: [], next_cursor: "" },
  }));
  const result = await withTokenConfig(transport, ["--json", "billing", "statement"]);
  assert.notEqual(result.code, 0);
  const envelope = JSON.parse(result.stdout) as { ok: boolean; error: { code: string; detail: string } };
  assert.equal(envelope.ok, false);
  assert.match(envelope.error.detail, /Billing statement response/);
});

test("ads reports print dollars for the money members and keep the raw members in JSON", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/advertising/reports/spend", () => ({
    status: 200, headers: { "cache-control": "private, no-store" },
    body: { campaign_id: "cmp_X", spent_mcr: "25000000", reserved_mcr: "500000", completed: 3, unbillable: 0, pending: 1 },
  }));
  transport.on("GET", "/api/advertising/reports/delivery", () => ({
    status: 200, headers: { "cache-control": "private, no-store" },
    body: {
      gross_mcr: "20000000", fee_mcr: "3000000", net_mcr: "17000000", completed: 2, interrupted: 0, unbillable: 0,
      rows: [{ screen_id: "scr_A", slot_id: "slt_A", reservation_id: "res_A", gross_mcr: "10000000", fee_mcr: "1500000", net_mcr: "8500000", completed_at: "2026-11-10T12:00:00Z" }],
    },
  }));
  const spendJson = await withTokenConfig(transport, ["--json", "ads", "reports", "spend", "--campaign-id", "cmp_X"]);
  assert.match(spendJson.stdout, /"spent_mcr":"25000000"/);
  const spend = await withTokenConfig(transport, ["--human", "ads", "reports", "spend", "--campaign-id", "cmp_X"]);
  assert.match(spend.stdout, /^spent: \$2\.50$/m);
  assert.match(spend.stdout, /^reserved: \$0\.05$/m);
  assert.doesNotMatch(spend.stdout, /mcr|credit/i);
  const delivery = await withTokenConfig(transport, ["--human", "ads", "reports", "delivery", "--from", "2026-11-01T00:00:00Z", "--to", "2026-11-11T00:00:00Z"]);
  assert.match(delivery.stdout, /^gross: \$2\.00$/m);
  assert.match(delivery.stdout, /^fee: \$0\.30$/m);
  assert.match(delivery.stdout, /^net: \$1\.70$/m);
  assert.match(delivery.stdout, /gross=\$1\.00 fee=\$0\.15 net=\$0\.85/);
  assert.doesNotMatch(delivery.stdout, /mcr|credit/i);
  assert.match(commandHelp(["ads", "reports", "delivery"]).usage, /net earnings in dollars[\s\S]*Payouts start 1 January 2027/);
  assert.doesNotMatch(commandHelp(["ads", "reports", "delivery"]).usage, /credit|balance|wallet/i);
});

test("no customer-facing help names credits, a credit balance, a wallet or a prepaid balance", () => {
  for (const path of [["ads", "reports", "spend"], ["ads", "reports", "delivery"], ["ads", "direct", "create"], ["ads", "network", "rate"], ["ads", "campaigns", "create"], ["ads", "campaigns", "activate"], ["billing"], ["billing", "balance"], ["billing", "statement"], ["billing", "usage"], ["project", "show"]]) {
    const usage = commandHelp(path).usage;
    assert.doesNotMatch(usage, /\bcredits?\b|wallet|prepaid|millicredit/i, path.join(" "));
  }
});

test("doctor requires Node.js 22.11 or newer", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  try {
    for (const [version, status] of [
      ["20.19.0", "fail"],
      ["22.0.0", "fail"],
      ["22.10.0", "fail"],
      ["22.11.0", "pass"],
      ["22.11.1", "pass"],
      ["22.12.0", "pass"],
      ["23.0.0", "pass"],
      ["24.0.0", "pass"],
    ]) {
      Object.defineProperty(process.versions, "node", { ...descriptor, value: version });
      resetFfmpegToolchainCache();
      const { code, stdout, configDir } = await withRuntime(["--json", "doctor"], memoryBackend(), { runProcess: fullToolchainProbe() });
      try {
        const envelope = JSON.parse(stdout) as { data: { checks: Array<{ name: string; status: string }> } };
        assert.equal(envelope.data.checks.find((check) => check.name === "node")?.status, status, version);
        assert.equal(code === ExitCode.Success, status === "pass", version);
      } finally {
        await rm(configDir, { recursive: true, force: true });
      }
    }
  } finally {
    Object.defineProperty(process.versions, "node", descriptor);
  }
});

test("doctor reports checks over the published foundation routes", async () => {
  resetFfmpegToolchainCache();
  const transport = memoryBackend();
  const { code, stdout, configDir } = await withRuntime(["--json", "doctor"], transport, { runProcess: fullToolchainProbe() });
  // A fresh install has no credential; that is a warning, never a failure.
  assert.equal(code, ExitCode.Success, stdout);
  const envelope = JSON.parse(stdout) as { ok: true; data: { checks: Array<{ name: string; status: string }> } };
  const names = envelope.data.checks.map((check) => check.name);
  assert.ok(names.includes("node"));
  assert.ok(names.includes("health"));
  assert.ok(names.includes("ready"));
  assert.ok(names.includes("version"));
  assert.ok(names.includes("capabilities"));
  assert.ok(names.includes("cwebp"));
  await rm(configDir, { recursive: true, force: true });
});

/**
 * Fake toolchain probe. `encoders` and `filters` are the ffmpeg capability
 * listings, and `cwebp` decides whether the standalone binary answers
 * `-version` at all.
 */
function fakeToolchainProbe(options: { encoders: string[]; filters: string[]; cwebp: boolean }) {
  return async (request: { command: string; args: string[] }) => {
    if (request.args.includes("-version") && !request.args.includes("-hide_banner")) {
      return options.cwebp
        ? { code: 0, signal: null, stdout: "1.6.0\nlibsharpyuv: 0.4.2\n", stderrTail: "" }
        : { code: null, signal: null, stdout: "", stderrTail: "", spawnError: "spawn cwebp ENOENT" };
    }
    if (request.args.includes("-version")) {
      return { code: 0, signal: null, stdout: `${path.basename(request.command)} version n8.1.2\n`, stderrTail: "" };
    }
    if (request.args.includes("-encoders")) {
      const rows = options.encoders.map((encoder) => ` V....D ${encoder}              ${encoder}\n`).join("");
      return { code: 0, signal: null, stdout: rows, stderrTail: "" };
    }
    if (request.args.includes("-filters")) {
      const rows = options.filters.map((filter) => ` .S ${filter}            V->V       Filter.\n`).join("");
      return { code: 0, signal: null, stdout: rows, stderrTail: "" };
    }
    return { code: 1, signal: null, stdout: "", stderrTail: "" };
  };
}

/** A host with every encoder and filter the CLI can use, so only the row under test moves. */
function fullToolchainProbe(): NonNullable<CliRuntime["runProcess"]> {
  return fakeToolchainProbe({
    encoders: ["libx264", "libx265", "libwebp", "libwebp_anim"],
    filters: ["scale", "zscale", "tonemap"],
    cwebp: true,
  }) as unknown as NonNullable<CliRuntime["runProcess"]>;
}

async function doctorWithToolchain(
  prefix: string,
  options: { encoders: string[]; filters: string[]; cwebp: boolean },
  readiness?: { status: number; body: unknown },
): Promise<{
  code: number;
  status: string;
  byName: Record<string, { name: string; status: string; detail: string } | undefined>;
  cleanup: () => Promise<void>;
}> {
  resetFfmpegToolchainCache();
  const transport = memoryBackend();
  if (readiness) {
    const request = transport.request.bind(transport);
    transport.request = async (req) => req.path === "/.ready"
      ? { ...readiness, headers: {} }
      : request(req);
  }
  const configDir = await testTemp(prefix);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const { code, stdout } = await withRuntime(["--json", "doctor"], transport, {
    fs: fsLike,
    runProcess: fakeToolchainProbe(options) as unknown as NonNullable<CliRuntime["runProcess"]>,
  });
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    data: { status: string; checks: Array<{ name: string; status: string; detail: string }> };
  };
  return {
    code,
    status: envelope.data.status,
    byName: Object.fromEntries(envelope.data.checks.map((check) => [check.name, check])),
    cleanup: () => rm(configDir, { recursive: true, force: true }),
  };
}

test("doctor passes a check an uploader's credential is answered outside_upload_scope", async () => {
  const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-uploader-", {
    encoders: ["libx264", "libx265", "libwebp"], filters: ["zscale", "tonemap"], cwebp: true,
  }, { status: 403, body: { request_id: "req_TEST", errors: [{ status: 403, code: "outside_upload_scope", type: "https://screenrig.ai/problems/outside-upload-scope",
    title: "Outside this uploader's playlists and folders", detail: "An uploader uploads media into its folders.", hint: "x", upload_scope: { playlist_ids: [], folder_ids: ["mfd_AAAAAAAAAAAAAAAAAAAAAAAA"] } }] } });
  try {
    assert.equal(code, ExitCode.Success);
    assert.equal(byName.ready?.status, "pass");
    assert.equal(byName.ready?.detail, "uploader: these playlists and folders");
    assert.notEqual(status, "fail");
  } finally {
    await cleanup();
  }
});

test("doctor warns about a degraded dependency that has no degraded_detail sentence without failing HTTP readiness", async () => {
  const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-degraded-", {
    encoders: ["libx264", "libx265", "libwebp"], filters: ["zscale", "tonemap"], cwebp: true,
  }, { status: 200, body: { status: "ready", degraded: ["application_processing", "valkey", "private-probe-value"] } });
  try {
    assert.equal(code, ExitCode.Success);
    assert.equal(status, "warn");
    assert.equal(byName.ready?.status, "warn");
    assert.match(byName.ready?.detail ?? "", /service ready with degraded dependencies/);
    assert.match(byName.ready?.detail ?? "", /another optional dependency is unavailable.*rerun doctor/);
    assert.doesNotMatch(byName.ready?.detail ?? "", /application_processing|valkey|private-probe-value/);
    assert.equal(byName.health?.status, "pass");
  } finally {
    await cleanup();
  }
});

test("doctor prints the server's degraded_detail sentence verbatim for each degraded dependency", async () => {
  const sentence = "Application upload is unavailable: POST /api/applications answers 503 dependency_unavailable until the application workers run.";
  const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-degraded-detail-", {
    encoders: ["libx264", "libx265", "libwebp"], filters: ["zscale", "tonemap"], cwebp: true,
  }, {
    status: 200,
    body: {
      status: "ready",
      degraded: ["application_processing", "valkey", "private-probe-value"],
      degraded_detail: {
        application_processing: sentence,
        // A stray credential or line break in server text is flattened and redacted, never echoed.
        valkey: "Cache is unavailable.\nSessions fall back to the database. sr_live_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr",
      },
    },
  });
  try {
    assert.equal(code, ExitCode.Success);
    assert.equal(status, "warn");
    assert.equal(byName.ready?.status, "warn");
    assert.ok(byName.ready?.detail.includes(`application_processing: ${sentence}`), byName.ready?.detail);
    assert.match(byName.ready?.detail ?? "", /valkey: Cache is unavailable\. Sessions fall back to the database\. sr_live_\*\*\*/);
    assert.doesNotMatch(byName.ready?.detail ?? "", /secretsecret|\n/);
    // No sentence for this one, so the local fallback still applies and the name is not echoed.
    assert.match(byName.ready?.detail ?? "", /another optional dependency is unavailable/);
    assert.doesNotMatch(byName.ready?.detail ?? "", /private-probe-value/);
  } finally {
    await cleanup();
  }
});

test("doctor passes healthy readiness and still fails HTTP 503 readiness", async () => {
  for (const response of [
    { status: 200, body: { status: "ready", degraded: [] } },
    { status: 503, body: { code: "not_ready", status: 503, detail: "The service is not ready to accept traffic." } },
  ]) {
    const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-ready-status-", {
      encoders: ["libx264", "libx265", "libwebp"], filters: ["zscale", "tonemap"], cwebp: true,
    }, response);
    try {
      assert.equal(code, response.status === 200 ? ExitCode.Success : ExitCode.Unexpected);
      assert.equal(status, response.status === 200 ? "pass" : "fail");
      assert.equal(byName.ready?.status, response.status === 200 ? "pass" : "fail");
    } finally {
      await cleanup();
    }
  }
});

test("doctor exits 0 on a clean host whose ffmpeg has libwebp and which has no cwebp", async () => {
  const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-no-cwebp-", {
    encoders: ["libx264", "libx265", "libwebp", "libwebp_anim"],
    filters: ["scale", "zscale", "tonemap"],
    cwebp: false,
  });
  try {
    assert.equal(byName.encoder_libwebp?.status, "pass");
    assert.equal(byName.cwebp?.status, "warn", "cwebp is only the fallback for a build without libwebp");
    assert.match(byName.cwebp?.detail ?? "", /not required because this ffmpeg build has the libwebp encoder/);
    assert.equal(status, "warn");
    assert.equal(code, ExitCode.Success, "a host missing nothing required must exit 0");
  } finally {
    await cleanup();
  }
});

test("doctor warns rather than fails for the encoders and filters that only optional paths need", async () => {
  const { code, byName, cleanup } = await doctorWithToolchain("doctor-optional-", {
    encoders: ["libx264", "libwebp", "libwebp_anim"],
    filters: ["scale"],
    cwebp: true,
  });
  try {
    assert.equal(byName.encoder_libx264?.status, "pass");
    assert.equal(byName.encoder_libx265?.status, "warn");
    assert.match(byName.encoder_libx265?.detail ?? "", /--codec hevc is unavailable/);
    assert.equal(byName.filter_hdr_tonemap?.status, "warn");
    assert.equal(byName.cwebp?.status, "pass");
    assert.equal(code, ExitCode.Success);
  } finally {
    await cleanup();
  }
});

test("doctor reports encoder_libwebp independently of the cwebp fallback", async () => {
  const { code, byName, cleanup } = await doctorWithToolchain("doctor-cwebp-", {
    encoders: ["libx264"],
    filters: ["scale"],
    cwebp: true,
  });
  try {
    assert.equal(byName.encoder_libwebp?.status, "warn", "the cwebp fallback still encodes stills");
    assert.match(byName.encoder_libwebp?.detail ?? "", /libwebp missing/);
    assert.doesNotMatch(byName.encoder_libwebp?.detail ?? "", /cwebp/);
    assert.equal(byName.cwebp?.status, "pass");
    assert.match(byName.cwebp?.detail ?? "", /1\.6\.0/);
    assert.equal(code, ExitCode.Success);
  } finally {
    await cleanup();
  }
});

test("doctor fails when neither libwebp nor cwebp can produce WebP", async () => {
  const { code, status, byName, cleanup } = await doctorWithToolchain("doctor-no-webp-", {
    encoders: ["libx264"],
    filters: ["scale"],
    cwebp: false,
  });
  try {
    assert.equal(byName.encoder_libwebp?.status, "fail");
    assert.equal(byName.cwebp?.status, "fail");
    assert.match(byName.cwebp?.detail ?? "", /no libwebp encoder either/);
    assert.match(byName.cwebp?.detail ?? "", /SCREENRIG_CWEBP/);
    assert.equal(status, "fail");
    assert.equal(code, ExitCode.Unexpected, "no WebP encoder at all is a real defect");
  } finally {
    await cleanup();
  }
});

test("doctor fails a missing libx264 because it is the default video profile", async () => {
  const { code, byName, cleanup } = await doctorWithToolchain("doctor-no-x264-", {
    encoders: ["libwebp"],
    filters: ["zscale", "tonemap"],
    cwebp: false,
  });
  try {
    assert.equal(byName.encoder_libx264?.status, "fail");
    assert.equal(code, ExitCode.Unexpected);
  } finally {
    await cleanup();
  }
});

/**
 * ENG-5821. Every segment of a live credential is secret, including the lookup
 * id ahead of the final underscore, so doctor reports presence and no part of
 * the stored value reaches stdout in either output mode.
 */
test("doctor reports a configured credential as presence only", async () => {
  resetFfmpegToolchainCache();
  const configDir = await testTemp("doctor-token-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const probe = fakeToolchainProbe({
    encoders: ["libx264", "libx265", "libwebp", "libwebp_anim"],
    filters: ["scale", "zscale", "tonemap"],
    cwebp: true,
  }) as unknown as NonNullable<CliRuntime["runProcess"]>;
  try {
    const json = await withRuntime(["--json", "doctor"], memoryBackend(), { fs: fsLike, runProcess: probe });
    const envelope = JSON.parse(json.stdout) as {
      data: { checks: Array<{ name: string; status: string; detail: string }> };
    };
    const token = envelope.data.checks.find((check) => check.name === "token");
    assert.ok(token, json.stdout);
    assert.equal(token.status, "pass");
    assert.equal(token.detail, "present");
    for (const pattern of [/eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/, /tokidAAAA/, /secretsecret/]) {
      assert.doesNotMatch(json.stdout, pattern);
    }

    const human = await withRuntime(["--human", "doctor"], memoryBackend(), { fs: fsLike, runProcess: probe });
    assert.match(human.stdout, /^PASS token: present$/m);
    for (const pattern of [/eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/, /tokidAAAA/, /secretsecret/]) {
      assert.doesNotMatch(human.stdout, pattern);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("doctor warns, exits 0, and names agent enroll when a fresh install has no credential", async () => {
  resetFfmpegToolchainCache();
  const { code, stdout, configDir } = await withRuntime(["--json", "doctor"], memoryBackend(), { runProcess: fullToolchainProbe() });
  assert.equal(code, ExitCode.Success, stdout);
  const envelope = JSON.parse(stdout) as {
    data: {
      status: string;
      next?: { command: string; reason: string };
      checks: Array<{ name: string; status: string; detail: string; path?: string; next?: { command: string; reason: string } }>;
    };
  };
  assert.equal(envelope.data.status, "warn");
  const token = envelope.data.checks.find((check) => check.name === "token");
  assert.ok(token, stdout);
  assert.equal(token.status, "warn");
  assert.equal(token.path, "first_run_enroll");
  assert.match(token.detail, /^\(none\); this installation is not enrolled/);
  assert.equal(token.next?.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  assert.equal(envelope.data.next?.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  assert.match(envelope.data.next?.reason ?? "", /not_enrolled/);
  assert.equal(envelope.data.checks.some((check) => check.status === "fail" && check.name === "token"), false);
  assert.doesNotMatch(stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
  await rm(configDir, { recursive: true, force: true });
});

test("doctor treats revoked agent history without a pending reconnect as first-run enrollment", async () => {
  resetFfmpegToolchainCache();
  const configDir = await testTemp("doctor-revoked-enroll-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    last_agent: {
      id: TEST_AGENT.id,
      name: TEST_AGENT.name,
      agent_type: TEST_AGENT.agent_type,
      capabilities: [...AGENT_CAPABILITIES],
      state: "revoked",
    },
  }, fsLike);
  const result = await withRuntime(["--json", "doctor"], memoryBackend(), { fs: fsLike, runProcess: fullToolchainProbe() });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    data: { next?: { command: string }; checks: Array<{ name: string; path?: string; next?: { command: string; reason: string } }> };
  };
  const token = envelope.data.checks.find((check) => check.name === "token");
  assert.equal(token?.path, "first_run_enroll");
  assert.equal(token?.next?.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  assert.match(token?.next?.reason ?? "", /contact email/i);
  assert.equal(envelope.data.next?.command, "screenrig agent enroll --email ADDRESS --organization NAME");
  await rm(configDir, { recursive: true, force: true });
});

test("doctor points a config holding only a retired credential at screenrig login", async () => {
  resetFfmpegToolchainCache();
  const configDir = await testTemp("doctor-retired-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai",
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    token: "sr_live_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr",
  }, fsLike);
  const result = await withRuntime(["--json", "doctor"], memoryBackend(), { fs: fsLike, runProcess: fullToolchainProbe() });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    data: { next?: { command: string }; checks: Array<{ name: string; status: string; path?: string; detail: string; next?: { command: string } }> };
  };
  const token = envelope.data.checks.find((check) => check.name === "token");
  assert.equal(token?.status, "warn");
  assert.match(token?.detail ?? "", /no longer accepted/);
  assert.equal(token?.next?.command, "screenrig login");
  assert.equal(envelope.data.next?.command, "screenrig login");
  assert.ok(!result.stdout.includes("sr_live_tokid"));
  await rm(configDir, { recursive: true, force: true });
});

test("control-plane payloads and mutation idempotency match the v0.2 architecture", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("contract-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const appDir = path.join(configDir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");

  let result = await withRuntime(["--json", "app", "upload", "--context", "Test context.", appDir, "--no-wait"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const capIdx = transport.calls.findIndex((call) => call.method === "GET" && call.path === "/api/capabilities");
  const declareIdx = transport.calls.findIndex((call) => call.method === "POST" && call.path === "/api/applications/uploads");
  assert.ok(capIdx >= 0, "app upload must GET /api/capabilities before packing");
  assert.ok(declareIdx > capIdx, "capabilities preflight must precede the upload declaration");
  const declareCall = transport.calls[declareIdx]!;
  assert.ok(declareCall.headers?.["idempotency-key"]);
  const declaration = declareCall.body as { sha256: string; compressed_bytes: number; expanded_bytes: number; file_count: number; sdk_version: string; context: string };
  assert.match(declaration.sha256, /^[0-9a-f]{64}$/);
  assert.equal(declaration.sdk_version, SDK_PROTOCOL_VERSION);
  assert.equal(declaration.context, "Test context.");
  assert.ok(declaration.compressed_bytes > 0 && declaration.expanded_bytes > 0 && declaration.file_count > 0);
  assert.equal(transport.calls.some((call) => call.body instanceof Uint8Array), false, "the archive never goes to the API");
  assert.ok(transport.calls.some((call) => call.path === "/api/applications/uploads/op_AAAAAAAAAAAAAAAAAAAAAAAA/commit"));
  const uploadEnvelope = JSON.parse(result.stdout) as { ok: true; operation_id: string; data: { application: { id: string; operation_id: string } } };
  assert.equal(uploadEnvelope.data.application.id, "app_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(uploadEnvelope.data.application.operation_id, "op_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(uploadEnvelope.operation_id, "op_AAAAAAAAAAAAAAAAAAAAAAAA");

  result = await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234", "--name", "Lobby"], transport, { fs: fsLike });
  assert.equal(result.code, 0, result.stdout);
  const pairingCall = transport.calls.at(-1);
  assert.equal(pairingCall?.path, "/api/screens/pair");
  assert.deepEqual(pairingCall?.body, { code: "ABC234", label: "Lobby", context: "Test context." });
  assert.ok(pairingCall?.headers?.["idempotency-key"]);
  const pairingEnvelope = JSON.parse(result.stdout) as {
    ok: true;
    data: { public_url: string; screen: { id: string; label: string } };
  };
  assert.equal(pairingEnvelope.data.public_url, "https://play.screenrig.ai/player/s/scr_public_pairing");
  assert.equal(pairingEnvelope.data.screen.id, "scr_PAIRINGAAAAAAAAAAAAAAAA");
  assert.equal(pairingEnvelope.data.screen.label, "Lobby");
  await rm(configDir, { recursive: true, force: true });
});

function losslessWebpFixture(width = 8, height = 8): Buffer {
  const bits = Buffer.alloc(5);
  bits.writeUInt8(0x2f, 0);
  bits.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(bits.length);
  const pad = Buffer.from([0]);
  const body = Buffer.concat([Buffer.from("WEBP"), Buffer.from("VP8L"), chunkSize, bits, pad]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF"), size, body]);
}

function lossyWebpFixture(width = 8, height = 8): Buffer {
  const data = Buffer.alloc(10);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(data.length);
  const body = Buffer.concat([Buffer.from("WEBP"), Buffer.from("VP8X"), chunkSize, data]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF"), size, body]);
}

test("media upload returns usage error and makes no /media/uploads call", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("media-upload-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", "hello.txt"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Usage);
  const envelope = JSON.parse(result.stdout) as { ok: false; error: { code: string } };
  assert.equal(envelope.error.code, "usage_error");
  assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 0);
  await rm(configDir, { recursive: true, force: true });
});

test("media upload refuses lossless WebP before declare", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("media-lossless-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "mark.webp");
  await writeFile(file, losslessWebpFixture());
  const result = await withRuntime(
    ["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Usage, result.stdout);
  const envelope = JSON.parse(result.stdout) as { ok: false; error: { code: string; detail: string } };
  assert.equal(envelope.error.code, "usage_error");
  assert.match(envelope.error.detail, /Lossless WebP \(VP8L\) is not accepted/);
  assert.match(envelope.error.detail, /--no-transcode/);
  assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 0);
  await rm(configDir, { recursive: true, force: true });
});

test("media upload transcodes before declaring, and uploads only the transcoded bytes", async () => {
  resetFfmpegToolchainCache();
  const transport = memoryBackend();
  const configDir = await testTemp("media-transcode-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const source = path.join(configDir, "poster.png");
  const sourceBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
  await writeFile(source, sourceBytes);

  const encoded = lossyWebpFixture(3840, 1920);
  let encodeArgs: string[] = [];
  let temporaryOutput = "";
  const runProcess = async (request: { command: string; args: string[]; onStdoutLine?: (line: string) => void }) => {
    if (request.args.includes("-version")) {
      return { code: 0, signal: null, stdout: `${path.basename(request.command)} version n8.1.2\n`, stderrTail: "" };
    }
    if (request.args.includes("-encoders")) {
      return { code: 0, signal: null, stdout: " V....D libwebp              libwebp WebP image\n", stderrTail: "" };
    }
    if (request.args.includes("-filters")) {
      return { code: 0, signal: null, stdout: " .S scale            V->V       Scale.\n", stderrTail: "" };
    }
    if (request.command.endsWith("ffprobe")) {
      // The CLI measures the produced file after the encode, so the probe of the
      // temporary output must report what ffmpeg actually wrote.
      const measuring = temporaryOutput !== "" && request.args.at(-1) === temporaryOutput;
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify(
          measuring
            ? {
                streams: [{ codec_type: "video", codec_name: "webp", width: 3840, height: 1920, pix_fmt: "yuv420p", nb_frames: "1", avg_frame_rate: "0/0" }],
                format: { duration: "0", format_name: "webp_pipe" },
              }
            : {
                streams: [{ codec_type: "video", codec_name: "png", width: 8000, height: 4000, pix_fmt: "rgb24", nb_frames: "1", avg_frame_rate: "0/0" }],
                format: { duration: "0", format_name: "png_pipe" },
              },
        ),
        stderrTail: "",
      };
    }
    encodeArgs = request.args;
    temporaryOutput = request.args[request.args.length - 1] as string;
    request.onStdoutLine?.("progress=end");
    await writeFile(temporaryOutput, encoded);
    return { code: 0, signal: null, stdout: "", stderrTail: "" };
  };

  let signedRequest: Record<string, unknown> | undefined;
  const result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", source], transport, {
    fs: fsLike,
    runProcess: runProcess as unknown as NonNullable<CliRuntime["runProcess"]>,
    signedRawPut: async (request) => {
      signedRequest = request as unknown as Record<string, unknown>;
      return { status: 200 };
    },
  });

  try {
    assert.equal(result.code, 0, result.stdout);
    assert.match(String(encodeArgs[encodeArgs.indexOf("-vf") + 1]), /min\(3840,iw\)/);
    assert.equal(encodeArgs[encodeArgs.indexOf("-c:v") + 1], "libwebp");

    const declare = transport.calls.find((call) => call.path === "/api/media/uploads");
    assert.deepEqual((declare?.body as { filename: string; content_type: string; bytes: number }).content_type, "image/webp");
    assert.equal((declare?.body as { filename: string }).filename, "poster.webp");
    // The caller's name travels with the declaration so the server can derive a
    // non-colliding stored filename (poster.png.webp) and keep the handle.
    assert.equal((declare?.body as { source_filename?: string }).source_filename, "poster.png");
    assert.equal((declare?.body as { bytes: number }).bytes, encoded.length);
    assert.deepEqual(signedRequest?.body, encoded, "the source bytes must never reach the signed PUT");

    const envelope = JSON.parse(result.stdout) as {
      data: {
        id?: string;
        media_id?: string;
        operation: { result?: { media_id?: string } };
        upload: { filename: string; declared_filename: string; filename_source: string; content_type: string; source_filename?: string };
        transcode: { applied: boolean; width: number; height: number; source_width?: number; source_height?: number; dimensions_measured: boolean };
      };
      warnings: Array<{ code: string; message: string }>;
    };
    assert.equal(envelope.data.upload.content_type, "image/webp");
    assert.equal(envelope.data.upload.source_filename, "poster.png");
    // The envelope reports what the project now holds. Before this, `filename`
    // was the local post-transcode guess, so poster.png, poster.jpg and
    // poster.webp all reported poster.webp while the stored rows differed.
    assert.equal(envelope.data.upload.filename, "poster.png.webp");
    assert.equal(envelope.data.upload.declared_filename, "poster.webp");
    assert.equal(envelope.data.upload.filename_source, "server");
    assert.equal(envelope.data.transcode.source_width, 8000);
    assert.equal(envelope.data.transcode.source_height, 4000);
    const resized = envelope.warnings.find((warning) => warning.code === "image_resized");
    assert.ok(resized, "an image scaled to the 3840 px bound must say so in the envelope");
    assert.match(resized.message, /poster\.png was 8000x4000 and was scaled down to 3840x1920 to fit the 3840 px bound/);
    assert.equal(envelope.data.media_id, "med_AAAAAAAAAAAAAAAAAAAAAAAA");
    assert.equal(envelope.data.id, envelope.data.media_id);
    assert.equal(envelope.data.operation.result?.media_id, envelope.data.media_id);
    assert.equal(envelope.data.transcode.applied, true);
    assert.equal(envelope.data.transcode.width, 3840);
    assert.equal(envelope.data.transcode.height, 1920);
    assert.equal(
      envelope.data.transcode.dimensions_measured,
      true,
      "reported dimensions must be read back from the produced file",
    );

    await assert.rejects(() => stat(temporaryOutput), "the temporary transcode directory must be removed");
    assert.deepEqual(await readFile(source), sourceBytes, "the source file must be left untouched");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("media upload refuses a --content-type the bytes contradict before ffprobe, ffmpeg, or declare", async () => {
  resetFfmpegToolchainCache();
  const transport = memoryBackend();
  const configDir = await testTemp("media-mismatch-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const source = path.join(configDir, "photo.png");
  await writeFile(source, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]));
  let processRuns = 0;
  const runProcess = async () => {
    processRuns += 1;
    return { code: 0, signal: null, stdout: "", stderrTail: "" };
  };
  let signedPuts = 0;
  try {
    for (const extra of [[], ["--no-transcode"]]) {
      const result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", source, "--content-type", "video/mp4", ...extra], transport, {
        fs: fsLike,
        runProcess: runProcess as unknown as NonNullable<CliRuntime["runProcess"]>,
        signedRawPut: async () => {
          signedPuts += 1;
          return { status: 200 };
        },
      });
      assert.equal(result.code, ExitCode.Usage, result.stdout);
      const envelope = JSON.parse(result.stdout) as { ok: false; error: { code: string; detail: string } };
      assert.equal(envelope.error.code, "usage_error");
      assert.match(envelope.error.detail, /photo\.png was declared --content-type video\/mp4, but its bytes are a PNG image \(image\/png\)/);
      assert.match(envelope.error.detail, /Nothing was transcoded or uploaded/);
    }
    assert.equal(processRuns, 0, "neither ffprobe nor ffmpeg may run on a contradicted declaration");
    assert.equal(signedPuts, 0);
    assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

function byteStream(bytes: Uint8Array, split = 3) {
  return {
    async *[Symbol.asyncIterator]() {
      yield bytes.subarray(0, split);
      yield bytes.subarray(split);
    },
  };
}

test("media download writes the verified original rendition to --output or ./<id>.<ext> and never prints bytes", async () => {
  const bytes = lossyWebpFixture(1920, 1080);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const id = "med_GENERATEDAAAAAAAAAAAAAAA";
  const metadata = {
    id,
    filename: "generated-16x9-1a2b3c4d.webp",
    primitive: "image",
    content_type: "image/webp",
    operation_id: "op_GEN",
    sha256,
    bytes: bytes.length,
    width: 1920,
    height: 1080,
    revision: 1,
    state: "ready",
    created_at: "2026-08-14T17:00:00.000Z",
    updated_at: "2026-08-14T17:00:01.000Z",
  };
  const headers = {
    "content-type": "image/webp",
    "content-length": String(bytes.length),
    "content-disposition": `attachment; filename="${id}.webp"`,
    etag: `"${sha256}"`,
    "cache-control": "private, no-store",
  };
  const transport = new FakeTransport()
    .on("GET", `/api/media/${id}`, () => ({ status: 200, headers: { etag: '"1"' }, body: metadata }))
    .onDownload("GET", `/api/media/${id}/content`, () => ({ status: 200, headers, body: byteStream(bytes) }));
  const configDir = await testTemp("media-download-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const workDir = path.join(configDir, "work");
  await mkdir(workDir, { recursive: true });
  try {
    const defaulted = await withRuntime(["--json", "media", "download", id], transport, { fs: fsLike, cwd: () => workDir });
    assert.equal(defaulted.code, ExitCode.Success, defaulted.stdout);
    const envelope = JSON.parse(defaulted.stdout) as {
      ok: true;
      data: { media_id: string; id: string; path: string; bytes: number; sha256: string; content_type: string; filename: string; width: number; height: number; source_filename?: string };
    };
    assert.equal(envelope.data.path, path.join(workDir, `${id}.webp`));
    assert.equal(envelope.data.media_id, id);
    assert.equal(envelope.data.id, id);
    assert.equal(envelope.data.bytes, bytes.length);
    assert.equal(envelope.data.sha256, sha256);
    assert.equal(envelope.data.content_type, "image/webp");
    assert.equal(envelope.data.filename, "generated-16x9-1a2b3c4d.webp");
    assert.equal(envelope.data.source_filename, undefined, "a generated still declares no source_filename");
    assert.deepEqual(await readFile(envelope.data.path), bytes);
    assert.doesNotMatch(defaulted.stdout, /RIFF|WEBP|VP8X/, "no image bytes on stdout");
    const downloadCall = transport.calls.find((call) => call.path === `/api/media/${id}/content`);
    assert.equal(downloadCall?.method, "GET");
    assert.match(downloadCall?.headers?.authorization ?? "", /^Bearer /, "the content route needs the project bearer");

    const explicit = path.join(workDir, "hero.webp");
    const named = await withRuntime(["--json", "media", "download", id, "--output", explicit], transport, { fs: fsLike, cwd: () => workDir });
    assert.equal(named.code, ExitCode.Success, named.stdout);
    assert.deepEqual(await readFile(explicit), bytes);

    const human = await withRuntime(["--human", "media", "download", id, "--output", path.join(workDir, "again.webp")], transport, { fs: fsLike, cwd: () => workDir });
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(human.stdout, /Media downloaded/);
    assert.match(human.stdout, /size: 1920x1080/);
    assert.doesNotMatch(human.stdout, /RIFF|WEBP/);

    const directory = await withRuntime(["--json", "media", "download", id, "--output", workDir], transport, { fs: fsLike, cwd: () => workDir });
    assert.equal(directory.code, ExitCode.Usage, directory.stdout);

    const badId = await withRuntime(["--json", "media", "download", "scr_notmedia"], transport, { fs: fsLike, cwd: () => workDir });
    assert.equal(badId.code, ExitCode.Usage, badId.stdout);
    assert.equal(transport.calls.filter((call) => call.path.includes("scr_notmedia")).length, 0);

    // A body that does not hash to the metadata SHA-256 leaves no file behind.
    const tampered = new FakeTransport()
      .on("GET", `/api/media/${id}`, () => ({ status: 200, headers: { etag: '"1"' }, body: metadata }))
      .onDownload("GET", `/api/media/${id}/content`, () => ({
        status: 200,
        headers,
        body: byteStream(Buffer.concat([bytes.subarray(0, bytes.length - 1), Buffer.from([bytes[bytes.length - 1]! ^ 0xff])])),
      }));
    const corrupt = path.join(workDir, "corrupt.webp");
    const failed = await withRuntime(["--json", "media", "download", id, "--output", corrupt], tampered, { fs: fsLike, cwd: () => workDir });
    assert.notEqual(failed.code, ExitCode.Success);
    assert.match(failed.stdout, /SHA-256 did not match/);
    await assert.rejects(() => stat(corrupt));
    await assert.rejects(() => stat(`${corrupt}.${process.pid}.part`));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("feedback takes its kind from the route, carries no argv, and stays idempotent", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("feedback-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );

  try {
    const bug = await withRuntime(
      ["--json", "feedback", "bug", "Playlist stalls after pairing", "--body", "The screen shows the first page then freezes.", "--command", "screen pair"],
      transport,
      { fs: fsLike },
    );
    assert.equal(bug.code, 0, bug.stdout);

    const post = transport.calls.find((call) => call.path === "/api/feedback/bugs" && call.method === "POST");
    assert.ok(post, "the bug route must be selected by the command action");
    const body = post.body as { title: string; body: string; kind?: string; context?: Record<string, string> };
    assert.equal(body.kind, undefined, "the kind comes from the route, never the body");
    assert.equal(body.title, "Playlist stalls after pairing");
    assert.equal(body.context?.command, "screen pair");
    assert.equal(body.context?.cli_version, CLI_VERSION);
    assert.match(String(body.context?.platform), /^[a-z0-9]{1,16}\/[a-z0-9_]{1,16}$/);
    assert.deepEqual(Object.keys(body.context ?? {}).sort(), ["cli_version", "command", "platform"]);
    assert.ok(post.headers?.["idempotency-key"], "a write must carry an idempotency key");

    const envelope = JSON.parse(bug.stdout) as { ok: boolean; data: { id: string; kind: string } };
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.kind, "bug");

    // The feature action must select the other route with the same body shape.
    const feature = await withRuntime(
      ["--json", "feedback", "feature", "Add a dry-run flag", "--body", "It would help to preview a playlist change."],
      transport,
      { fs: fsLike },
    );
    assert.equal(feature.code, 0, feature.stdout);
    const featurePost = transport.calls.find((call) => call.path === "/api/feedback/features" && call.method === "POST");
    assert.ok(featurePost);
    assert.equal((featurePost.body as { context?: Record<string, string> }).context?.command, undefined);

    // Listing merges both routes newest-first and keeps each item's kind.
    const list = await withRuntime(["--json", "feedback", "list"], transport, { fs: fsLike });
    assert.equal(list.code, 0, list.stdout);
    const listed = JSON.parse(list.stdout) as { data: { items: Array<{ kind: string; id: string }> } };
    assert.deepEqual(listed.data.items.map((item) => item.kind).sort(), ["bug", "feature"]);

    const narrowed = await withRuntime(["--json", "feedback", "list", "--kind", "bug"], transport, { fs: fsLike });
    const narrowedItems = (JSON.parse(narrowed.stdout) as { data: { items: Array<{ kind: string }> } }).data.items;
    assert.deepEqual(narrowedItems.map((item) => item.kind), ["bug"]);

    // No update or delete surface exists for an immutable submission.
    for (const argv of [["feedback", "update", "fb_x"], ["feedback", "delete", "fb_x"]]) {
      const rejected = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
      assert.equal(rejected.code, 2, rejected.stdout);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("feedback refuses a --command that could carry an argument value", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("feedback-command-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    for (const value of [
      "media upload ./poster.png",
      "screen pair ABC234",
      "media show med_AAAAAAAAAAAAAAAAAAAAAAAA",
      "auth revoke --token=eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_a_b",
    ]) {
      const result = await withRuntime(
        ["--json", "feedback", "bug", "Title", "--body", "Body", `--command=${value}`],
        transport,
        { fs: fsLike },
      );
      assert.equal(result.code, 2, `${value} must be rejected: ${result.stdout}`);
      assert.equal(transport.calls.filter((call) => call.path.startsWith("/api/feedback")).length, 0);
      const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string } };
      assert.equal(envelope.error.code, "usage_error");
      assert.match(envelope.error.detail, /command path only/);
      assert.ok(!envelope.error.detail.includes("sr_live"), "the rejected value must not be echoed back");
    }

    // A valueless --command must fail rather than quietly dropping the context.
    const valueless = await withRuntime(
      ["--json", "feedback", "bug", "Title", "--body", "Body", "--command", "--json"],
      transport,
      { fs: fsLike },
    );
    assert.equal(valueless.code, 2, valueless.stdout);
    assert.match(JSON.parse(valueless.stdout).error.detail as string, /--command requires a value|--json may be supplied only once/);

    // --no-context suppresses the diagnostic envelope entirely.
    const quiet = await withRuntime(
      ["--json", "feedback", "bug", "Title", "--body", "Body", "--no-context"],
      transport,
      { fs: fsLike },
    );
    assert.equal(quiet.code, 0, quiet.stdout);
    const post = transport.calls.find((call) => call.path === "/api/feedback/bugs" && call.method === "POST");
    assert.equal((post?.body as { context?: unknown }).context, undefined);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a rate-limited submission surfaces Retry-After instead of a bare 429", async () => {
  // A bare transport, because the first registered route wins in the fake and
  // memoryBackend() already binds a successful feedback route.
  const transport = new FakeTransport();
  transport.on("POST", "/api/feedback/bugs", () => ({
    status: 429,
    headers: { "retry-after": "180", "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/rate-limited",
      title: "Rate limited",
      status: 429,
      detail: "This project reached the feedback submission limit.",
      code: "rate_limited",
      hint: "Too many requests. Wait before retrying.",
    },
  }));
  const configDir = await testTemp("feedback-429-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    const result = await withRuntime(
      ["--json", "feedback", "bug", "Title", "--body", "Body"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 7, `rate limiting must use the RateLimited exit code: ${result.stdout}`);
    const envelope = JSON.parse(result.stdout) as {
      error: { code: string; detail: string; retry_after_seconds: number; next?: { reason: string }; hint?: string };
    };
    assert.equal(envelope.error.code, "rate_limited");
    assert.equal(envelope.error.retry_after_seconds, 180);
    assert.match(envelope.error.detail, /Retry-After is 180 seconds/);
    assert.equal(envelope.error.hint, "Too many requests. Wait before retrying.");

    const human = await withRuntime(["--human", "feedback", "bug", "Title", "--body", "Body"], transport, { fs: fsLike });
    assert.match(human.stderr, /retry_after_seconds: 180/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

async function withTokenConfig(
  transport: FakeTransport,
  argv: string[],
  extra?: Partial<CliRuntime>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const configDir = await testTemp("credits-cfg-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    return await withRuntime(argv, transport, { fs: fsLike, ...extra });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

function projectRecord(): Record<string, unknown> {
  return {
    content_limit_bytes: 0,
    created_at: "2026-08-14T17:00:00.000Z",
    id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    name: "Office Screens",
    organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA",
    organization_name: "Example organization",
    reserved_bytes: 0,
    revision: 1,
    screen_count: 0,
    screen_limit: 100,
    status: "active",
    updated_at: "2026-08-14T17:00:00.000Z",
    used_bytes: 0,
  };
}

function projectShowTransport(opts?: { header?: string; remaining?: number; low?: string }): FakeTransport {
  const transport = new FakeTransport();
  const headers: Record<string, string> = { "x-request-id": "req_project" };
  if (opts?.header !== undefined) {
    headers["ScreenRig-Credits-Remaining"] = opts.header;
  }
  if (opts?.low !== undefined) {
    headers["ScreenRig-Credits-Low"] = opts.low;
  }
  transport.on("GET", "/api/project", () => ({
    status: 200,
    headers,
    body: projectRecord(),
  }));
  return transport;
}

test("project show reports the token as presence and turns credit headers into no warning", async () => {
  const transport = projectShowTransport({ header: "0", low: "true", remaining: 0 });
  // Random request IDs can contain a forbidden billing abbreviation by chance.
  const json = await withTokenConfig(transport, ["--json", "--request-id", "req_credit_remaining_fixture0001", "project", "show"]);
  assert.equal(json.code, 0, json.stdout);
  const envelope = JSON.parse(json.stdout) as {
    ok: boolean;
    data: { token_present: boolean };
    warnings: Array<{ code: string; message: string }>;
  };
  assert.equal(envelope.ok, true);
  // ENG-5821: the credential is reported as presence, never as a token shape.
  assert.equal(envelope.data.token_present, true);
  assert.doesNotMatch(json.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|tokidAAAA/);
  // Nothing a project does spends credit: the credit headers raise no warning.
  assert.deepEqual(envelope.warnings, []);

  const human = await withTokenConfig(transport, ["--human", "project", "show"]);
  assert.equal(human.code, 0, human.stdout);
  assert.match(human.stdout, /^token: present$/m);
  assert.doesNotMatch(human.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|tokidAAAA/);
  assert.doesNotMatch(human.stdout, /credit|warning/i);
});

test("a credit header never becomes a warning on a failed request", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/project", () => ({
    status: 500,
    headers: { "ScreenRig-Credits-Remaining": "0", "ScreenRig-Credits-Low": "true" },
    body: { code: "internal", title: "Internal error", detail: "Try again.", status: 500 },
  }));
  const json = await withTokenConfig(transport, ["--json", "project", "show"]);
  const envelope = JSON.parse(json.stdout) as { ok: boolean; warnings?: Array<{ code: string }> };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.warnings?.some((item) => item.code === "credits_low") ?? false, false, json.stdout);
});

function invitationRecord() {
  return {
    id: "inv_AAAAAAAAAAAAAAAAAAAAAAAA",
    kind: "project_member",
    delivery: "email",
    status: "queued",
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    created_at: "2026-08-14T17:00:00.000Z",
    expires_at: "2026-08-15T17:00:00.000Z",
  };
}

function inviteTransport(): FakeTransport {
  const transport = new FakeTransport();
  transport.on("POST", "/api/invitations", (req) => ({
    status: 201,
    headers: { "cache-control": "private, no-store", "x-request-id": req.headers?.["x-request-id"] ?? "req_invite" },
    body: { invitations: [invitationRecord()] },
  }));
  return transport;
}

test("invitations create refuses --link with --email instead of dropping the address", async () => {
  for (const argv of [["--link", "--email", "guest@example.com"], []]) {
    const transport = new FakeTransport();
    const result = await withAuthenticatedRuntime(["--json", "invitations", "create", ...argv], transport);
    try {
      assert.equal(result.code, ExitCode.Usage, result.stdout);
      assert.match(JSON.parse(result.stdout).error.detail, argv.length ? /--link cannot be used with --email|--email cannot be used with --link/ : /exactly one of --email or --link/);
      assert.equal(transport.calls.length, 0);
    } finally {
      await rm(result.configDir, { recursive: true, force: true });
    }
  }
});

test("invitations create --link emits its secret once in the selected format and never persists or logs it", async () => {
  for (const mode of ["--json", "--human"]) {
    const secret = "L".repeat(43);
    const url = new URL("https://screenrig.ai/dashboard/invite");
    url.hash = `token=${secret}`;
    const { logger, events } = createMemoryLogger({ command: ["invitations", "create"] });
    const transport = new FakeTransport().on("POST", "/api/invitations", () => ({
      status: 201,
      headers: { "cache-control": "private, no-store" },
      body: { invitations: [{ ...invitationRecord(), delivery: "link", status: "issued", url: url.href }] },
    }));
    const result = await withAuthenticatedRuntime(
      [mode, "invitations", "create", "--link"],
      transport,
      { logger },
    );
    try {
      assert.equal(result.code, ExitCode.Success);
      assert.deepEqual(transport.calls.at(-1)?.body, { kind: "project_member", delivery: "link" });
      assert.equal(result.stdout.split(url.href).length - 1, 1, "only the selected output carries the URL");
      assert.equal(result.stdout.split(secret).length - 1, 1, "no second copy of the credential appears");
      assert.equal(result.stderr.includes(secret), false, "stderr must not carry invitation credentials");
      assert.equal(events.some(event => event.kind === "http" && event.phase === "response"), true);
      assert.equal(JSON.stringify(events).includes(secret), false, "operation logs must redact link invitations");
      async function checkSavedFiles(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const filename = path.join(directory, entry.name);
          if (entry.isDirectory()) await checkSavedFiles(filename);
          else assert.equal((await readFile(filename, "utf8")).includes(secret), false, "config and recovery ledger must not retain invitation credentials");
        }
      }
      await checkSavedFiles(result.configDir);
    } finally {
      await rm(result.configDir, { recursive: true, force: true });
    }
  }
});

test("unified ad-buyer invitations preserve scope, filter listings, and revoke the selected invitation", async () => {
  const advertising = { screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"], policy: "review_required" };
  let invitation = { ...invitationRecord(), kind: "ad_buyer", advertising };
  const headers = { "cache-control": "private, no-store" };
  const transport = new FakeTransport()
    .on("POST", "/api/invitations", request => {
      assert.deepEqual(request.body, {
        kind: "ad_buyer", delivery: "email", emails: ["buyer@example.com", "second@example.com"], advertising,
      });
      return { status: 201, headers, body: { invitations: [invitation] } };
    })
    .on("GET", "/api/invitations", request => {
      const matches = request.query?.kind === invitation.kind && request.query?.status === invitation.status;
      return { status: 200, headers, body: { items: matches ? [invitation] : [], next_cursor: "" } };
    })
    .on("POST", `/api/invitations/${invitation.id}/revoke`, request => {
      assert.ok(request.headers?.["idempotency-key"]);
      invitation = { ...invitation, status: "revoked" };
      return { status: 204, headers, body: undefined };
    });
  const created = await withAuthenticatedRuntime([
    "--json", "invitations", "create", "--kind", "ad-buyer", "--email", "buyer@example.com,second@example.com",
    "--screen-id", "scr_TEST", "--slot-id", "ads_TEST", "--policy", "review_required",
  ], transport);
  assert.equal(created.code, ExitCode.Success, created.stdout);
  assert.deepEqual(JSON.parse(created.stdout).data.invitations[0].advertising, advertising);
  const queued = await withAuthenticatedRuntime(["--json", "invitations", "list", "--kind", "ad-buyer", "--status", "queued"], transport);
  assert.equal(queued.code, ExitCode.Success, queued.stdout);
  assert.deepEqual(JSON.parse(queued.stdout).data, { items: [invitation], next_cursor: "" });
  const revoked = await withAuthenticatedRuntime(["--json", "invitations", "revoke", invitation.id], transport);
  assert.equal(revoked.code, ExitCode.Success, revoked.stdout);
  assert.deepEqual(JSON.parse(revoked.stdout).data, { id: invitation.id, status: "revoked" });
  const after = await withAuthenticatedRuntime(["--json", "invitations", "list", "--kind", "ad-buyer", "--status", "queued"], transport);
  assert.equal(after.code, ExitCode.Success, after.stdout);
  assert.deepEqual(JSON.parse(after.stdout).data.items, []);
  for (const result of [created, queued, revoked, after]) await rm(result.configDir, { recursive: true, force: true });
});

test("invitations create posts an idempotent request for the current project and reports request status, not delivery", async () => {
  const configDir = await testTemp("invite-cfg-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const transport = inviteTransport();
  try {
    const json = await withAuthenticatedRuntime(["--json", "invitations", "create", "--email", "guest@example.com"], transport, { fs: fsLike });
    assert.equal(json.code, ExitCode.Success, json.stdout);
    const sent = transport.calls.at(-1);
    assert.equal(sent?.method, "POST");
    assert.equal(sent?.path, "/api/invitations");
    assert.match(sent?.headers?.authorization ?? "", /^Bearer eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
    assert.ok(sent?.headers?.["idempotency-key"], "invite must carry an Idempotency-Key");
    assert.deepEqual(sent?.body, { kind: "project_member", delivery: "email", emails: ["guest@example.com"] });
    const envelope = JSON.parse(json.stdout) as { ok: boolean; data: Record<string, unknown> };
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data, { invitations: [invitationRecord()] });
    assert.doesNotMatch(json.stdout, /guest@example\.com|eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);

  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("invitations create surfaces the outstanding-invitation cap without retrying", async () => {
  const configDir = await testTemp("invite-cap-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const transport = new FakeTransport();
  let calls = 0;
  transport.on("POST", "/api/invitations", () => {
    calls += 1;
    return {
      status: 409,
      headers: { "content-type": "application/problem+json" },
      body: {
        type: "https://screenrig.ai/problems/invitation-limit-reached",
        title: "Invitation limit reached",
        status: 409,
        code: "invitation_limit_reached",
        detail: "At most 50 invitations may be outstanding; a slot frees when one is accepted, expired, or permanently failed.",
      },
    };
  });
  try {
    const result = await withAuthenticatedRuntime(["--json", "invitations", "create", "--email", "guest@example.com"], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Conflict, result.stdout);
    const envelope = JSON.parse(result.stdout) as { ok: boolean; error: { code: string; status: number; detail: string } };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "invitation_limit_reached");
    assert.equal(envelope.error.status, 409);
    assert.equal(calls, 1, "a cap refusal must not be retried automatically");
    assert.doesNotMatch(result.stdout, /guest@example\.com/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("invitations create reuses its saved idempotency key after an ambiguous failure", async () => {
  const configDir = await testTemp("invite-retry-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const transport = new FakeTransport();
  let calls = 0;
  transport.on("POST", "/api/invitations", (req) => {
    calls += 1;
    if (calls === 1) throw networkError("connection reset by peer");
    return {
      status: 201,
      headers: { "cache-control": "private, no-store", "x-request-id": req.headers?.["x-request-id"] ?? "req_invite" },
      body: { invitations: [invitationRecord()] },
    };
  });
  try {
    const failed = await withAuthenticatedRuntime(["--json", "invitations", "create", "--email", "guest@example.com"], transport, { fs: fsLike });
    assert.equal(failed.code, ExitCode.Network, failed.stdout);
    const failedEnvelope = JSON.parse(failed.stdout) as { error: { code: string }; warnings: Array<{ code: string }> };
    assert.equal(failedEnvelope.error.code, "transport_error");
    assert.ok(failedEnvelope.warnings.some((warning) => warning.code === "write_recovery_saved"), failed.stdout);
    const firstKey = transport.calls.at(-1)?.headers?.["idempotency-key"];
    assert.ok(firstKey);

    // The identical rerun reuses the saved key, so the server replays instead
    // of sending a second invitation or consuming another slot.
    const retried = await withAuthenticatedRuntime(["--json", "invitations", "create", "--email", "guest@example.com"], transport, { fs: fsLike });
    assert.equal(retried.code, ExitCode.Success, retried.stdout);
    assert.equal(transport.calls.at(-1)?.headers?.["idempotency-key"], firstKey);
    assert.equal(calls, 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("invitations create validates --email before any network call without echoing it", async () => {
  const transport = new FakeTransport();
  const missing = await withAuthenticatedRuntime(["--json", "invitations", "create"], transport);
  assert.equal(missing.code, ExitCode.Usage, missing.stdout);

  const malformed = await withAuthenticatedRuntime(
    ["--json", "invitations", "create", "--email", "Private Person <guest@example.com>"],
    transport,
  );
  assert.equal(malformed.code, ExitCode.Usage, malformed.stdout);
  assert.doesNotMatch(malformed.stdout, /Private Person|guest@example\.com/);
  assert.equal(transport.calls.length, 0);

  await rm(missing.configDir, { recursive: true, force: true });
  await rm(malformed.configDir, { recursive: true, force: true });
});

test("dashboard reset-sign-in posts an unauthenticated idempotent request and reports accepted, not delivery", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/sign-in-resets", () => ({
    status: 202,
    headers: { "cache-control": "private, no-store", "x-request-id": "req_recover" },
    body: { status: "accepted" },
  }));
  const json = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], transport);
  try {
    assert.equal(json.code, ExitCode.Success, json.stdout);
    assert.equal(transport.calls.length, 1, "recovery must not enroll, verify a credential, or open a dashboard");
    const sent = transport.calls.at(-1);
    assert.equal(sent?.method, "POST");
    assert.equal(sent?.path, "/api/sign-in-resets");
    assert.equal(sent?.headers?.authorization, undefined, "recovery must never send a credential");
    assert.ok(sent?.headers?.["idempotency-key"], "recovery must carry an Idempotency-Key");
    assert.deepEqual(sent?.body, { email: "owner@example.com" });
    const envelope = JSON.parse(json.stdout) as { ok: boolean; data: Record<string, unknown>; request_id?: string };
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data, { status: "accepted" });
    assert.equal(envelope.request_id, "req_recover");
    assert.doesNotMatch(json.stdout, /owner@example\.com|eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|https?:\/\//);
  } finally {
    await rm(json.configDir, { recursive: true, force: true });
  }

  const outputs: string[] = [];
  for (const email of ["owner@example.com", "unknown@example.com"]) {
    const human = await withRuntime(["--human", "dashboard", "reset-sign-in", "--email", email], transport);
    try {
      assert.equal(human.code, ExitCode.Success);
      outputs.push(human.stdout.replace(/^request_id:.*(?:\n|$)/gm, ""));
      assert.equal(human.stdout.includes(email), false);
      assert.doesNotMatch(human.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_|https?:\/\//);
    } finally {
      await rm(human.configDir, { recursive: true, force: true });
    }
  }
  assert.equal(outputs[0], outputs[1], "sign-in reset must not reveal whether an address is known");
});

test("dashboard reset-sign-in never sends a stored credential and leaves credential state untouched", async () => {
  const configDir = await testTemp("recover-credential-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const configPath = path.join(configDir, "screenrig", "config.json");
  const token = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  await writeConfigAtomic(configPath, {
    api_url: "https://api.screenrig.ai",
    token,
    project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
    agent_id: TEST_AGENT.id,
  }, fsLike);
  const transport = new FakeTransport();
  transport.on("POST", "/api/sign-in-resets", () => ({
    status: 202,
    headers: { "cache-control": "private, no-store" },
    body: { status: "accepted" },
  }));
  try {
    const result = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.equal(transport.calls.length, 1, result.stdout);
    assert.equal(transport.calls.at(-1)?.headers?.authorization, undefined);
    const after = await readConfigFile(configPath, fsLike);
    assert.equal(after?.token, token);
    assert.equal(after?.project_id, "prj_AAAAAAAAAAAAAAAAAAAAAAAA");
    assert.equal(after?.pending_writes, undefined);
    assert.equal(after?.enrollment, undefined);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("dashboard reset-sign-in reuses its saved idempotency key after an ambiguous failure on a fresh install", async () => {
  const configDir = await testTemp("recover-retry-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const transport = new FakeTransport();
  let calls = 0;
  transport.on("POST", "/api/sign-in-resets", () => {
    calls += 1;
    if (calls === 1) throw networkError("connection reset by peer");
    return {
      status: 202,
      headers: { "cache-control": "private, no-store" },
      body: { status: "accepted" },
    };
  });
  try {
    const failed = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], transport, { fs: fsLike });
    assert.equal(failed.code, ExitCode.Network, failed.stdout);
    const failedEnvelope = JSON.parse(failed.stdout) as { error: { code: string }; warnings: Array<{ code: string }> };
    assert.equal(failedEnvelope.error.code, "transport_error");
    assert.ok(failedEnvelope.warnings.some((warning) => warning.code === "write_recovery_saved"), failed.stdout);
    const firstKey = transport.calls.at(-1)?.headers?.["idempotency-key"];
    assert.ok(firstKey);

    const retried = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], transport, { fs: fsLike });
    assert.equal(retried.code, ExitCode.Success, retried.stdout);
    assert.equal(transport.calls.at(-1)?.headers?.["idempotency-key"], firstKey);
    assert.equal(calls, 2);
    const configPath = path.join(configDir, "screenrig", "config.json");
    const config = await readConfigFile(configPath, fsLike);
    assert.equal(config?.token, undefined, "recovery must not enroll or store a credential");
    assert.equal(config?.pending_writes, undefined, "a completed recovery clears its retry ledger entry");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("dashboard reset-sign-in validates --email before any network call without echoing it", async () => {
  const transport = new FakeTransport();
  const missing = await withRuntime(["--json", "dashboard", "reset-sign-in"], transport);
  assert.equal(missing.code, ExitCode.Usage, missing.stdout);
  assert.equal(transport.calls.length, 0);

  const malformed = await withRuntime(
    ["--json", "dashboard", "reset-sign-in", "--email", "Owner <owner@example.com>"],
    transport,
  );
  assert.equal(malformed.code, ExitCode.Usage, malformed.stdout);
  assert.doesNotMatch(malformed.stdout, /Owner|owner@example\.com/);
  assert.equal(transport.calls.length, 0);

  await rm(missing.configDir, { recursive: true, force: true });
  await rm(malformed.configDir, { recursive: true, force: true });
});

test("dashboard reset-sign-in rejects a response that deviates from the closed accepted contract", async () => {
  const extraField = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 202,
    headers: { "cache-control": "private, no-store" },
    body: { status: "accepted", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA" },
  }));
  const withExtra = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], extraField);
  assert.equal(withExtra.code, ExitCode.Usage, withExtra.stdout);
  assert.doesNotMatch(withExtra.stdout, /prj_AAAAAAAAAAAAAAAAAAAAAAAA/);

  const wrongStatus = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 202,
    headers: { "cache-control": "private, no-store" },
    body: { status: "queued" },
  }));
  const withWrong = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], wrongStatus);
  assert.equal(withWrong.code, ExitCode.Usage, withWrong.stdout);

  const missingPolicy = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 202,
    headers: {},
    body: { status: "accepted" },
  }));
  const withPolicy = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], missingPolicy);
  assert.equal(withPolicy.code, ExitCode.Unexpected, withPolicy.stdout);
  assert.match(withPolicy.stdout, /write_recovery_saved/);
  assert.match(withPolicy.stdout, /private, no-store/);

  await rm(withExtra.configDir, { recursive: true, force: true });
  await rm(withWrong.configDir, { recursive: true, force: true });
  await rm(withPolicy.configDir, { recursive: true, force: true });
});

test("dashboard reset-sign-in surfaces server validation, key mismatch, and rate limits unchanged", async () => {
  const invalid = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 400,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/invalid-request",
      title: "Invalid request",
      status: 400,
      code: "invalid_request",
      detail: "email is malformed",
    },
  }));
  const invalidResult = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], invalid);
  assert.equal(invalidResult.code, ExitCode.Client, invalidResult.stdout);
  const invalidEnvelope = JSON.parse(invalidResult.stdout) as { error: { code: string; detail: string; next?: unknown } };
  assert.equal(invalidEnvelope.error.code, "invalid_request");
  assert.equal(invalidEnvelope.error.detail, "email is malformed");
  assert.equal(invalidEnvelope.error.next, undefined);

  const mismatch = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 409,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/idempotency-key-conflict",
      title: "Idempotency key conflict",
      status: 409,
      code: "idempotency_key_conflict",
      detail: "this key was already used by a different request",
    },
  }));
  const mismatchResult = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], mismatch);
  assert.equal(mismatchResult.code, ExitCode.Conflict, mismatchResult.stdout);
  const mismatchEnvelope = JSON.parse(mismatchResult.stdout) as { error: { code: string; detail: string } };
  assert.equal(mismatchEnvelope.error.code, "idempotency_key_conflict");
  assert.equal(mismatchEnvelope.error.detail, "this key was already used by a different request");

  const limited = new FakeTransport().on("POST", "/api/sign-in-resets", () => ({
    status: 429,
    headers: { "content-type": "application/problem+json", "retry-after": "30" },
    body: {
      type: "https://screenrig.ai/problems/rate-limited",
      title: "Too many requests",
      status: 429,
      code: "rate_limited",
      detail: "too many recovery requests",
    },
  }));
  const limitedResult = await withRuntime(["--json", "dashboard", "reset-sign-in", "--email", "owner@example.com"], limited);
  assert.equal(limitedResult.code, ExitCode.RateLimited, limitedResult.stdout);
  const limitedEnvelope = JSON.parse(limitedResult.stdout) as { error: { code: string; retry_after_seconds?: number } };
  assert.equal(limitedEnvelope.error.code, "rate_limited");
  assert.equal(limitedEnvelope.error.retry_after_seconds, 30);

  await rm(invalidResult.configDir, { recursive: true, force: true });
  await rm(mismatchResult.configDir, { recursive: true, force: true });
  await rm(limitedResult.configDir, { recursive: true, force: true });
});

test("a storage quota rejection stops with delete-or-upgrade guidance and the usage command", async () => {
  // A custom storage ceiling is checked before the 1 GiB transport bound.
  const transport = new FakeTransport();
  transport.on("POST", "/api/media/uploads", () => ({
    status: 413,
    headers: { "content-type": "application/problem+json" },
    body: {
      type: "https://screenrig.ai/problems/quota-exceeded",
      title: "Project content quota is exceeded",
      status: 413,
      detail: "This upload would exceed the project storage quota.",
      code: "quota_exceeded",
    },
  }));
  const configDir = await testTemp("media-quota-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "pixel.png");
  await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]));
  try {
    const result = await withRuntime(
      ["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 8, `413 maps to the Client exit code: ${result.stdout}`);
    const envelope = JSON.parse(result.stdout) as {
      error: { code: string; status: number; next?: { command: string; reason: string } };
    };
    assert.equal(envelope.error.code, "quota_exceeded");
    assert.equal(envelope.error.status, 413);
    assert.equal(envelope.error.next?.command, "screenrig billing usage");
    assert.match(String((envelope.error as { hint?: string }).hint), /Storage is full[\s\S]*delete media/);
    assert.doesNotMatch(result.stdout, /credit|payment/i);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a 402 from an older server stops the retry and names no pay command", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/media/uploads", () => ({
    status: 402,
    headers: { "content-type": "application/problem+json" },
    body: { type: "https://screenrig.ai/problems/payment-required", title: "Refused", status: 402, detail: "The server refused this request.", code: "payment_required" },
  }));
  const configDir = await testTemp("media-payment-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "pixel.png");
  await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]));
  try {
    const result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"], transport, { fs: fsLike });
    assert.equal(result.code, 8, `402 maps to the Client exit code: ${result.stdout}`);
    const envelope = JSON.parse(result.stdout) as { error: { code: string; status: number; hint?: string; next?: unknown } };
    assert.equal(envelope.error.code, "payment_required");
    assert.equal(envelope.error.status, 402);
    assert.match(String(envelope.error.hint), /card or x402 machine payment, in US dollars/);
    assert.equal(envelope.error.next, undefined);
    assert.doesNotMatch(result.stdout, /credit|wallet|prepaid|billing balance|mcr/i);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("a 429 says to wait Retry-After once, and a credit header adds no warning", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/project", () => ({
    status: 429,
    headers: {
      "content-type": "application/problem+json", "retry-after": "1234",
      ratelimit: '"api-request-org";r=0;t=1234', "ratelimit-policy": '"api-request-org";q=300;w=3600',
      "ScreenRig-Credits-Remaining": "0", "ScreenRig-Credits-Low": "true",
    },
    body: { type: "https://screenrig.ai/problems/rate-limited", title: "Too many requests", status: 429, detail: "The organization's agent requests for this hour are spent.", code: "rate_limited" },
  }));
  const result = await withTokenConfig(transport, ["--json", "project", "show"]);
  assert.equal(result.code, ExitCode.RateLimited, result.stdout);
  const envelope = JSON.parse(result.stdout) as { error: { code: string; retry_after_seconds?: number; hint?: string; next?: { command: string } }; warnings?: Array<{ code: string }> };
  assert.equal(envelope.error.code, "rate_limited");
  assert.equal(envelope.error.retry_after_seconds, 1234);
  assert.match(String(envelope.error.hint), /Wait 1234 seconds[\s\S]*do not retry in a loop/);
  assert.equal(envelope.error.next?.command, "screenrig billing usage");
  assert.equal(envelope.warnings?.some((item) => item.code === "credits_low") ?? false, false, result.stdout);
  assert.equal(transport.calls.length, 1, "a 429 is not retried by the client");
});

test("media upload validates transcode flags even when transcoding is off", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("media-flags-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "pixel.png");
  await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]));
  try {
    for (const bad of [["--webp-quality", "500"], ["--codec", "vp9"], ["--max-edge", "99999"], ["--max-fps", "0"], ["--max-fps", "oops"], ["--max-edge"], ["--preset"], ["--preset", "unknown"], ["--preset", "signage-1080p30"], ["--no-audio"], ["--no-audio=false"]]) {
      const result = await withRuntime(
        ["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode", ...bad],
        transport,
        { fs: fsLike },
      );
      assert.equal(result.code, 2, `${bad.join(" ")} must be rejected under --no-transcode: ${result.stdout}`);
      assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 0);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("media upload warns on a low-information filename without blocking the upload", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("media-filename-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "video.mp4");
  await writeFile(file, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  try {
    const result = await withRuntime(
      ["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"],
      transport,
      {
        fs: fsLike,
        signedRawPut: async () => ({ status: 200 }),
      },
    );
    assert.equal(result.code, 0, result.stdout);
    const envelope = JSON.parse(result.stdout) as {
      ok: boolean;
      data: { id?: string; media_id?: string; operation: { result?: { media_id?: string } } };
      warnings: Array<{ code: string; message: string }>;
    };
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.media_id, "med_AAAAAAAAAAAAAAAAAAAAAAAA");
    assert.equal(envelope.data.id, envelope.data.media_id);
    assert.equal(envelope.data.operation.result?.media_id, envelope.data.media_id);
    const warning = envelope.warnings.find((item) => item.code === "generic_filename");
    assert.ok(warning, result.stdout);
    assert.match(warning.message, /video\.mp4/);
    assert.equal(transport.calls.filter((call) => call.path === "/api/media/uploads").length, 1);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("media upload rerun returns the existing media instead of uploading again, and reports stage timing", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("media-reuse-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "lobby-loop.mp4");
  await writeFile(file, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  const upload = async (...extra: string[]) => {
    const result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode", ...extra], transport, { fs: fsLike, signedRawPut: async () => ({ status: 200 }) });
    assert.equal(result.code, 0, result.stdout);
    return JSON.parse(result.stdout).data as { media_id: string; reused: boolean; operation: { state: string }; timing: Record<string, number> };
  };
  const declares = () => transport.calls.filter((call) => call.path === "/api/media/uploads").length;
  try {
    const first = await upload();
    assert.equal(first.reused, false);
    assert.deepEqual(Object.keys(first.timing), ["prepare_ms", "declare_ms", "transfer_ms", "commit_ms", "processing_ms"]);
    const second = await upload();
    assert.equal(second.reused, true);
    assert.equal(second.media_id, first.media_id);
    assert.equal(second.operation.state, "succeeded");
    assert.deepEqual(Object.keys(second.timing), ["prepare_ms"]);
    assert.equal(declares(), 1);
    // A different tag is a different upload.
    assert.equal((await upload("--tag", "Lobby")).reused, false);
    assert.equal(declares(), 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("limits help states the request caps a minute and an hour, live agents, what is not counted, and the storage limit", () => {
  const text = LIMITS_HELP;
  assert.match(text, /Requests are never charged/);
  assert.match(text, /60 and 120 on Standard, 60 and 240 on Plus, 60 and 720 on\s+Education and Premium, 300 and 10,000 on Enterprise/);
  assert.match(text, /1 on Standard, 5 on Plus, 25 on\s+Education and Premium, no cap on Enterprise/);
  assert.match(text, /409 agent_limit_exceeded: disconnect an agent nobody\s+uses/);
  assert.match(text, /1 person, Plus 5, Premium 25 and Education 60/);
  assert.match(text, /none, Plus 3, Premium and Education 10/);
  assert.match(text, /409 member_limit_reached/);
  assert.match(text, /409 service_client_limit_reached/);
  assert.match(text, /429 rate_limited with retry_after_seconds/);
  assert.match(text, /never loop/);
  assert.match(text, /Not counted: card data and key\/value writes and deletes/);
  assert.match(text, /listen streams/);
  assert.match(text, /413\s+quota_exceeded/);
  assert.match(text, /screenrig billing usage/);
  assert.match(text, /media upload-batch/);
  assert.doesNotMatch(text, /credit|billed|metered|402|payment|\$|monthly|per GB/i);
  assert.match(commandHelp(["feedback", "list"]).usage, /--kind <bug\|feature>/);

  // Maintainer AGENTS.md and README navigation do not duplicate the CLI help
  // rate card. Behavior and customer command help are validated above.

});

test("a credit header adds no warning beside generic_filename", async () => {
  const transport = memoryBackend();
  transport.extraResponseHeaders = { "ScreenRig-Credits-Remaining": "999", "ScreenRig-Credits-Low": "true" };
  const configDir = await testTemp("media-filename-credits-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "video.mp4");
  await writeFile(file, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  try {
    const result = await withRuntime(
      ["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"],
      transport,
      {
        fs: fsLike,
        signedRawPut: async () => ({ status: 200 }),
      },
    );
    assert.equal(result.code, 0, result.stdout);
    const envelope = JSON.parse(result.stdout) as { ok: boolean; warnings: Array<{ code: string }> };
    assert.equal(envelope.ok, true);
    assert.ok(envelope.warnings.some((item) => item.code === "generic_filename"), result.stdout);
    assert.equal(envelope.warnings.some((item) => item.code === "credits_low"), false, result.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("control-plane KV writes use binary-safe OpenAPI payloads and idempotency", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("kv-contract-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "kv.bin");
  await writeFile(file, Buffer.from([0, 255, 1]));
  try {
    let result = await withRuntime(
      ["--json", "kv", "set", "settings", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--json-value", '{"z":1,"a":{"z":2,"a":3}}'],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 0, result.stdout);
    let call = transport.calls.at(-1);
    assert.deepEqual(call?.body, {
      value_base64: Buffer.from('{"a":{"a":3,"z":2},"z":1}').toString("base64"),
      content_type: "application/json",
    });
    assert.ok(call?.headers?.["idempotency-key"]);
    let envelope = JSON.parse(result.stdout) as { ok: true; data: { content_type: string; bytes: number; sha256: string; revision: number } };
    assert.equal(envelope.data.content_type, "application/json");
    assert.equal(envelope.data.revision, 1);
    assert.match(envelope.data.sha256, /^[a-f0-9]{64}$/);

    result = await withRuntime(
      ["--json", "kv", "set", "binary", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--file", file, "--content-type", "application/x.custom; Version=1"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 0, result.stdout);
    call = transport.calls.at(-1);
    assert.deepEqual(call?.body, { value_base64: "AP8B", content_type: "application/x.custom; Version=1" });

    result = await withRuntime(
      ["--json", "kv", "set", "encoded", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--value-base64", "AP8B", "--content-type", "application/octet-stream"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { value_base64: "AP8B", content_type: "application/octet-stream" });

    result = await withRuntime(["--json", "kv", "list", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    envelope = JSON.parse(result.stdout) as typeof envelope;
    const listData = (envelope as unknown as { data: { items: Array<Record<string, unknown>> } }).data.items;
    assert.equal(Object.hasOwn(listData[0] ?? {}, "value_base64"), false);

    result = await withRuntime(
      ["--json", "kv", "set", "bad", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--value", "stale"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, ExitCode.Usage);
    assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, "usage_error");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen toast posts the closed write body and does not echo the text", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("toast-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    const result = await withRuntime(
      ["--json", "screen", "toast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--level", "info", "--text", "Lobby closed"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 0, result.stdout);
    const post = transport.calls.find((call) => call.path === "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/toast");
    assert.ok(post, "must bind POST /api/screens/{id}/toast");
    assert.equal(post.method, "POST");
    assert.ok(post.headers?.["idempotency-key"], "a toast write must carry an idempotency key");
    assert.deepEqual(post.body, { level: "info", text: "Lobby closed" });
    const envelope = JSON.parse(result.stdout) as { ok: boolean; data: { expires_at?: string; text?: string; level?: string } };
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.expires_at, "2026-08-14T17:00:10.000Z");
    assert.equal(envelope.data.text, undefined, "the accepted body is expiry only");
    assert.equal(envelope.data.level, undefined);

    const withDuration = await withRuntime(
      [
        "--json",
        "screen",
        "toast",
        "scr_PAIRINGAAAAAAAAAAAAAAAA",
        "--level",
        "alert",
        "--text",
        "Doors locked",
        "--duration-ms",
        "5000",
      ],
      transport,
      { fs: fsLike },
    );
    assert.equal(withDuration.code, 0, withDuration.stdout);
    const durationPost = transport.calls.at(-1);
    assert.deepEqual(durationPost?.body, { level: "alert", text: "Doors locked", duration_ms: 5000 });
    assert.equal(
      (JSON.parse(withDuration.stdout) as { data: { expires_at: string } }).data.expires_at,
      "2026-08-14T17:00:05.000Z",
    );

    const human = await withRuntime(
      ["--human", "screen", "toast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--level", "error", "--text", "Offline"],
      transport,
      { fs: fsLike },
    );
    assert.equal(human.code, 0, human.stdout);
    assert.match(human.stdout, /Toast accepted/);
    assert.match(human.stdout, /expires_at:/);
    assert.doesNotMatch(human.stdout, /Offline/);

    // The CLI does not scrub toast text. Credential-shaped content is sent
    // verbatim so the server can reject it; the accepted envelope still
    // returns only expires_at.
    const credentialText = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr";
    const forwarded = await withRuntime(
      ["--json", "screen", "toast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--level", "info", "--text", credentialText],
      transport,
      { fs: fsLike },
    );
    assert.equal(forwarded.code, 0, forwarded.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { level: "info", text: credentialText });
    assert.ok(!forwarded.stdout.includes(credentialText));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen toast defaults omitted --level to info", async () => {
  assert.match(commandHelp(["screen", "toast"]).usage, /screen toast \[options\] \[id\.\.\.\]/);
  const transport = memoryBackend();
  const configDir = await testTemp("toast-default-level-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    const result = await withRuntime(
      ["--json", "screen", "toast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--text", "Lobby closed"],
      transport,
      { fs: fsLike },
    );
    assert.equal(result.code, 0, result.stdout);
    const post = transport.calls.find((call) => call.path === "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/toast");
    assert.ok(post, "must bind POST /api/screens/{id}/toast");
    assert.deepEqual(post.body, { level: "info", text: "Lobby closed" });
    const envelope = JSON.parse(result.stdout) as { ok: boolean; data: { expires_at?: string; level?: string } };
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.expires_at, "2026-08-14T17:00:10.000Z");
    assert.equal(envelope.data.level, undefined);

    const explicit = await withRuntime(
      ["--json", "screen", "toast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--level", "error", "--text", "Offline"],
      transport,
      { fs: fsLike },
    );
    assert.equal(explicit.code, 0, explicit.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { level: "error", text: "Offline" });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen toast rejects invalid level, text, and duration before calling the server", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("toast-usage-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const toastCalls = () => transport.calls.filter((call) => String(call.path).endsWith("/toast"));
  try {
    for (const [argv, detail] of [
      [["screen", "toast"], /requires <id>/],
      [["screen", "toast", "scr_1", "--level", "info"], /requires --text/],
      [["screen", "toast", "scr_1", "--level", "INFO", "--text", "Lobby closed"], /error, alert, or info/],
      [["screen", "toast", "scr_1", "--level", "warn", "--text", "Lobby closed"], /error, alert, or info/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "a\n\n\nb"], /1 to 120 characters/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "bad\tline"], /1 to 120 characters/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "x".repeat(121)], /1 to 120 characters/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "Lobby closed", "--duration-ms", "1999"], /2000 and 60000/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "Lobby closed", "--duration-ms", "60001"], /2000 and 60000/],
      [["screen", "toast", "scr_1", "--level", "info", "--text", "Lobby closed", "--duration-ms", "2500.5"], /2000 and 60000/],
    ] as Array<[string[], RegExp]>) {
      const result = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
      assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
      const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string } };
      assert.equal(envelope.error.code, "usage_error");
      assert.match(envelope.error.detail, detail);
    }
    assert.equal(toastCalls().length, 0, "invalid toasts must not reach the server");

    const valuelessLevel = await withRuntime(
      ["--json", "screen", "toast", "scr_1", "--level", "--text", "Lobby closed"],
      transport,
      { fs: fsLike },
    );
    assert.equal(valuelessLevel.code, ExitCode.Usage);
    assert.match(JSON.parse(valuelessLevel.stdout).error.detail as string, /--level requires a value/);

    const valuelessText = await withRuntime(
      ["--json", "screen", "toast", "scr_1", "--level", "info", "--text", "--json"],
      transport,
      { fs: fsLike },
    );
    assert.equal(valuelessText.code, ExitCode.Usage);
    assert.match(JSON.parse(valuelessText.stdout).error.detail as string, /--text requires a value|--json may be supplied only once/);

    const cancel = await withRuntime(["--json", "screen", "toast-cancel", "scr_1"], transport, { fs: fsLike });
    assert.equal(cancel.code, ExitCode.Usage);
    assert.equal(toastCalls().length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("media, operation, screen credential, and K/V revision commands bind the frozen routes", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("parity-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  const file = path.join(configDir, "pixel.png");
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
  await writeFile(file, bytes);
  let signedRequest: Record<string, unknown> | undefined;
  const runtimeExtra = {
    fs: fsLike,
    signedRawPut: async (request: Parameters<NonNullable<CliRuntime["signedRawPut"]>>[0]) => {
      signedRequest = request as unknown as Record<string, unknown>;
      return { status: 200 };
    },
  };
  try {
    // --no-transcode keeps this a pure route/idempotency/signed-PUT assertion.
    let result = await withRuntime(["--json", "media", "upload", "--context", "Test context.", file, "--no-transcode"], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(signedRequest?.method, "PUT");
    assert.equal(signedRequest?.credentials, "omit");
    assert.deepEqual(signedRequest?.body, bytes);
    assert.doesNotMatch(JSON.stringify(signedRequest?.headers), /authorization|cookie|idempotency|request-id/i);
    const declare = transport.calls.find((call) => call.path === "/api/media/uploads");
    const commit = transport.calls.find((call) => call.path.endsWith("/commit"));
    assert.ok(declare?.headers?.["idempotency-key"]);
    assert.ok(commit?.headers?.["idempotency-key"]);
    assert.notEqual(declare?.headers?.["idempotency-key"], commit?.headers?.["idempotency-key"]);
    assert.deepEqual(commit?.body, {
      content_type: "image/png",
      bytes: bytes.length,
      sha256: (declare?.body as { sha256: string }).sha256,
    });
    assert.ok(!result.stdout.includes("storage.example.invalid"));

    result = await withRuntime(["--json", "media", "show", "med_AAAAAAAAAAAAAAAAAAAAAAAA"], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    result = await withRuntime(["--json", "media", "delete", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls.at(-1)?.headers?.["if-match"], '"1"');

    result = await withRuntime(["--json", "operations", "cancel", "op_MEDIAAAAAAAAAAAAAAAAAAAAA"], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    assert.equal((JSON.parse(result.stdout) as { data: { state: string } }).data.state, "cancelled");

    result = await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, runtimeExtra);
    const paired = (JSON.parse(result.stdout) as { data: { screen: { id: string; revision: number } } }).data.screen;
    result = await withRuntime(["--json", "screen", "rotate-public-id", paired.id, "--expect-rev", String(paired.revision)], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    const rotated = (JSON.parse(result.stdout) as { data: { revision: number } }).data;
    result = await withRuntime(["--json", "screen", "archive", paired.id, "--expect-rev", String(rotated.revision)], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls.at(-1)?.path, `/api/screens/${paired.id}/archive`);

    result = await withRuntime(
      ["--json", "screen", "toast", paired.id, "--level", "info", "--text", "Lobby closed"],
      transport,
      runtimeExtra,
    );
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls.at(-1)?.path, `/api/screens/${paired.id}/toast`);
    assert.ok(transport.calls.at(-1)?.headers?.["idempotency-key"]);

    result = await withRuntime(["--json", "kv", "set", "settings", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--json-value", '{"v":1}'], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    result = await withRuntime(["--json", "kv", "set", "settings", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--json-value", '{"v":2}', "--expect-rev", "1"], transport, runtimeExtra);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls.at(-1)?.headers?.["if-match"], '"1"');
    result = await withRuntime(["--json", "kv", "set", "settings", "--app-id", "app_AAAAAAAAAAAAAAAAAAAAAAAA", "--json-value", '{"v":3}', "--expect-rev", "1"], transport, runtimeExtra);
    assert.equal(result.code, ExitCode.Precondition);
    assert.equal((JSON.parse(result.stdout) as { error: { current_revision: number } }).error.current_revision, 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen archive, unarchive, archived list, and retired unbind drive the real handlers", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("screen-archive-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr" },
    fsLike,
  );
  try {
    const paired = await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
    assert.equal(paired.code, 0, paired.stdout);
    const screen = (JSON.parse(paired.stdout) as { data: { screen: { id: string; revision: number } } }).data.screen;

    const listed = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
    assert.equal(listed.code, 0, listed.stdout);
    const listCall = transport.calls.find((call) => call.method === "GET" && call.path === "/api/screens");
    assert.equal(listCall?.query?.state, undefined);
    assert.deepEqual(
      ((JSON.parse(listed.stdout) as { data: { items: Array<{ id: string; state: string }> } }).data.items).map((item) => item.id),
      [screen.id],
    );

    const archived = await withRuntime(
      ["--json", "screen", "archive", screen.id, "--expect-rev", String(screen.revision)],
      transport,
      { fs: fsLike },
    );
    assert.equal(archived.code, 0, archived.stdout);
    const archiveCall = transport.calls.at(-1);
    assert.equal(archiveCall?.method, "POST");
    assert.equal(archiveCall?.path, `/api/screens/${screen.id}/archive`);
    assert.equal(archiveCall?.headers?.["if-match"], `"${screen.revision}"`);
    assert.ok(archiveCall?.headers?.["idempotency-key"]);
    const archivedScreen = (JSON.parse(archived.stdout) as { data: { state: string; revision: number } }).data;
    assert.equal(archivedScreen.state, "archived");

    const omitted = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
    assert.equal(omitted.code, 0, omitted.stdout);
    assert.deepEqual((JSON.parse(omitted.stdout) as { data: { items: unknown[] } }).data.items, []);

    const archivedOnly = await withRuntime(["--json", "screen", "list", "--state", "archived"], transport, { fs: fsLike });
    assert.equal(archivedOnly.code, 0, archivedOnly.stdout);
    const archivedListCall = [...transport.calls].reverse().find((call) => call.method === "GET" && call.path === "/api/screens");
    assert.deepEqual(archivedListCall?.query, { state: "archived" });
    const archivedItems = (JSON.parse(archivedOnly.stdout) as { data: { items: Array<{ id: string; state: string }> } }).data.items;
    assert.equal(archivedItems.length, 1);
    assert.equal(archivedItems[0]?.id, screen.id);
    assert.equal(archivedItems[0]?.state, "archived");

    const shown = await withRuntime(["--json", "screen", "show", screen.id], transport, { fs: fsLike });
    assert.equal(shown.code, 0, shown.stdout);
    assert.equal((JSON.parse(shown.stdout) as { data: { state: string } }).data.state, "archived");

    const unarchived = await withRuntime(
      ["--json", "screen", "unarchive", screen.id, "--expect-rev", String(archivedScreen.revision)],
      transport,
      { fs: fsLike },
    );
    assert.equal(unarchived.code, 0, unarchived.stdout);
    const unarchiveCall = transport.calls.at(-1);
    assert.equal(unarchiveCall?.method, "POST");
    assert.equal(unarchiveCall?.path, `/api/screens/${screen.id}/unarchive`);
    assert.equal(unarchiveCall?.headers?.["if-match"], `"${archivedScreen.revision}"`);
    const restored = (JSON.parse(unarchived.stdout) as { data: { state: string; revision: number } }).data;
    assert.equal(restored.state, "active");

    const restoredList = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
    assert.equal(restoredList.code, 0, restoredList.stdout);
    assert.deepEqual(
      ((JSON.parse(restoredList.stdout) as { data: { items: Array<{ id: string }> } }).data.items).map((item) => item.id),
      [screen.id],
    );

    const callsBeforeDelete = transport.calls.length;
    const deleted = await withRuntime(
      ["--json", "screen", "delete", screen.id, "--expect-rev", String(restored.revision)],
      transport,
      { fs: fsLike },
    );
    assert.equal(deleted.code, ExitCode.Conflict, deleted.stdout);
    const deleteCall = transport.calls.at(-1);
    assert.equal(deleteCall?.method, "DELETE");
    assert.equal(deleteCall?.path, `/api/screens/${screen.id}`);
    assert.equal(deleteCall?.headers?.["if-match"], `"${restored.revision}"`);
    const deleteEnvelope = JSON.parse(deleted.stdout) as { ok: false; error: { code: string; status: number } };
    assert.equal(deleteEnvelope.error.code, "screen_archive_required");
    assert.equal(deleteEnvelope.error.status, 409);

    const stillThere = await withRuntime(["--json", "screen", "show", screen.id], transport, { fs: fsLike });
    assert.equal(stillThere.code, 0, stillThere.stdout);
    assert.equal((JSON.parse(stillThere.stdout) as { data: { id: string; state: string } }).data.id, screen.id);

    const callsBeforeRevoke = transport.calls.length;
    const revoked = await withRuntime(
      ["--json", "screen", "revoke-credential", screen.id, "--expect-rev", String(restored.revision)],
      transport,
      { fs: fsLike },
    );
    assert.equal(revoked.code, ExitCode.Usage, revoked.stdout);
    assert.equal(transport.calls.length, callsBeforeRevoke);
    assert.equal(transport.calls.length, callsBeforeDelete + 2, "delete and show reach the server; an unknown command does not");

    const badState = await withRuntime(["--json", "screen", "list", "--state", "active"], transport, { fs: fsLike });
    assert.equal(badState.code, ExitCode.Usage, badState.stdout);
    assert.equal((JSON.parse(badState.stdout) as { error: { code: string } }).error.code, "usage_error");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("usage errors use exit code 2", async () => {
  const { code, stdout, configDir } = await withRuntime(["--json", "nope"], memoryBackend());
  assert.equal(code, ExitCode.Usage);
  const envelope = JSON.parse(stdout) as { ok: false; error: { code: string } };
  assert.equal(envelope.error.code, "usage_error");
  await rm(configDir, { recursive: true, force: true });
});

test("config and publish journal permissions use POSIX bits only on POSIX hosts", () => {
  for (const mode of [0o666, 0o444, 0o644, 0o640]) {
    assert.equal(isWorldOrGroupReadable(mode, "win32"), false);
    assert.equal(isWorldOrGroupReadable(mode, "linux"), true);
    assert.equal(isWorldOrGroupReadable(mode, "darwin"), true);
  }
  assert.equal(isWorldOrGroupReadable(0o600, "linux"), false);
});

test("doctor reads an existing config before and after --repair-config", async (t) => {
  const dir = await testTemp("doctor-config-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  await writeFile(file, "{}", { mode: 0o600 });
  const fs = { mkdir, open, rename, rm, chmod, stat, homedir: () => dir, settings: { SCREENRIG_CONFIG: file } };
  for (const flags of [[], ["--repair-config"]]) {
    const result = await withRuntime(["doctor", ...flags], memoryBackend(), { fs, runProcess: fullToolchainProbe() });
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const checks = JSON.parse(result.stdout).data.checks as { name: string; status: string; detail: string }[];
    const permissions = checks.find(check => check.name === "config_permissions");
    assert.equal(permissions?.status, "pass");
    assert.match(permissions.detail, process.platform === "win32" ? /Windows/ : /mode 600/);
  }
});

test("readConfigFile can repair permissions", { skip: process.platform === "win32" }, async () => {
  const configDir = await testTemp("repair-");
  const cfgPath = path.join(configDir, "config.json");
  await writeFile(cfgPath, JSON.stringify({ api_url: "https://api.screenrig.ai" }), { mode: 0o644 });
  await chmod(cfgPath, 0o644);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: {} };
  const cfg = await readConfigFile(cfgPath, fsLike, { repair: true });
  assert.equal(cfg?.api_url, "https://api.screenrig.ai");
  const st = await stat(cfgPath);
  assert.equal(st.mode & 0o777, 0o600);
  await rm(configDir, { recursive: true, force: true });
});

/**
 * Civil-time page visibility reads the screen's effective timezone: the owner's
 * override, else the zone its device reports, else UTC. A screen needs no
 * override for a scheduled playlist; these tests cover set-timezone, which sets
 * or clears one, and the writes that no longer ask for it.
 */
async function scheduledPlaylistFixture(scheduled: boolean, dir: string, visibility: unknown = { enabled: true, windows: [{ days: ["fri", "sat"], start: "18:00", end: "02:00" }] }) {
  const configDir = await testTemp(dir);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const page = (id: string, visibility?: unknown) => ({
    id,
    canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 },
    advance: { mode: "duration", after_ms: 8000 },
    ...(visibility ? { visibility } : {}),
    primitives: [
      {
        id: "poster",
        primitive: "image",
        selector: { by: "id", media_id: "med_AAAAAAAAAAAAAAAAAAAAAAAA" },
        rect: { x: 0, y: 0, width: 1920, height: 1080 },
        layer: 0,
        content_fit: "contain",
      },
    ],
  });
  // Every playlist keeps one page with no visibility field at all, so eligible
  // content always exists. The scheduled variant adds a second, bounded page.
  const pages = scheduled
    ? [page("always"), page("evenings", visibility)]
    : [page("always")];
  const file = path.join(configDir, "playlist.json");
  await writeFile(file, JSON.stringify({ name: "Lobby", pages }));
  return { configDir, fsLike, file };
}

test("screen set-timezone patches only the timezone and carries the revision", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike } = await scheduledPlaylistFixture(false, "tz-set-");
  const result = await withRuntime(
    ["--json", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--timezone", "America/Los_Angeles", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const patch = transport.calls.find((call) => call.method === "PATCH");
  assert.deepEqual(patch?.body, { timezone: "America/Los_Angeles" });
  assert.equal(patch?.headers?.["if-match"], '"1"');
  const envelope = JSON.parse(result.stdout) as { ok: true; data: { timezone?: string } };
  assert.equal(envelope.data.timezone, "America/Los_Angeles");
  await rm(configDir, { recursive: true, force: true });
});

test("screen set-timezone forwards the identifier unchanged and never carries a zone list", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike } = await scheduledPlaylistFixture(false, "tz-opaque-");
  // The embedded zone database belongs to the server. A CLI-side allowlist
  // would go stale, so an unknown name must still reach the server to be
  // rejected there.
  await withRuntime(
    ["--json", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--timezone", "Mars/Olympus_Mons", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  const patch = transport.calls.find((call) => call.method === "PATCH");
  assert.deepEqual(patch?.body, { timezone: "Mars/Olympus_Mons" });
  await rm(configDir, { recursive: true, force: true });
});

test("screen set-timezone --clear removes the override and the screen follows its device", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike } = await scheduledPlaylistFixture(false, "tz-clear-");
  await withRuntime(["--json", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--timezone", "America/Los_Angeles", "--expect-rev", "1"], transport, { fs: fsLike });
  transport.calls.length = 0;
  const result = await withRuntime(["--json", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--clear"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.deepEqual(transport.calls.find((call) => call.method === "PATCH")?.body, { timezone: null });
  const envelope = JSON.parse(result.stdout) as { data: { timezone?: string; effective_timezone?: string; timezone_source?: string } };
  assert.equal(envelope.data.timezone, undefined);
  assert.equal(envelope.data.effective_timezone, "UTC");
  assert.equal(envelope.data.timezone_source, "default");
  const human = await withRuntime(["--human", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--clear"], transport, { fs: fsLike });
  assert.match(human.stdout, /^Cleared the timezone override on scr_PAIRINGAAAAAAAAAAAAAAAA; it follows its device$/m);

  const updated = await withRuntime(["--json", "screen", "update", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--timezone", "Europe/London"], transport, { fs: fsLike });
  assert.equal(updated.code, ExitCode.Success, updated.stdout);
  transport.calls.length = 0;
  const cleared = await withRuntime(["--json", "screen", "update", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--clear-timezone"], transport, { fs: fsLike });
  assert.equal(cleared.code, ExitCode.Success, cleared.stdout);
  assert.deepEqual(transport.calls.find((call) => call.method === "PATCH")?.body, { timezone: null });
  await rm(configDir, { recursive: true, force: true });
});

test("screen show prints the effective timezone with its source and the quiet ad slots", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike } = await scheduledPlaylistFixture(false, "tz-show-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  const id = "scr_PAIRINGAAAAAAAAAAAAAAAA";
  const show = async () => (await withRuntime(["--human", "screen", "show", id], transport, { fs: fsLike })).stdout;
  assert.match(await show(), /^Timezone: UTC \(default: the device reports no zone\)$/m);
  await withRuntime(["--json", "screen", "set-timezone", id, "--timezone", "Europe/London"], transport, { fs: fsLike });
  assert.match(await show(), /^Timezone: Europe\/London \(screen override\)$/m);
  transport.putScreen!({ ...(JSON.parse((await withRuntime(["--json", "screen", "show", id], transport, { fs: fsLike })).stdout) as { data: Screen }).data, timezone: undefined, host: { platform: "android", timezone: "Asia/Tokyo" }, ad_quiet_slots: ["lobby", "hall"] } as Screen);
  const device = await show();
  assert.match(device, /^Timezone: Asia\/Tokyo \(device\)$/m);
  assert.match(device, /^Quiet ad slots: lobby, hall /m);
  await rm(configDir, { recursive: true, force: true });
});

test("screen set-timezone needs an id and exactly one of --timezone and --clear", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike } = await scheduledPlaylistFixture(false, "tz-usage-");
  for (const [argv, detail] of [
    [["screen", "set-timezone", "--timezone", "America/Los_Angeles", "--expect-rev", "1"], /requires <id>/],
    [["screen", "set-timezone", "scr_1", "--expect-rev", "1"], /Provide exactly one of --timezone or --clear/],
    [["screen", "set-timezone", "scr_1", "--timezone", "UTC", "--clear"], /--timezone cannot be used with --clear|--clear cannot be used with --timezone/],
  ] as Array<[string[], RegExp]>) {
    const result = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
    const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string } };
    assert.equal(envelope.error.code, "usage_error");
    assert.match(envelope.error.detail, detail);
  }
  // A rejected invocation never reaches the server.
  assert.equal(transport.calls.some((call) => call.method === "PATCH"), false);
  await rm(configDir, { recursive: true, force: true });
});

test("a scheduled playlist assigns to a screen with no timezone override", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(true, "tz-assign-refuse-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  transport.calls.length = 0;

  const result = await withRuntime(
    ["--json", "screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.deepEqual(transport.calls.find((call) => call.method === "PATCH")?.body, { playlist_id: "pl_AAAAAAAAAAAAAAAAAAAAAAAA" });
  await rm(configDir, { recursive: true, force: true });
});

test("a page disabled outright assigns", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("tz-disabled-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const basePage = {
    id: "always",
    canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "crossfade", duration_ms: 200 },
    advance: { mode: "duration", after_ms: 8000 },
    primitives: [
      {
        id: "poster",
        primitive: "image",
        selector: { by: "id", media_id: "med_AAAAAAAAAAAAAAAAAAAAAAAA" },
        rect: { x: 0, y: 0, width: 1920, height: 1080 },
        layer: 0,
        content_fit: "contain",
      },
    ],
  };
  const file = path.join(configDir, "playlist.json");
  await writeFile(
    file,
    JSON.stringify({ name: "Lobby", pages: [basePage, { ...basePage, id: "off", visibility: { enabled: false } }] }),
  );
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });

  const result = await withRuntime(
    ["--json", "screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  await rm(configDir, { recursive: true, force: true });
});

test("data-only playlists create, assign and update", async t => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(true, "data-only-", { enabled: true, data: { key: "agenda", path: "/active", equals: true } });
  t.after(() => rm(configDir, { recursive: true, force: true }));
  for (const argv of [
    ["screen", "pair", "--context", "Test context.", "ABC234"],
    ["playlist", "create", "--context", "Test context.", file],
    ["screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"],
    ["playlist", "update", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", file, "--expect-rev", "1"],
  ]) {
    const result = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Success, result.stdout);
  }
  const writes = transport.calls.filter(call => call.path === "/api/playlists" || call.path === "/api/playlists/pl_AAAAAAAAAAAAAAAAAAAAAAAA").filter(call => call.method !== "GET");
  assert.equal(writes.length, 2);
  for (const write of writes) assert.deepEqual((write.body as any).pages[1].visibility.data, { key: "agenda", path: "/active", equals: true });
});

test("an unscheduled playlist assigns", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(false, "tz-assign-plain-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });

  const result = await withRuntime(
    ["--json", "screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  await rm(configDir, { recursive: true, force: true });
});

test("a scheduled playlist assigns to a screen with a timezone override", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(true, "tz-assign-ok-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  await withRuntime(
    ["--json", "screen", "set-timezone", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--timezone", "America/Los_Angeles", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );

  const result = await withRuntime(
    ["--json", "screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "2"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  await rm(configDir, { recursive: true, force: true });
});

test("one screen update that sets both a playlist and a timezone sends one patch and reads no screen", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(true, "tz-update-both-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  transport.calls.length = 0;

  const result = await withRuntime(
    [
      "--json", "screen", "update", "scr_PAIRINGAAAAAAAAAAAAAAAA",
      "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA",
      "--timezone", "America/Los_Angeles",
      "--expect-rev", "1",
    ],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const patch = transport.calls.find((call) => call.method === "PATCH");
  assert.deepEqual(patch?.body, { playlist_id: "pl_AAAAAAAAAAAAAAAAAAAAAAAA", timezone: "America/Los_Angeles" });
  // The playlist is read once for advisory aspect checks; the screen is not read.
  assert.equal(transport.calls.filter((call) => call.path.startsWith("/api/playlists/")).length, 1);
  assert.equal(transport.calls.some((call) => call.method === "GET" && call.path.startsWith("/api/screens/")), false);
  await rm(configDir, { recursive: true, force: true });
});

const SAMPLE_OBSERVATION = {
  observed_at: "2026-08-19T12:00:00Z",
  surfaces: [
    {
      id: "primary",
      width: 1920,
      height: 1080,
      pixel_ratio: 2,
      presentation: "output" as const,
    },
  ],
};

/** With `answers`, the playlist read answers only once the screen write has been sent (or after a second, so a regression fails instead of hanging), and each answer is recorded in order. */
function aspectMismatchTransport(answers?: string[]): FakeTransport {
  const transport = new FakeTransport();
  let patched!: () => void;
  const patchSent = new Promise<void>((resolve) => { patched = resolve; });
  transport.on("GET", "/api/playlists/pl_ASPECT", async () => {
    if (answers) {
      await Promise.race([patchSent, new Promise((resolve) => setTimeout(resolve, 1000))]);
      answers.push("GET");
    }
    return {
      status: 200,
      headers: { "x-request-id": "req_playlist_aspect" },
      body: {
        id: "pl_ASPECT",
        name: "Portrait",
        revision: 1,
        pages: [{
          id: "page_portrait",
          primitives: [{
            primitive: "image",
            resolved_media: [{
              media_id: "med_PORTRAIT",
              intrinsic_size: { width: 1080, height: 1920 },
            }],
          }],
        }],
      },
    };
  });
  transport.on("PATCH", "/api/screens/scr_ASPECT", (request) => {
    patched();
    answers?.push("PATCH");
    return {
      status: 200,
      headers: { "x-request-id": "req_screen_aspect" },
      body: {
        id: "scr_ASPECT",
        ...(request.body as object),
        observation: SAMPLE_OBSERVATION,
      },
    };
  });
  return transport;
}

test("screen assign emits aspect_mismatch from resolved playlist media and ignores credit headers", async () => {
  const answers: string[] = [];
  const transport = aspectMismatchTransport(answers);
  transport.extraResponseHeaders = { "screenrig-credits-remaining": "999", "screenrig-credits-low": "true" };

  const result = await withAuthenticatedRuntime(
    ["--json", "screen", "assign", "scr_ASPECT", "--playlist-id", "pl_ASPECT", "--expect-rev", "1"],
    transport,
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    request_id?: string;
    warnings: Array<{ code: string; message: string }>;
  };
  assert.equal(envelope.request_id, "req_screen_aspect");
  assert.deepEqual(envelope.warnings, [{
    code: "aspect_mismatch",
    message: "Page page_portrait uses portrait media med_PORTRAIT on screen scr_ASPECT, whose player reported a landscape 1920x1080 surface.",
  }]);
  assert.deepEqual(transport.calls.map((call) => `${call.method} ${call.path}`).sort(), [
    "GET /api/playlists/pl_ASPECT",
    "PATCH /api/screens/scr_ASPECT",
  ]);
  assert.deepEqual(answers, ["PATCH", "GET"], "the write is sent without waiting for the advisory read");
  await rm(result.configDir, { recursive: true, force: true });
});

test("screen update --playlist-id emits aspect_mismatch without media lookups", async () => {
  const answers: string[] = [];
  const transport = aspectMismatchTransport(answers);
  const result = await withAuthenticatedRuntime(
    ["--json", "screen", "update", "scr_ASPECT", "--playlist-id", "pl_ASPECT", "--expect-rev", "1"],
    transport,
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as { warnings: Array<{ code: string; message: string }> };
  assert.deepEqual(envelope.warnings, [{
    code: "aspect_mismatch",
    message: "Page page_portrait uses portrait media med_PORTRAIT on screen scr_ASPECT, whose player reported a landscape 1920x1080 surface.",
  }]);
  assert.equal(transport.calls.some((call) => call.path.startsWith("/api/media/")), false);
  assert.deepEqual(answers, ["PATCH", "GET"], "the write is sent without waiting for the advisory read");
  await rm(result.configDir, { recursive: true, force: true });
});

function projectHumanBody(output: string): string {
  assert.match(output, /^organization: Example organization\nproject: Screens \(prj_AAAAAAAAAAAAAAAAAAAAAAAA\)\n/);
  return output.split("\n").slice(2).join("\n");
}

test("screen show prints optional player-reported observation", async () => {
  const transport = new FakeTransport();
  const screen = {
    content_access_generation: 1,
    created_at: "2026-08-14T17:00:00.000Z",
    id: "scr_PAIRINGAAAAAAAAAAAAAAAA",
    label: "Lobby",
    manifest_revision: 1,
    observation: SAMPLE_OBSERVATION,
    public_id: "scr_public_pairing",
    revision: 1,
    state: "active" as const,
    updated_at: "2026-08-14T17:00:00.000Z",
  };
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({
    status: 200,
    headers: { "x-request-id": "req_show_observation" },
    body: screen,
  }));
  const configDir = await testTemp("screen-show-observation-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );

  const jsonResult = await withRuntime(
    ["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(jsonResult.code, ExitCode.Success, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as { ok: boolean; data: { observation?: unknown } };
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.observation, SAMPLE_OBSERVATION);

  const humanResult = await withRuntime(
    ["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(humanResult.code, ExitCode.Success, humanResult.stdout);
  assert.match(projectHumanBody(humanResult.stdout), /^Screen\n/);
  assert.match(humanResult.stdout, /"observed_at": "2026-08-19T12:00:00Z"/);
  assert.match(humanResult.stdout, /"presentation": "output"/);
  assert.equal(transport.calls.some((call) => call.path === "/screen/observation"), false);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show still works when observation is absent", async () => {
  const transport = memoryBackend();
  const { code, configDir } = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport);
  assert.equal(code, ExitCode.Success);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };

  const result = await withRuntime(
    ["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as { ok: boolean; data: { id: string; observation?: unknown } };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.id, "scr_PAIRINGAAAAAAAAAAAAAAAA");
  assert.equal(envelope.data.observation, undefined);
  await rm(configDir, { recursive: true, force: true });
});

test("screen update cannot send observation", async () => {
  const transport = memoryBackend();
  const { code, configDir } = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport);
  assert.equal(code, ExitCode.Success);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  transport.calls.length = 0;

  const result = await withRuntime(
    [
      "--json", "screen", "update", "scr_PAIRINGAAAAAAAAAAAAAAAA",
      "--name", "Lobby",
      "--expect-rev", "1",
      "--observation", JSON.stringify(SAMPLE_OBSERVATION),
    ],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Usage, result.stdout);
  const patch = transport.calls.find((call) => call.method === "PATCH");
  assert.equal(patch, undefined);
  assert.equal(transport.calls.length, 0, "unsupported flags must fail before any request");
  assert.equal(transport.calls.some((call) => call.path === "/screen/observation"), false);
  await rm(configDir, { recursive: true, force: true });
});

const DOCUMENTATION_IPV4 = "192.0.2.10";
const DOCUMENTATION_IPV6 = "2001:db8::1";

test("screen show includes online and optional last_online_at and last_ip", async () => {
  const transport = new FakeTransport();
  const screen = {
    content_access_generation: 1,
    created_at: "2026-08-14T17:00:00.000Z",
    id: "scr_PAIRINGAAAAAAAAAAAAAAAA",
    label: "Lobby",
    last_ip: DOCUMENTATION_IPV4,
    last_online_at: "2026-08-19T12:00:00Z",
    manifest_revision: 1,
    online: true,
    public_id: "scr_public_pairing",
    revision: 1,
    state: "active" as const,
    updated_at: "2026-08-14T17:00:00.000Z",
  };
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({
    status: 200,
    headers: { "x-request-id": "req_show_online" },
    body: screen,
  }));
  const configDir = await testTemp("screen-show-online-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );

  const jsonResult = await withRuntime(
    ["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(jsonResult.code, ExitCode.Success, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as {
    ok: boolean;
    data: { online?: boolean; last_online_at?: string; last_ip?: string };
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.online, true);
  assert.equal(envelope.data.last_online_at, "2026-08-19T12:00:00Z");
  assert.equal(envelope.data.last_ip, DOCUMENTATION_IPV4);

  const humanResult = await withRuntime(
    ["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(humanResult.code, ExitCode.Success, humanResult.stdout);
  assert.match(projectHumanBody(humanResult.stdout), /^Screen\n/);
  assert.match(humanResult.stdout, /"online": true/);
  assert.match(humanResult.stdout, /"last_online_at": "2026-08-19T12:00:00Z"/);
  assert.match(humanResult.stdout, /"last_ip": "192.0.2.10"/);

  screen.last_ip = DOCUMENTATION_IPV6;
  const v6Result = await withRuntime(
    ["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(v6Result.code, ExitCode.Success, v6Result.stdout);
  const v6Envelope = JSON.parse(v6Result.stdout) as { ok: boolean; data: { last_ip?: string } };
  assert.equal(v6Envelope.data.last_ip, DOCUMENTATION_IPV6);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show still works when last_online_at and last_ip are absent", async () => {
  const transport = new FakeTransport();
  const screen = {
    content_access_generation: 1,
    created_at: "2026-08-14T17:00:00.000Z",
    id: "scr_PAIRINGAAAAAAAAAAAAAAAA",
    label: "Lobby",
    manifest_revision: 1,
    online: false,
    public_id: "scr_public_pairing",
    revision: 1,
    state: "pairing_pending" as const,
    updated_at: "2026-08-14T17:00:00.000Z",
  };
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({
    status: 200,
    headers: { "x-request-id": "req_show_offline" },
    body: screen,
  }));
  const configDir = await testTemp("screen-show-offline-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );

  const result = await withRuntime(
    ["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { id: string; online?: boolean; last_online_at?: string; last_ip?: string };
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.id, "scr_PAIRINGAAAAAAAAAAAAAAAA");
  assert.equal(envelope.data.online, false);
  assert.equal(envelope.data.last_online_at, undefined);
  assert.equal(envelope.data.last_ip, undefined);
  assert.equal(JSON.stringify(envelope.data).includes("last_online_at"), false);
  assert.equal(JSON.stringify(envelope.data).includes("last_ip"), false);
  await rm(configDir, { recursive: true, force: true });
});

test("screen update cannot send online, last_online_at, or last_ip", async () => {
  const transport = memoryBackend();
  const { code, configDir } = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport);
  assert.equal(code, ExitCode.Success);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  transport.calls.length = 0;

  const result = await withRuntime(
    [
      "--json", "screen", "update", "scr_PAIRINGAAAAAAAAAAAAAAAA",
      "--name", "Lobby",
      "--expect-rev", "1",
      "--online", "true",
      "--last-online-at", "2026-08-19T12:00:00Z",
      "--last-ip", DOCUMENTATION_IPV4,
    ],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Usage, result.stdout);
  const patch = transport.calls.find((call) => call.method === "PATCH");
  assert.equal(patch, undefined);
  assert.equal(transport.calls.length, 0, "unsupported flags must fail before any request");
  await rm(configDir, { recursive: true, force: true });
});

const SAMPLE_HOST = {
  platform: "tizen" as const,
  host_version: "26.09.1",
  device: {
    duid: "DUID-TEST-000001",
    serial: "SERIAL0001",
    mac: "00:11:22:33:44:55",
    model: "QB65",
    firmware: "T-KTM2ELAKUC-1200.1",
    manufacturer: "Samsung",
    asset_id: "LOBBY-07",
    location: "Building 2, Lobby",
  },
  capabilities: ["autostart", "network_standby_off"],
};

function hostScreen(extra: Record<string, unknown> = {}) {
  return {
    content_access_generation: 1,
    created_at: "2026-08-14T17:00:00.000Z",
    id: "scr_PAIRINGAAAAAAAAAAAAAAAA",
    label: "Lobby",
    manifest_revision: 1,
    online: true,
    public_id: "scr_public_pairing",
    revision: 3,
    state: "active" as const,
    updated_at: "2026-08-14T17:00:00.000Z",
    ...extra,
  };
}

async function hostConfigFs(prefix: string) {
  const configDir = await testTemp(prefix);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  return { configDir, fsLike };
}

test("screen show prints the Host block and recovery deadline when the screen reports them", async () => {
  const transport = new FakeTransport();
  const screen = hostScreen({ host: SAMPLE_HOST, host_updated_at: "2026-09-10T08:00:00Z", recovery_pending: { expires_at: "2026-09-13T08:00:00Z" } });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: screen }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-host-");

  const jsonResult = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(jsonResult.code, ExitCode.Success, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as { ok: boolean; data: Record<string, unknown> };
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.host, SAMPLE_HOST);
  assert.equal(envelope.data.host_updated_at, "2026-09-10T08:00:00Z");
  assert.deepEqual(envelope.data.recovery_pending, { expires_at: "2026-09-13T08:00:00Z" });

  const humanResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(humanResult.code, ExitCode.Success, humanResult.stdout);
  assert.match(projectHumanBody(humanResult.stdout), /^Screen\n/);
  const hostBlock = humanResult.stdout.slice(humanResult.stdout.indexOf("\nHost\n") + 1);
  assert.match(hostBlock, /^Host\nplatform: tizen\nasset_id: LOBBY-07\nlocation: Building 2, Lobby\nhost_version: 26\.09\.1\nmodel: QB65\nmanufacturer: Samsung\nfirmware: T-KTM2ELAKUC-1200\.1\nserial: SERIAL0001\nduid: DUID-TEST-000001\nmac: 00:11:22:33:44:55\ncapabilities: autostart, network_standby_off\nupdated_at: 2026-09-10T08:00:00Z\n/);
  assert.match(hostBlock, /\nRecovery pending until 2026-09-13T08:00:00Z\n/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show omits absent host fields and the whole block without a host", async () => {
  const transport = new FakeTransport();
  const sparse = hostScreen({ host: { platform: "android", device: { model: "Pixel Tablet" } } });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: sparse }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-sparse-host-");
  const sparseResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(sparseResult.code, ExitCode.Success, sparseResult.stdout);
  assert.match(sparseResult.stdout, /\nHost\nplatform: android\nmodel: Pixel Tablet\n?$/);
  assert.doesNotMatch(sparseResult.stdout, /serial:|duid:|mac:|updated_at:|Recovery pending/);
  await rm(configDir, { recursive: true, force: true });

  const memory = memoryBackend();
  const paired = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], memory);
  assert.equal(paired.code, ExitCode.Success);
  const pairedFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => paired.configDir, settings: { XDG_CONFIG_HOME: paired.configDir } };
  const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], memory, { fs: pairedFs });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.match(projectHumanBody(human.stdout), /^Screen\n\{/);
  assert.doesNotMatch(human.stdout, /\nHost\n|Recovery pending/);
  const json = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], memory, { fs: pairedFs });
  const envelope = JSON.parse(json.stdout) as { data: Record<string, unknown> };
  assert.equal(envelope.data.host, undefined);
  assert.equal(envelope.data.recovery_pending, undefined);
  await rm(paired.configDir, { recursive: true, force: true });
});

test("screen show describes the display asking to reconnect on the recovery line", async () => {
  const transport = new FakeTransport();
  const pending = {
    expires_at: "2026-09-13T08:00:00Z",
    host: { platform: "tizen" as const, model: "QM43B", firmware: "T-KTM2DEUC-1234", manufacturer: "Samsung" },
  };
  const screen = hostScreen({ host: SAMPLE_HOST, host_updated_at: "2026-09-10T08:00:00Z", recovery_pending: pending });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: screen }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-recovery-host-");

  const jsonResult = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(jsonResult.code, ExitCode.Success, jsonResult.stdout);
  const envelope = JSON.parse(jsonResult.stdout) as { ok: boolean; data: Record<string, unknown> };
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.data.recovery_pending, pending, "JSON mode passes recovery_pending.host through unchanged");

  const humanResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(humanResult.code, ExitCode.Success, humanResult.stdout);
  assert.match(
    humanResult.stdout,
    /\nRecovery pending until 2026-09-13T08:00:00Z: Samsung tizen QM43B, firmware T-KTM2DEUC-1234\nConfirm with screen recover <id>; nothing is rebound until then\.\nCompare the reported model and firmware with the display you expect before confirming\.\n?$/,
  );
  await rm(configDir, { recursive: true, force: true });
});

test("screen show omits absent recovery host fields and the description without a host", async () => {
  const transport = new FakeTransport();
  let body: Record<string, unknown> = hostScreen({ recovery_pending: { expires_at: "2026-09-13T08:00:00Z", host: { model: "QM43B" } } });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-recovery-sparse-");
  const sparseResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(sparseResult.code, ExitCode.Success, sparseResult.stdout);
  assert.match(sparseResult.stdout, /\nRecovery pending until 2026-09-13T08:00:00Z: QM43B\nConfirm with screen recover <id>/);
  assert.doesNotMatch(sparseResult.stdout, /QM43B, firmware|Samsung|tizen|\nHost\n/);

  body = hostScreen({ recovery_pending: { expires_at: "2026-09-13T08:00:00Z", host: { firmware: "T-KTM2DEUC-1234" } } });
  const firmwareResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(firmwareResult.code, ExitCode.Success, firmwareResult.stdout);
  assert.match(firmwareResult.stdout, /\nRecovery pending until 2026-09-13T08:00:00Z: firmware T-KTM2DEUC-1234\n/);

  body = hostScreen({ recovery_pending: { expires_at: "2026-09-13T08:00:00Z", host: {} } });
  const emptyResult = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(emptyResult.code, ExitCode.Success, emptyResult.stdout);
  assert.match(emptyResult.stdout, /\nRecovery pending until 2026-09-13T08:00:00Z\nConfirm with screen recover <id>; nothing is rebound until then\.\n?$/);
  assert.doesNotMatch(emptyResult.stdout, /Compare the reported/);
  await rm(configDir, { recursive: true, force: true });
});

function storageReport(extra: Record<string, unknown> = {}) {
  return {
    observed_at: "2026-08-14T16:55:00Z",
    received_at: "2026-08-14T16:56:00Z",
    durability: "durable",
    volume: { total_bytes: 2502197522432, available_bytes: 68719476736 },
    cache: {
      house_used_bytes: 53687091200,
      capacity_bytes: 134217728000,
      reserve_bytes: 1073741824,
      protected_bytes: 5368709120,
      fallback_bytes: 1048576,
      warm_bytes: 8388608,
      ad_headroom_bytes: 2147483648,
    },
    plan: {
      manifest_revision: "man_0000000000000007",
      fit: "fits_after_eviction",
      transition: "staged",
      required_bytes: 79691776000,
      target_bytes: 73400320000,
      excluded_pages: [
        { page_id: "pg_billboard", reason: "page_exceeds_capacity" },
        { page_id: "pg_archive", reason: "not_local" },
      ],
    },
    transfer_24h: { new: 3221225472, refetch: 536870912, repair: 2097152, failed: 8 },
    ...extra,
  };
}

test("screen show prints a Storage block from the player's last storage report", async () => {
  const transport = new FakeTransport();
  const storage = storageReport();
  const screen = hostScreen({
    storage,
    storage_forecast: { manifest_revision: "man_0000000000000007", fit: "fits", excluded_page_count: 0, basis: "reported_capacity", received_at: "2026-08-14T16:56:00Z" },
  });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: screen }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-storage-");

  const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.match(
    human.stdout,
    /\nStorage\nreceived_at: 2026-08-14T16:56:00Z\ncapacity: 125 GiB\nused: 50\.0 GiB\ndurability: durable\nplan: fits_after_eviction, staged transition\nexcluded pages: 2\ntransferred in 24h: 3\.5 GiB \(new 3\.0 GiB, refetch 512 MiB, repair 2\.0 MiB, failed 8 B\)\nforecast: fits \(manifest man_0000000000000007\)\n?$/,
  );
  assert.doesNotMatch(human.stdout, /shortfall|stale/);

  // JSON output stays the raw report; only --human gains the block.
  const json = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(json.code, ExitCode.Success, json.stdout);
  const envelope = JSON.parse(json.stdout) as { data: Record<string, unknown> };
  assert.deepEqual(envelope.data.storage, storage);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show marks a storage report older than 24 hours stale", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({
    status: 200,
    headers: {},
    body: hostScreen({ storage: storageReport({ received_at: "2026-08-13T16:00:00Z" }) }),
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-storage-stale-");
  const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.match(human.stdout, /\nStorage \(stale\)\nreceived_at: 2026-08-13T16:00:00Z\n/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show prints no Storage block when the screen never reported storage", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: hostScreen() }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-storage-absent-");
  const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.doesNotMatch(human.stdout, /Storage|capacity|durability|forecast|shortfall/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show prints the active storage shortfall with needed versus capacity", async () => {
  const transport = new FakeTransport();
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({
    status: 200,
    headers: {},
    body: hostScreen({
      storage: storageReport({
        plan: {
          fit: "none_fit",
          transition: "blocked",
          required_bytes: 134217728000,
          target_bytes: 117990162432,
          excluded_pages: [{ page_id: "pg_anchor", reason: "page_exceeds_capacity" }],
        },
        transfer_24h: { new: 0, refetch: 0, repair: 0, failed: 0 },
      }),
      storage_forecast: { manifest_revision: "man_0000000000000007", fit: "none_fit", excluded_page_count: 1, basis: "reported_capacity", received_at: "2026-08-14T16:56:00Z" },
      storage_shortfall: { at: "2026-08-14T12:00:00Z", fit: "none_fit", required_bytes: 134217728000, capacity_bytes: 118111600640, excluded_page_count: 1 },
    }),
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-storage-shortfall-");
  const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.match(human.stdout, /\nplan: none_fit, blocked transition\nexcluded pages: 1\ntransferred in 24h: 0 B\nforecast: none_fit \(manifest man_0000000000000007\)\nshortfall: needs 125 GiB, capacity 110 GiB \(since 2026-08-14T12:00:00Z\)\n?$/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen storage-forecast dry-runs a playlist fit without writing", async () => {
  const transport = new FakeTransport();
  let body: Record<string, unknown> = {
    fit: "fits",
    excluded_page_count: 0,
    required_bytes: 375809638400,
    capacity_bytes: 118111600640,
    basis: "reported_capacity",
    received_at: "2026-08-14T16:56:00Z",
  };
  transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/storage-forecast", () => ({
    status: 200,
    headers: { "cache-control": "no-store" },
    body,
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-forecast-fits-");
  try {
    const json = await withRuntime(
      ["--json", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
      transport,
      { fs: fsLike },
    );
    assert.equal(json.code, ExitCode.Success, json.stdout);
    const post = transport.calls.at(-1);
    assert.equal(post?.method, "POST");
    assert.equal(post?.path, "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/storage-forecast");
    assert.deepEqual(post?.body, { playlist_id: "pl_LOBBY" });
    assert.equal(post?.headers?.["idempotency-key"], undefined, "a dry run writes nothing and mints no idempotency key");
    const envelope = JSON.parse(json.stdout) as Record<string, unknown>;
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data, body);

    const human = await withRuntime(
      ["--human", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
      transport,
      { fs: fsLike },
    );
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(
      projectHumanBody(human.stdout),
      /^Storage forecast\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nplaylist_id: pl_LOBBY\nfit: fits\nexcluded pages: 0\nrequired: 350 GiB\ncapacity: 110 GiB\nbasis: reported_capacity\nreceived_at: 2026-08-14T16:56:00Z\n?$/,
    );

    // An optional expected playlist revision rides in the request body; a
    // playlist that changed since the caller read it is revision_conflict.
    const guarded = await withRuntime(
      ["--json", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY", "--playlist-rev", "7"],
      transport,
      { fs: fsLike },
    );
    assert.equal(guarded.code, ExitCode.Success, guarded.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { playlist_id: "pl_LOBBY", playlist_revision: 7 });

    // A report older than 24 hours is stale but still forecast from.
    body = { ...body, received_at: "2026-08-13T16:00:00Z" };
    const stale = await withRuntime(
      ["--human", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
      transport,
      { fs: fsLike },
    );
    assert.equal(stale.code, ExitCode.Success, stale.stdout);
    assert.match(projectHumanBody(stale.stdout), /^Storage forecast \(stale\)\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nplaylist_id: pl_LOBBY\nfit: fits\n/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen storage-forecast explains a partial fit with the excluded page count", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/storage-forecast", () => ({
    status: 200,
    headers: { "cache-control": "no-store" },
    body: {
      fit: "partial",
      excluded_page_count: 1,
      required_bytes: 134217728000,
      capacity_bytes: 118111600640,
      basis: "reported_capacity",
      received_at: "2026-08-14T16:56:00Z",
    },
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-forecast-partial-");
  const human = await withRuntime(
    ["--human", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
    transport,
    { fs: fsLike },
  );
  assert.equal(human.code, ExitCode.Success, human.stdout);
  assert.match(
    projectHumanBody(human.stdout),
    /^Storage forecast\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nplaylist_id: pl_LOBBY\nfit: partial\nexcluded pages: 1\nrequired: 125 GiB\ncapacity: 110 GiB\nbasis: reported_capacity\nreceived_at: 2026-08-14T16:56:00Z\nwarning: [^\n]*Storage full[^\n]*free up storage[^\n]*\n?$/,
  );
  await rm(configDir, { recursive: true, force: true });
});

test("screen storage-forecast reports unknown without byte counts when there is no report", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/storage-forecast", () => ({
    status: 200,
    headers: { "cache-control": "no-store" },
    body: { fit: "unknown", excluded_page_count: 0, required_bytes: null, capacity_bytes: null, basis: "reported_capacity", received_at: null },
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-forecast-unknown-");
  const json = await withRuntime(
    ["--json", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
    transport,
    { fs: fsLike },
  );
  assert.equal(json.code, ExitCode.Success, json.stdout);
  assert.deepEqual(
    (JSON.parse(json.stdout) as Record<string, unknown>).data,
    { fit: "unknown", excluded_page_count: 0, required_bytes: null, capacity_bytes: null, basis: "reported_capacity", received_at: null },
  );

  const human = await withRuntime(
    ["--human", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY"],
    transport,
    { fs: fsLike },
  );
  assert.match(projectHumanBody(human.stdout), /^Storage forecast\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nplaylist_id: pl_LOBBY\nfit: unknown\nexcluded pages: 0\nbasis: reported_capacity\n?$/);
  assert.doesNotMatch(human.stdout, /required|capacity:|received_at|stale/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen storage-forecast maps a changed playlist to revision_conflict and a nonzero exit", async () => {
  const transport = new FakeTransport();
  transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/storage-forecast", () => ({
    status: 412,
    headers: { "content-type": "application/problem+json", "x-request-id": "req_forecast_conflict" },
    body: {
      type: "https://screenrig.ai/problems/revision-conflict",
      title: "Playlist changed",
      status: 412,
      code: "revision_conflict",
      detail: "server wording",
      current_revision: 8,
    },
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-forecast-conflict-");
  const json = await withRuntime(
    ["--json", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY", "--playlist-rev", "7"],
    transport,
    { fs: fsLike },
  );
  assert.equal(json.code, ExitCode.Precondition, json.stdout);
  const envelope = JSON.parse(json.stdout) as Record<string, unknown>;
  assert.equal(envelope.ok, false);
  const error = envelope.error;
  assert.ok(error && typeof error === "object", json.stdout);
  const problem = error as Record<string, unknown>;
  assert.equal(problem.code, "revision_conflict");
  assert.equal(problem.status, 412);

  const human = await withRuntime(
    ["--human", "screen", "storage-forecast", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_LOBBY", "--playlist-rev", "7"],
    transport,
    { fs: fsLike },
  );
  assert.equal(human.code, ExitCode.Precondition, human.stdout);
  await rm(configDir, { recursive: true, force: true });
});

test("screen list appends the platform column only when a screen reports a host", async () => {
  const transport = new FakeTransport();
  const items = [
    hostScreen({ host: SAMPLE_HOST, recovery_pending: { expires_at: "2026-09-13T08:00:00Z" } }),
    hostScreen({ id: "scr_BROWSERAAAAAAAAAAAAAAAA", label: "Cafe", public_id: "scr_public_cafe" }),
  ];
  let body: unknown = { items };
  transport.on("GET", "/api/screens", () => ({ status: 200, headers: {}, body }));
  const { configDir, fsLike } = await hostConfigFs("screen-list-platform-");

  const human = await withRuntime(["--human", "screen", "list"], transport, { fs: fsLike });
  assert.equal(human.code, ExitCode.Success, human.stdout);
  const lines = projectHumanBody(human.stdout).split("\n");
  assert.equal(lines[0], "Screens");
  assert.match(lines[1]!, /^ID\s+LABEL\s+STATE\s+PLATFORM$/);
  assert.match(lines[2]!, /^scr_PAIRINGAAAAAAAAAAAAAAAA\s+Lobby\s+active\s+tizen\s+recovery pending until 2026-09-13T08:00:00Z$/);
  assert.match(lines[3]!, /^scr_BROWSERAAAAAAAAAAAAAAAA\s+Cafe\s+active$/);
  assert.equal(lines[4], "{");

  const json = await withRuntime(["--json", "screen", "list"], transport, { fs: fsLike });
  const envelope = JSON.parse(json.stdout) as { data: { items: Array<Record<string, unknown>> } };
  assert.deepEqual(envelope.data.items[0]!.host, SAMPLE_HOST);
  assert.equal(envelope.data.items[1]!.host, undefined);

  body = { items: [items[1]] };
  const plain = await withRuntime(["--human", "screen", "list"], transport, { fs: fsLike });
  assert.match(projectHumanBody(plain.stdout).split("\n")[1]!, /^ID\s+LABEL\s+STATE$/);
  assert.doesNotMatch(plain.stdout, /PLATFORM/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen show distinguishes a released device from an ordinary archive", async () => {
  const transport = new FakeTransport();
  let body: Record<string, unknown> = hostScreen({ state: "archived", archive_reason: "device_reset", deletable: true, archived_at: "2026-09-21T10:00:00Z" });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body }));
  const { configDir, fsLike } = await hostConfigFs("screen-show-archived-");
  try {
    const json = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(json.code, ExitCode.Success, json.stdout);
    const envelope = JSON.parse(json.stdout) as { data: Record<string, unknown> };
    assert.equal(envelope.data.archive_reason, "device_reset");
    assert.equal(envelope.data.archived_at, "2026-09-21T10:00:00Z");

    const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(human.stdout, /Archived \(device_reset\) at 2026-09-21T10:00:00Z\nThe Player was reset on the device\./);
    assert.match(human.stdout, /screen delete scr_PAIRINGAAAAAAAAAAAAAAAA/);
    assert.doesNotMatch(human.stdout, /Restore with|retires/);

    body = hostScreen({ state: "archived", archive_reason: "device_unpair", deletable: true, archived_at: "2026-09-21T10:00:00Z" });
    const unpaired = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.match(unpaired.stdout, /\nArchived \(device_unpair\) at 2026-09-21T10:00:00Z\nThe paired browser unpaired itself\./);

    assert.match(unpaired.stdout, /screen delete scr_PAIRINGAAAAAAAAAAAAAAAA/);
    assert.doesNotMatch(unpaired.stdout, /Restore with/);

    // A reason this CLI does not know prints without an explanation; a
    // value that is not token-shaped is not printed at all.
    body = hostScreen({ state: "archived", archive_reason: "future_reason", archived_at: "2026-09-21T10:00:00Z" });
    const unknown = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.match(unknown.stdout, /\nArchived \(future_reason\) at 2026-09-21T10:00:00Z\nRestore with screen unarchive/);
    body = hostScreen({ state: "archived", archive_reason: "bad\nline" });
    const hostile = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.match(hostile.stdout, /\nArchived\nRestore with screen unarchive/);
    // archived_at prints only when it is an RFC 3339 instant.
    body = hostScreen({ state: "archived", archive_reason: "project", archived_at: "2026-09-21T10:00:00Z\u001b[2Jspoof" });
    const hostileAt = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.match(hostileAt.stdout, /\nArchived \(project\)\nThe project archived this screen\.\n/);
    assert.doesNotMatch(hostileAt.stdout, /\u001b\[2J/);

    // A screen archived before reasons were recorded still gets the recovery line.
    body = hostScreen({ state: "archived" });
    const legacy = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.match(legacy.stdout, /\nArchived\nRestore with screen unarchive scr_PAIRINGAAAAAAAAAAAAAAAA\./);

    body = hostScreen({ archive_reason: "project" });
    const active = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.doesNotMatch(active.stdout, /\nArchived|Restore with screen unarchive/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen show and list surface applications_unsupported health", async () => {
  const transport = new FakeTransport();
  const unsupported = hostScreen({ applications_unsupported: { at: "2026-09-22T09:00:00Z" } });
  const plain = hostScreen({ id: "scr_BROWSERAAAAAAAAAAAAAAAA", label: "Cafe", public_id: "scr_public_cafe" });
  transport.on("GET", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: unsupported }));
  transport.on("GET", "/api/screens/scr_BROWSERAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: plain }));
  transport.on("GET", "/api/screens", () => ({ status: 200, headers: {}, body: { items: [unsupported, plain] } }));
  const { configDir, fsLike } = await hostConfigFs("screen-applications-unsupported-");
  try {
    const human = await withRuntime(["--human", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(human.code, ExitCode.Success, human.stdout);
    assert.match(human.stdout, /\nThis player can't show applications or web pages \(since 2026-09-22T09:00:00Z\)\.\nIts manifest is unchanged: the player skips application and iframe primitives, and skips a page left with none\.\n?$/);
    const json = await withRuntime(["--json", "screen", "show", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.deepEqual((JSON.parse(json.stdout) as { data: Record<string, unknown> }).data.applications_unsupported, { at: "2026-09-22T09:00:00Z" });

    const other = await withRuntime(["--human", "screen", "show", "scr_BROWSERAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.doesNotMatch(other.stdout, /can't show applications/);
    const malformed = hostScreen({ id: "scr_BROWSERAAAAAAAAAAAAAAAA", applications_unsupported: { at: "yesterday\nforged line" } });
    transport.on("GET", "/api/screens/scr_BROWSERAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: malformed }));
    const garbled = await withRuntime(["--human", "screen", "show", "scr_BROWSERAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.doesNotMatch(garbled.stdout, /can't show applications|\nforged line/);
    transport.on("GET", "/api/screens/scr_BROWSERAAAAAAAAAAAAAAAA", () => ({ status: 200, headers: {}, body: plain }));

    const list = await withRuntime(["--human", "screen", "list"], transport, { fs: fsLike });
    const lines = projectHumanBody(list.stdout).split("\n");
    assert.match(lines[1]!, /^ID\s+LABEL\s+STATE$/);
    assert.match(lines[2]!, /^scr_PAIRINGAAAAAAAAAAAAAAAA\s+Lobby\s+active\s+applications unsupported$/);
    assert.match(lines[3]!, /^scr_BROWSERAAAAAAAAAAAAAAAA\s+Cafe\s+active$/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen list adds the reason column only when an archived screen reports one", async () => {
  const transport = new FakeTransport();
  const items = [
    hostScreen({ state: "archived", archive_reason: "device_reset", archived_at: "2026-09-21T10:00:00Z" }),
    hostScreen({ id: "scr_BROWSERAAAAAAAAAAAAAAAA", label: "Cafe", public_id: "scr_public_cafe", state: "archived" }),
  ];
  let body: unknown = { items };
  transport.on("GET", "/api/screens", () => ({ status: 200, headers: {}, body }));
  const { configDir, fsLike } = await hostConfigFs("screen-list-reason-");
  try {
    const human = await withRuntime(["--human", "screen", "list", "--state", "archived"], transport, { fs: fsLike });
    assert.equal(human.code, ExitCode.Success, human.stdout);
    const lines = projectHumanBody(human.stdout).split("\n");
    assert.match(lines[1]!, /^ID\s+LABEL\s+STATE\s+REASON$/);
    assert.match(lines[2]!, /^scr_PAIRINGAAAAAAAAAAAAAAAA\s+Lobby\s+archived\s+device_reset$/);
    assert.match(lines[3]!, /^scr_BROWSERAAAAAAAAAAAAAAAA\s+Cafe\s+archived$/);
    assert.equal(transport.calls.at(-1)?.query?.state, "archived");

    body = { items: [items[1]] };
    const plain = await withRuntime(["--human", "screen", "list", "--state", "archived"], transport, { fs: fsLike });
    assert.match(projectHumanBody(plain.stdout).split("\n")[1]!, /^ID\s+LABEL\s+STATE$/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen reload posts the reload route with an idempotency key and returns reload_id", async () => {
  const transport = memoryBackend({ now: () => new Date("2026-08-14T17:00:00.000Z") });
  const paired = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport);
  assert.equal(paired.code, ExitCode.Success, paired.stdout);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => paired.configDir, settings: { XDG_CONFIG_HOME: paired.configDir } };
  const reloadCalls = () => transport.calls.filter((call) => call.path === "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/reload");
  try {
    // A screen still waiting to pair has no Player; the refusal points at screen show.
    const pending = await withRuntime(["--json", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.notEqual(pending.code, ExitCode.Success, pending.stdout);
    const refused = JSON.parse(pending.stdout) as { error: { code: string; next?: { command?: string } } };
    assert.equal(refused.error.code, "resource_conflict");
    assert.equal(refused.error.next?.command, "screenrig screen show scr_PAIRINGAAAAAAAAAAAAAAAA");

    const archived = await withRuntime(["--json", "screen", "archive", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(archived.code, ExitCode.Success, archived.stdout);
    const archivedScreen = (JSON.parse(archived.stdout) as { data: { revision: number; archive_reason?: string } }).data;
    assert.equal(archivedScreen.archive_reason, "project");

    // Reload works on an archived screen and leaves the revision alone.
    const result = await withRuntime(["--json", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const post = reloadCalls().at(-1);
    assert.ok(post, "must bind POST /api/screens/{id}/reload");
    assert.equal(post.method, "POST");
    assert.ok(post.headers?.["idempotency-key"], "a reload must carry an idempotency key");
    assert.equal(post.headers?.["if-match"], undefined, "If-Match is optional");
    assert.equal(post.body, undefined, "the reload route takes no body");
    const envelope = JSON.parse(result.stdout) as { ok: boolean; data: { reload_id: string; expires_at: string; state: string } };
    assert.equal(envelope.ok, true);
    assert.match(envelope.data.reload_id, /^[A-Za-z0-9_-]{8,64}$/);
    // A reload waits 24 hours by default, and this screen has never been online.
    assert.equal(envelope.data.expires_at, "2026-08-15T17:00:00.000Z");
    assert.equal(envelope.data.state, "queued");

    const guarded = await withRuntime(
      ["--human", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--expect-rev", String(archivedScreen.revision)],
      transport,
      { fs: fsLike },
    );
    assert.equal(guarded.code, ExitCode.Success, guarded.stdout);
    assert.equal(reloadCalls().at(-1)?.headers?.["if-match"], `"${archivedScreen.revision}"`);
    assert.match(projectHumanBody(guarded.stdout), /^Reload accepted\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nreload_id: \S+\nstate: queued\nexpires_at: 2026-08-15T17:00:00\.000Z\n/);
    assert.match(guarded.stdout, /The screen is offline, so the reload waits: it is sent when the screen comes online before expires_at\. Cancel it with screen command cancel scr_PAIRINGAAAAAAAAAAAAAAAA rld_\S+\./);

    const stale = await withRuntime(
      ["--json", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--expect-rev", String(archivedScreen.revision - 1)],
      transport,
      { fs: fsLike },
    );
    assert.notEqual(stale.code, ExitCode.Success, stale.stdout);
    assert.equal((JSON.parse(stale.stdout) as { error: { code: string } }).error.code, "revision_conflict");

    const replayed = await withRuntime(
      ["--json", "--idempotency-key", "reload-replay-key-0001", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
      transport,
      { fs: fsLike },
    );
    const again = await withRuntime(
      ["--json", "--idempotency-key", "reload-replay-key-0001", "screen", "reload", "scr_PAIRINGAAAAAAAAAAAAAAAA"],
      transport,
      { fs: fsLike },
    );
    assert.equal(replayed.code, ExitCode.Success, replayed.stdout);
    assert.equal(again.code, ExitCode.Success, again.stdout);
    assert.equal(reloadCalls().at(-1)?.headers?.["idempotency-key"], "reload-replay-key-0001");
    assert.equal(
      (JSON.parse(again.stdout) as { data: { reload_id: string } }).data.reload_id,
      (JSON.parse(replayed.stdout) as { data: { reload_id: string } }).data.reload_id,
    );
  } finally {
    await rm(paired.configDir, { recursive: true, force: true });
  }
});

test("screen reload validates its id and revision before calling the server and rejects a malformed answer", async () => {
  const transport = new FakeTransport();
  let body: unknown = { expires_at: "2026-08-14T17:10:00.000Z" };
  transport.on("POST", "/api/screens/scr_TEST/reload", () => ({ status: 202, headers: {}, body }));
  const { configDir, fsLike } = await hostConfigFs("screen-reload-usage-");
  try {
    for (const argv of [["screen", "reload"], ["screen", "reload", "scr_TEST", "--expect-rev", "oops"]]) {
      const result = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
      assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
    }
    assert.equal(transport.calls.length, 0, "invalid reloads must not reach the server");

    const malformed = await withRuntime(["--json", "screen", "reload", "scr_TEST"], transport, { fs: fsLike });
    assert.notEqual(malformed.code, ExitCode.Success, malformed.stdout);
    assert.match((JSON.parse(malformed.stdout) as { error: { detail: string } }).error.detail, /ScreenReloadAccepted/);

    body = { reload_id: "rld\n0001forged", expires_at: "2026-08-14T17:10:00.000Z" };
    const badId = await withRuntime(["--json", "screen", "reload", "scr_TEST"], transport, { fs: fsLike });
    assert.notEqual(badId.code, ExitCode.Success, badId.stdout);
    assert.match((JSON.parse(badId.stdout) as { error: { detail: string } }).error.detail, /ScreenReloadAccepted/);

    body = { reload_id: "rld_00000001", expires_at: "2026-08-14T17:10:00.000Z" };
    const stateless = await withRuntime(["--json", "screen", "reload", "scr_TEST"], transport, { fs: fsLike });
    assert.notEqual(stateless.code, ExitCode.Success, stateless.stdout);
    assert.match((JSON.parse(stateless.stdout) as { error: { detail: string } }).error.detail, /ScreenReloadAccepted/);

    body = { reload_id: "rld_00000001", expires_at: "2026-08-14T17:10:00.000Z", state: "sent" };
    const ok = await withRuntime(["--json", "screen", "reload", "scr_TEST"], transport, { fs: fsLike });
    assert.equal(ok.code, ExitCode.Success, ok.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen reload encodes the id and keeps the server's problems", async () => {
  const transport = new FakeTransport();
  let answer: TransportResponse = { status: 404, headers: { "content-type": "application/problem+json" }, body: { type: "https://screenrig.ai/problems/not-found", title: "Resource was not found", status: 404, code: "not_found", detail: "Resource was not found." } };
  transport.on("POST", /^\/api\/screens\/[^/]+\/reload$/, () => answer);
  const { configDir, fsLike } = await hostConfigFs("screen-reload-ids-");
  try {
    const missing = await withRuntime(["--json", "screen", "reload", "scr_TEST"], transport, { fs: fsLike });
    const missingError = (JSON.parse(missing.stdout) as { error: { code: string; detail: string } }).error;
    assert.equal(missingError.code, "not_found");
    assert.equal(missingError.detail, "Resource was not found.");

    answer = { status: 202, headers: {}, body: { reload_id: "rld_00000001", expires_at: "2026-08-14T17:10:00.000Z", state: "sent" } };
    const traversal = await withRuntime(["--json", "screen", "reload", "scr_TEST/../../project"], transport, { fs: fsLike });
    assert.equal(traversal.code, ExitCode.Success, traversal.stdout);
    assert.equal(transport.calls.at(-1)?.path, "/api/screens/scr_TEST%2F..%2F..%2Fproject/reload");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen help describes reload, archive recovery, and archive reasons", () => {
  const reload = commandHelp(["screen", "reload"]).usage;
  assert.match(reload, /screen reload \[options\] \[id\.\.\.\]/);
  assert.match(reload, /--expect-rev/);
  assert.match(reload, /reload_id/);
  assert.match(reload, /ten minutes/);
  assert.match(reload, /--expires-in <DURATION>\s+How long the reload waits for an offline screen to come online: 60s to\s+24h/);
  assert.match(reload, /an offline screen holds it queued \(state queued\) and is sent it when it comes online, for 24 hours by default/);
  assert.match(reload, /screen command cancel ID COMMAND_ID/);
  assert.match(reload, /archived screens/);
  assert.match(reload, /resource_conflict/);
  assert.match(reload, /screenrig screen reload scr_SCREEN/);
  assert.match(reload, /screenrig screen reload scr_SCREEN --expires-in 2h/);
  const unarchive = commandHelp(["screen", "unarchive"]).usage;
  assert.match(unarchive, /device_reset/);
  assert.match(unarchive, /device_unpair/);
  assert.match(unarchive, /no re-pairing/);
  assert.match(unarchive, /previous device/);
  const remove = commandHelp(["screen", "delete"]).usage;
  assert.match(remove, /screen_archive_required/);
  assert.match(remove, /device_reset[\s\S]*device_unpair/);
  assert.match(remove, /deletable[\s\S]*replacement device alone/);
  assert.match(commandHelp(["screen", "replace"]).usage, /swap devices[\s\S]*keeps the previous device/);
  assert.match(commandHelp(["screen", "recover"]).usage, /previous key moves to a separate archived screen/);
  for (const command of ["list", "show", "archive", "unarchive", "delete", "replace", "recover"]) {
    assert.doesNotMatch(commandHelp(["screen", command]).usage, /holds no key|keeps no binding|fifteen-minute grace|retire[s]? the old key/i, command);
  }
  assert.match(commandHelp(["screen", "archive"]).usage, /resumes on screen unarchive/);
  assert.match(commandHelp(["screen", "show"]).usage, /archive_reason and archived_at[\s\S]*applications_unsupported/);
  assert.match(commandHelp(["screen", "list"]).usage, /REASON column/);
});

test("screen recover confirms a pending offer with a fresh idempotency key and prints the screen summary", async () => {
  const transport = new FakeTransport();
  const recovered = hostScreen({ host: SAMPLE_HOST, revision: 4 });
  transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/recovery/confirm", (req) => ({
    status: 200, headers: { etag: '"4"', "x-request-id": req.headers?.["x-request-id"] ?? "req_recover" }, body: recovered,
  }));
  const { configDir, fsLike } = await hostConfigFs("screen-recover-");

  const first = await withRuntime(["--json", "screen", "recover", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(first.code, ExitCode.Success, first.stdout);
  const envelope = JSON.parse(first.stdout) as { ok: boolean; data: Record<string, unknown> };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.revision, 4);
  assert.deepEqual(envelope.data.host, SAMPLE_HOST);
  const call = transport.calls.at(-1)!;
  assert.equal(call.method, "POST");
  assert.equal(call.body, undefined);
  const firstKey = call.headers?.["idempotency-key"];
  assert.ok(firstKey, "confirm carries an Idempotency-Key");
  assert.equal(call.headers?.["if-match"], undefined);

  const second = await withRuntime(["--human", "screen", "recover", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--expect-rev", "3"], transport, { fs: fsLike });
  assert.equal(second.code, ExitCode.Success, second.stdout);
  const secondCall = transport.calls.at(-1)!;
  assert.notEqual(secondCall.headers?.["idempotency-key"], firstKey, "each invocation mints its own key");
  assert.equal(secondCall.headers?.["if-match"], '"3"');
  assert.match(projectHumanBody(second.stdout), /^Recovered screen scr_PAIRINGAAAAAAAAAAAAAAAA\nscreen_id: scr_PAIRINGAAAAAAAAAAAAAAAA\nlabel: Lobby\nstate: active\nrevision: 4\npublic_id: scr_public_pairing\nplatform: tizen\n/);
  assert.match(second.stdout, /previous key moved to a separate archived screen marked replaced/);
  await rm(configDir, { recursive: true, force: true });
});

test("screen recover through the memory backend clears recovery_pending", async () => {
  const transport = memoryBackend();
  const { code, configDir } = await withAuthenticatedRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport);
  assert.equal(code, ExitCode.Success);
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  const notOffered = await withRuntime(["--json", "screen", "recover", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
  assert.equal(notOffered.code, ExitCode.NotFound);
  assert.equal((JSON.parse(notOffered.stdout) as { error: { code: string } }).error.code, "recovery_not_offered");
  await rm(configDir, { recursive: true, force: true });
});

test("screen recover maps each recovery problem to a one-line message and a nonzero exit", async () => {
  const cases: Array<{ code: string; status: number; exit: number; detail: RegExp; next: RegExp }> = [
    { code: "recovery_not_offered", status: 404, exit: ExitCode.NotFound, detail: /^No recovery is pending for this screen\./, next: /screen show scr_PAIRINGAAAAAAAAAAAAAAAA/ },
    { code: "recovery_expired", status: 410, exit: ExitCode.Client, detail: /^The recovery offer for this screen has expired/, next: /screen show scr_PAIRINGAAAAAAAAAAAAAAAA/ },
    { code: "recovery_ambiguous", status: 409, exit: ExitCode.Conflict, detail: /^The display's identifiers are attached to more than one screen/, next: /screen pair <code>/ },
  ];
  for (const testCase of cases) {
    const transport = new FakeTransport();
    transport.on("POST", "/api/screens/scr_PAIRINGAAAAAAAAAAAAAAAA/recovery/confirm", () => ({
      status: testCase.status,
      headers: { "content-type": "application/problem+json", "x-request-id": "req_recover_problem" },
      body: {
        type: `https://screenrig.ai/problems/${testCase.code.replaceAll("_", "-")}`,
        title: "Recovery refused",
        status: testCase.status,
        code: testCase.code,
        detail: "server wording",
      },
    }));
    const { configDir, fsLike } = await hostConfigFs(`screen-recover-${testCase.code}-`);
    const json = await withRuntime(["--json", "screen", "recover", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(json.code, testCase.exit, json.stdout);
    const envelope = JSON.parse(json.stdout) as { ok: boolean; error: { code: string; status: number; detail: string; next?: { command: string } } };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, testCase.code);
    assert.equal(envelope.error.status, testCase.status);
    assert.match(envelope.error.detail, testCase.detail);
    assert.equal(envelope.error.detail.includes("\n"), false, "one line");
    assert.match(envelope.error.next?.command ?? "", testCase.next);
    assert.doesNotMatch(json.stdout, /SERIAL0001|DUID-TEST/);

    const human = await withRuntime(["--human", "screen", "recover", "scr_PAIRINGAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(human.code, testCase.exit);
    assert.equal(human.stdout, "");
    assert.match(human.stderr, testCase.detail.source.startsWith("^") ? new RegExp(`\\n${testCase.detail.source.slice(1)}`) : testCase.detail);
    await rm(configDir, { recursive: true, force: true });
  }
});

test("screen recover rejects a missing id before any request", async () => {
  const transport = new FakeTransport();
  const { configDir, fsLike } = await hostConfigFs("screen-recover-usage-");
  const result = await withRuntime(["--json", "screen", "recover"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Usage);
  assert.equal((JSON.parse(result.stdout) as { error: { code: string } }).error.code, "usage_error");
  assert.equal(transport.calls.length, 0);
  await rm(configDir, { recursive: true, force: true });
});

test("adding a schedule to a playlist a screen already runs needs no timezone override", async () => {
  const transport = memoryBackend();
  const { configDir, fsLike, file } = await scheduledPlaylistFixture(false, "tz-playlist-update-");
  await withRuntime(["--json", "screen", "pair", "--context", "Test context.", "ABC234"], transport, { fs: fsLike });
  await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  await withRuntime(
    ["--json", "screen", "assign", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--playlist-id", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );

  const scheduled = await scheduledPlaylistFixture(true, "tz-playlist-update-src-");
  transport.calls.length = 0;
  const result = await withRuntime(
    ["--json", "playlist", "update", "pl_AAAAAAAAAAAAAAAAAAAAAAAA", scheduled.file, "--expect-rev", "1"],
    transport,
    { fs: fsLike },
  );
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.equal(transport.calls.some((call) => call.method === "PUT"), true);
  await rm(configDir, { recursive: true, force: true });
  await rm(scheduled.configDir, { recursive: true, force: true });
});

test("app upload given a packed archive or a missing path is a usage error naming the directory requirement", async () => {
  const configDir = await testTemp("upload-archive-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const archive = path.join(configDir, "qa-app.zip");
  await writeFile(archive, "packed bytes");
  try {
    for (const [argv, detail] of [
      [["app", "upload", "--context", "Test context.", archive], /is a file\. Pass the built application directory/],
      [["app", "update", "app_AAAAAAAAAAAAAAAAAAAAAAAA", archive], /is a file\. Pass the built application directory/],
      [["app", "upload", "--context", "Test context.", path.join(configDir, "missing")], /does not exist\. Pass the built application directory/],
    ] as const) {
      const transport = new FakeTransport();
      const result = await withRuntime(["--json", ...argv], transport, { fs: fsLike });
      assert.equal(result.code, ExitCode.Usage, result.stdout);
      const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string; next: { command: string } } };
      assert.equal(envelope.error.code, "usage_error");
      assert.match(envelope.error.detail, detail);
      assert.match(envelope.error.next.command, /\.\/DIRECTORY$/);
      assert.equal(transport.calls.length, 0);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("app upload reports the release id an application primitive needs", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("release-id-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const appDir = path.join(configDir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");

  const result = await withRuntime(["--json", "app", "upload", "--context", "Test context.", appDir, "--poll-ms", "1"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const envelope = JSON.parse(result.stdout) as {
    data: { application: { id: string; release_id: string }; operation: { state: string } };
  };
  // release_id is required on the accepted response, so it is available without
  // reading the operation result.
  assert.equal(envelope.data.application.release_id, "rel_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(envelope.data.operation.state, "succeeded");
  await rm(configDir, { recursive: true, force: true });
});

test("app rename changes metadata without packing or publishing a release", async () => {
  for (const expectedRevision of [undefined, "7"]) {
    const transport = memoryBackend();
    transport.on("PATCH", "/api/applications/app_EXISTING", (request) => {
      assert.equal(request.headers?.["if-match"], expectedRevision ? '"7"' : undefined);
      assert.ok(request.headers?.["idempotency-key"]);
      assert.deepEqual(request.body, { name: "Lobby 🚀" });
      return { status: 200, headers: { etag: '"8"' }, body: { id: "app_EXISTING", name: "Lobby 🚀", revision: 8, latest_ready_release: "rel_KEEP" } };
    });
    const result = await withAuthenticatedRuntime(["--json", "app", "rename", "app_EXISTING", "--name", "  Lobby 🚀  ", ...(expectedRevision ? ["--expect-rev", expectedRevision] : [])], transport);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).data, { id: "app_EXISTING", name: "Lobby 🚀", revision: 8, latest_ready_release: "rel_KEEP" });
    assert.deepEqual(transport.calls.map((call) => `${call.method} ${call.path}`), ["PATCH /api/applications/app_EXISTING"]);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("app rename rejects invalid names and revisions before making requests", async () => {
  for (const flags of [[], ["--name", " "], ["--name", "a\n"], ["--name", "🚀".repeat(121)], ["--name", "ok", "--expect-rev", "0"]]) {
    const transport = memoryBackend();
    const result = await withAuthenticatedRuntime(["--json", "app", "rename", "app_EXISTING", ...flags], transport);
    assert.equal(result.code, ExitCode.Usage, result.stdout);
    assert.equal(transport.calls.length, 0);
    await rm(result.configDir, { recursive: true, force: true });
  }
});

test("app rename preserves a server revision conflict in the error envelope", async () => {
  const transport = memoryBackend();
  transport.on("PATCH", "/api/applications/app_EXISTING", () => ({
    status: 412, headers: { "content-type": "application/problem+json" },
    body: makeProblem("revision_conflict", "Revision conflict", 412, "The application changed.", { current_revision: 8 }),
  }));
  const result = await withAuthenticatedRuntime(["--json", "app", "rename", "app_EXISTING", "--name", "Lobby", "--expect-rev", "7"], transport);
  assert.notEqual(result.code, ExitCode.Success);
  assert.equal(JSON.parse(result.stdout).error.code, "revision_conflict");
  assert.equal(JSON.parse(result.stdout).error.current_revision, 8);
  await rm(result.configDir, { recursive: true, force: true });
});

test("app update publishes to the existing application with revision and release output", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("app-update-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" }, fsLike);
  const appDir = path.join(configDir, "app");
  await mkdir(appDir);
  await writeFile(path.join(appDir, "index.html"), "<!doctype html><html><head></head><body>updated</body></html>");
  const result = await withRuntime(["--json", "app", "update", "app_EXISTING", appDir, "--expect-rev", "7", "--no-wait"], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.equal(JSON.parse(result.stdout).data.application.id, "app_EXISTING");
  assert.equal(JSON.parse(result.stdout).data.application.release_id, "rel_NEW");
  const declareCall = transport.calls.find((call) => call.path === "/api/applications/app_EXISTING/uploads")!;
  assert.equal(declareCall.headers?.["if-match"], '"7"');
  assert.ok(declareCall.headers?.["idempotency-key"]);
  assert.equal((declareCall.body as { name?: string }).name, undefined, "an update keeps the application's name");
  const count = transport.calls.length;
  for (const flags of [["--expect-rev", "0"], ["--expect-rev", "7", "--name", "changed"]]) {
    const invalid = await withRuntime(["--json", "app", "update", "app_EXISTING", appDir, ...flags], transport, { fs: fsLike });
    assert.equal(invalid.code, ExitCode.Usage, invalid.stdout);
    assert.equal(transport.calls.length, count, "invalid update does not upload or request capabilities");
  }
  await rm(configDir, { recursive: true, force: true });
});

test("playlist help lists extended transitions and their authoring rules", () => {
  for (const path of [["playlist", "validate"]]) {
    const help = commandHelp(path).usage;
    for (const type of ["crossfade", "swipe-left", "swipe-right", "swipe-up", "swipe-down", "dip", "wipe-left", "wipe-right", "wipe-up", "wipe-down", "slide-left", "slide-right", "slide-up", "slide-down", "stinger"]) assert.ok(help.includes(type), type);
    assert.match(help, /2000 through 6000/);
    assert.match(help, /60% of duration_ms/);
  }
});

test("playlist create forwards swipe transition and object enter on a full page", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("playlist-motion-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const fullPage = {
    id: "poster",
    canvas: { width: 1920, height: 1080, viewport_fit: "contain", background: "#000000FF" },
    transition: { type: "swipe-left", duration_ms: 600 },
    advance: { mode: "duration", after_ms: 8000 },
    primitives: [
      {
        id: "hero",
        primitive: "image",
        selector: { by: "id", media_id: "med_AAAAAAAAAAAAAAAAAAAAAAAA" },
        rect: { x: 0, y: 0, width: 1920, height: 1080 },
        layer: 0,
        content_fit: "contain",
      },
      {
        id: "caption",
        primitive: "image",
        selector: { by: "id", media_id: "med_BBBBBBBBBBBBBBBBBBBBBBBB" },
        rect: { x: 80, y: 860, width: 1760, height: 160 },
        layer: 2,
        content_fit: "contain",
        enter: { type: "fade-up" },
      },
    ],
  };
  const file = path.join(configDir, "playlist.json");
  await writeFile(file, JSON.stringify({ name: "Lobby", pages: [fullPage] }));
  const result = await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const posted = transport.calls.find((call) => call.method === "POST" && call.path === "/api/playlists");
  const body = posted?.body as { pages: Array<Record<string, unknown>> };
  assert.deepEqual(body.pages[0], fullPage);
  await rm(configDir, { recursive: true, force: true });
});

test("playlist create refuses a text primitive and points at media upload and cards", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("playlist-text-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const file = path.join(configDir, "playlist.json");
  await writeFile(
    file,
    JSON.stringify({
      name: "Lobby",
      pages: [{ id: "intro", primitives: [{ id: "title", primitive: "text", text: "Welcome" }] }],
    }),
  );
  const result = await withRuntime(["--json", "playlist", "create", "--context", "Test context.", file], transport, { fs: fsLike });
  assert.equal(result.code, ExitCode.Usage, result.stdout);
  const envelope = JSON.parse(result.stdout) as { error: { code: string; detail: string; next?: { command: string } } };
  assert.equal(envelope.error.code, "usage_error");
  assert.match(envelope.error.detail, /Upload a finished still with media upload, or use a built-in card for live text/);
  assert.equal(envelope.error.next?.command, "screenrig media upload --help");
  assert.equal(transport.calls.some((call) => call.method === "POST" && call.path === "/api/playlists"), false);
  await rm(configDir, { recursive: true, force: true });
});

test("playback list, media filters, media update, and app --name bind the consumer routes", async () => {
  const transport = memoryBackend();
  const configDir = await testTemp("consumer-surface-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(
    path.join(configDir, "screenrig", "config.json"),
    { api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret" },
    fsLike,
  );
  const appDir = path.join(configDir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");
  const mediaFile = path.join(configDir, "lobby-poster.png");
  await writeFile(mediaFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]));

  try {
    const playback = await withRuntime(
      ["--json", "playback", "list", "--screen-id", "scr_PAIRINGAAAAAAAAAAAAAAAA", "--media-id", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--day", "2026-08-14"],
      transport,
      { fs: fsLike },
    );
    assert.equal(playback.code, ExitCode.Success, playback.stdout);
    const playbackEnvelope = JSON.parse(playback.stdout) as { data: { items: Array<{ primitive?: string; filename: string }> } };
    assert.equal(playbackEnvelope.data.items[0]?.primitive, "video", "PlaybackAggregate.primitive passes through");
    assert.match(playback.stdout, /"primitive"/);
    const playbackCall = transport.calls.find((call) => call.path === "/api/playback");
    assert.deepEqual(playbackCall?.query, {
      screen_id: "scr_PAIRINGAAAAAAAAAAAAAAAA",
      media_id: "med_AAAAAAAAAAAAAAAAAAAAAAAA",
      day: "2026-08-14",
    });

    const badDay = await withRuntime(["--json", "playback", "list", "--day", "14-08-2026"], transport, { fs: fsLike });
    assert.equal(badDay.code, ExitCode.Usage, badDay.stdout);

    const namedUpload = await withRuntime(
      ["--json", "app", "upload", "--context", "Test context.", appDir, "--name", "Lobby board", "--no-wait"],
      transport,
      { fs: fsLike },
    );
    assert.equal(namedUpload.code, ExitCode.Success, namedUpload.stdout);
    const declarations = () => transport.calls.filter((call) => call.method === "POST" && call.path === "/api/applications/uploads");
    assert.equal((declarations().at(-1)!.body as { name: string }).name, "Lobby board");
    const unicodeName = "Engineering — Fleet and usage lab";
    const unicodeUpload = await withRuntime(["--json", "app", "upload", "--context", "Test context.", appDir, "--name", unicodeName, "--no-wait"], transport, { fs: fsLike });
    assert.equal(unicodeUpload.code, ExitCode.Success, unicodeUpload.stdout);
    assert.equal((declarations().at(-1)!.body as { name: string }).name, unicodeName);
    assert.equal(declarations().at(-1)!.headers?.["screenrig-application-name*"], undefined);

    const mediaUpload = await withRuntime(
      ["--json", "media", "upload", "--context", "Test context.", mediaFile, "--no-transcode", "--tag", "lobby"],
      transport,
      { fs: fsLike, signedRawPut: async () => ({ status: 200 }) },
    );
    assert.equal(mediaUpload.code, ExitCode.Success, mediaUpload.stdout);
    const declare = transport.calls.find((call) => call.path === "/api/media/uploads");
    assert.equal((declare?.body as { tag?: string }).tag, "lobby");
    assert.equal((declare?.body as { source_filename?: string }).source_filename, "lobby-poster.png");
    const mediaEnvelope = JSON.parse(mediaUpload.stdout) as { data: { upload: { tag?: string; source_filename?: string } } };
    assert.equal(mediaEnvelope.data.upload.tag, "lobby");
    assert.equal(mediaEnvelope.data.upload.source_filename, "lobby-poster.png");

    const shown = await withRuntime(["--json", "media", "show", "med_AAAAAAAAAAAAAAAAAAAAAAAA"], transport, { fs: fsLike });
    assert.equal(shown.code, ExitCode.Success, shown.stdout);
    const shownEnvelope = JSON.parse(shown.stdout) as { data: { filename: string; source_filename?: string } };
    assert.equal(shownEnvelope.data.source_filename, "lobby-poster.png");
    assert.equal(shownEnvelope.data.filename, "lobby-poster.png", "same extension: the stored name is the source name");

    transport.calls.length = 0;
    const listed = await withRuntime(
      ["--json", "media", "list", "--tag", "lobby", "--primitive", "image"],
      transport,
      { fs: fsLike },
    );
    assert.equal(listed.code, ExitCode.Success, listed.stdout);
    const listCall = transport.calls.find((call) => call.method === "GET" && call.path === "/api/media");
    assert.deepEqual(listCall?.query, { tag: "lobby", primitive: "image" });
    const listedEnvelope = JSON.parse(listed.stdout) as { data: { items: Array<{ tag?: string; source_filename?: string }> } };
    assert.equal(listedEnvelope.data.items[0]?.tag, "lobby");
    assert.equal(listedEnvelope.data.items[0]?.source_filename, "lobby-poster.png", "media list carries the handle");

    const updated = await withRuntime(
      ["--json", "media", "update", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--tag", "lobby2", "--expect-rev", "1"],
      transport,
      { fs: fsLike },
    );
    assert.equal(updated.code, ExitCode.Success, updated.stdout);
    const patch = transport.calls.find((call) => call.method === "PATCH" && call.path === "/api/media/med_AAAAAAAAAAAAAAAAAAAAAAAA");
    assert.deepEqual(patch?.body, { tag: "lobby2" });
    assert.equal(patch?.headers?.["if-match"], '"1"');

    const cleared = await withRuntime(
      ["--json", "media", "update", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--clear-tag", "--expect-rev", "2"],
      transport,
      { fs: fsLike },
    );
    assert.equal(cleared.code, ExitCode.Success, cleared.stdout);
    const clearPatch = transport.calls.find((call) => call.method === "PATCH" && call.path === "/api/media/med_AAAAAAAAAAAAAAAAAAAAAAAA" && (call.body as { tag: unknown }).tag === null);
    assert.deepEqual(clearPatch?.body, { tag: null });

    const both = await withRuntime(
      ["--json", "media", "update", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--tag", "lobby", "--clear-tag", "--expect-rev", "3"],
      transport,
      { fs: fsLike },
    );
    assert.equal(both.code, ExitCode.Usage, both.stdout);

    const badTag = await withRuntime(
      ["--json", "media", "list", "--tag", "not_a_tag"],
      transport,
      { fs: fsLike },
    );
    assert.equal(badTag.code, ExitCode.Usage, badTag.stdout);

    const badPrimitive = await withRuntime(
      ["--json", "media", "list", "--primitive", "iframe"],
      transport,
      { fs: fsLike },
    );
    assert.equal(badPrimitive.code, ExitCode.Usage, badPrimitive.stdout);
    assert.match(JSON.parse(badPrimitive.stdout).error.detail, /--primitive must be image, video, or audio/);

    const unknownKind = await withRuntime(
      ["--json", "media", "list", "--kind", "image"],
      transport,
      { fs: fsLike },
    );
    assert.equal(unknownKind.code, ExitCode.Usage, unknownKind.stdout);
    assert.match(JSON.parse(unknownKind.stdout).error.detail, /media list does not accept --kind/);
    const tagSet = await withRuntime(["media", "update", "med_AAAAAAAAAAAAAAAAAAAAAAAA", "--tags", "Summer,Drinks"], transport, { fs: fsLike });
    assert.equal(tagSet.code, ExitCode.Success, tagSet.stdout);
    assert.deepEqual(transport.calls.filter(c => c.method === "PATCH" && c.path.startsWith("/api/media/")).at(-1)?.body, { tags: ["Summer", "Drinks"] });
    const selectorFile = path.join(configDir, "selector.json");
    const selector = { by: "tag", tags: { all: ["Summer", "Drinks"], none: ["Expired"] }, batch_size: 3 };
    await writeFile(selectorFile, JSON.stringify(selector));
    const weighted = { by: "tag", tag: "Sponsor", order: "weighted", one_at_a_time: true, fit: "aspect", weights: { "tag:Acme": 60, "tag:Bolt": 40 } };
    transport.on("POST", "/api/selectors/preview", (request) => ({ status: 200, headers: {}, body: JSON.stringify(request.body).includes("weighted") ? {
      matched_count: 2, cycle: 10, selector: weighted,
      candidates: [{ media_id: "med_a", filename: "a.png", tags: ["Acme"], weight: 6, share_percent: 60 }, { media_id: "med_b", filename: "b.png", tags: ["Bolt"], weight: 4, share_percent: 40 }],
      excluded: [{ media_id: "med_c", filename: "c.png", tags: [], reason: "aspect_mismatch" }],
    } : { matched_count: 40, candidates: [], selector } }));
    const preview = await withRuntime(["media", "selector-preview", selectorFile, "--primitive", "video"], transport, { fs: fsLike });
    assert.equal(preview.code, ExitCode.Success, preview.stdout);
    assert.deepEqual(transport.calls.filter(c => c.path === "/api/selectors/preview").at(-1)?.body, { primitive: "video", selector });

    // A weighted, aspect-fitted selector: --rect goes to the server, expected shares and left-out files print.
    await writeFile(selectorFile, JSON.stringify(weighted));
    const shares = await withRuntime(["media", "selector-preview", selectorFile, "--primitive", "image", "--rect", "1080x1920"], transport, { fs: fsLike });
    assert.equal(shares.code, ExitCode.Success, shares.stdout);
    assert.deepEqual(transport.calls.filter(c => c.path === "/api/selectors/preview").at(-1)?.body, { primitive: "image", selector: weighted, rect: { width: 1080, height: 1920 } });
    const sharesData = JSON.parse(shares.stdout).data;
    assert.equal(sharesData.cycle, 10);
    assert.equal(sharesData.candidates[0].share_percent, 60);
    assert.equal(sharesData.excluded[0].reason, "aspect_mismatch");
    const badRect = await withRuntime(["media", "selector-preview", selectorFile, "--primitive", "image", "--rect", "wide"], transport, { fs: fsLike });
    assert.equal(badRect.code, ExitCode.Usage, badRect.stdout);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

for (const argv of [
 ["screen", "update", "scr_TEST", "--name", "Updated"],
 ["screen", "set-timezone", "scr_TEST", "--timezone", "UTC"],
 ["screen", "archive", "scr_TEST"], ["screen", "unarchive", "scr_TEST"],
 ["screen", "delete", "scr_TEST"], ["screen", "rotate-public-id", "scr_TEST"],
 ["media", "update", "med_TEST", "--tag", "Updated"], ["media", "delete", "med_TEST"],
 ["playlist", "delete", "pl_TEST"], ["app", "delete", "app_TEST"], ["kv", "delete", "key", "--app-id", "app_TEST"],
 ["kv", "set", "key", "--app-id", "app_TEST", "--json-value", "{}"],
]) test(`revision is optional on ${argv.slice(0,2).join(" ")}`, async () => {
 const transport = new FakeTransport();
 const configDir = await testTemp("optional-revision-");
 const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
 await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret"}, fsLike);
 const mutations: any[] = [];
 const paths = ["/api/screens/scr_TEST", "/api/screens/scr_TEST/archive", "/api/screens/scr_TEST/unarchive", "/api/screens/scr_TEST/public-id/rotate", "/api/media/med_TEST", "/api/playlists/pl_TEST", "/api/applications/app_TEST", "/api/applications/app_TEST/kv/key"];
 for (const method of ["PATCH", "POST", "PUT", "DELETE"] as const) for (const target of paths) transport.on(method, target, request => {
  mutations.push(request);
  return {status: method === "DELETE" ? 204 : 200, headers: {}, body: {id: argv[2], revision: 8, key: "key", value_base64: "e30=", content_type: "application/json"}};
 });
 try {
  const result = await withRuntime(["--json", ...argv], transport, {fs: fsLike});
  assert.equal(result.code, ExitCode.Success, result.stdout);
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].headers?.["if-match"], undefined);
  assert.equal(transport.calls.filter(call => call.method === "GET").length, 0, "no revision lookup");
 } finally { await rm(configDir, {recursive: true, force: true}); }
});

test("app delete guards the revision and reports application_in_use", async () => {
 const transport = new FakeTransport();
 const configDir = await testTemp("app-delete-");
 const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
 await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {api_url: "https://api.screenrig.ai", project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret"}, fsLike);
 let inUse = false;
 transport.on("DELETE", "/api/applications/app_TEST", (): TransportResponse => inUse
  ? {status: 409, headers: {"content-type": "application/problem+json"}, body: {type: "https://screenrig.ai/problems/application_in_use", title: "Application in use", status: 409, code: "application_in_use", detail: "A live manifest still references one of the application's releases."}}
  : {status: 204, headers: {}, body: undefined});
 try {
  let result = await withRuntime(["--json", "app", "delete", "app_TEST", "--expect-rev", "3"], transport, {fs: fsLike});
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const call = transport.calls.at(-1)!;
  assert.equal(call.method, "DELETE");
  assert.equal(call.headers?.["if-match"], '"3"');
  assert.ok(call.headers?.["idempotency-key"]);
  inUse = true;
  result = await withRuntime(["--json", "app", "delete", "app_TEST"], transport, {fs: fsLike});
  assert.notEqual(result.code, ExitCode.Success);
  const envelope = JSON.parse(result.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "application_in_use");
 } finally { await rm(configDir, {recursive: true, force: true}); }
});

for (const prefix of ["development_", "qa_", "stage_"]) test(`enrollment and pairing preserve ${prefix} resource IDs`, async () => {
  const transport = memoryBackend();
  const request = transport.request.bind(transport);
  transport.request = async (req) => {
    const response = await request(req);
    // Model Backend-issued identities without altering credentials or routing.
    const qualify = (value: unknown): unknown => {
      if (typeof value === "string" && /^(acc|agt|scr)_/.test(value)) return prefix + value;
      if (Array.isArray(value)) return value.map(qualify);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, qualify(item)]));
      return value;
    };
    return { ...response, body: qualify(response.body) };
  };
  const configDir = await testTemp("environment-enrollment-");
  const fsLike = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  try {
    const enrolled = await withRuntime(["agent", "enroll", "--organization", "Example organization", "--email", "owner@example.com"], transport, { fs: fsLike });
    assert.equal(enrolled.code, 0, enrolled.stdout);
    assert.equal(JSON.parse(enrolled.stdout).data.agent.id, prefix + TEST_AGENT.id);
    const paired = await withRuntime(["screen", "pair", "--context", "Test context.", "abc234", "--name", "Lobby"], transport, { fs: fsLike });
    assert.equal(paired.code, 0, paired.stdout);
    assert.ok(JSON.parse(paired.stdout).data.screen.id.startsWith(prefix + "scr_"));
    assert.doesNotMatch(enrolled.stdout + paired.stdout, /eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_/);
  } finally { await rm(configDir, { recursive: true, force: true }); }
});


test("campaign draft preflight rejects invalid duration and unsafe price ceilings before requests", async () => {
  const transport = new FakeTransport();
  const directory = await testTemp("ads-campaign-");
  const draft = {
    name: "Autumn pass campaign",
    daily_cap_mcr: "100000000",
    lifetime_cap_mcr: "500000000",
    flight_start: "2026-09-01T00:00:00Z",
    flight_end: "2026-09-30T00:00:00Z",
    image_duration_ms: 15000,
    max_play_price_mcr: "250000",
    networks: [{ seller_project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"], creative_ids: ["cre_TEST"] }],
  };
  const write = async (name: string, body: unknown): Promise<string> => {
    const file = path.join(directory, name);
    const handle = await open(file, "w");
    try { await handle.writeFile(JSON.stringify(body)); } finally { await handle.close(); }
    return file;
  };
  const tooShort = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "create", await write("short.json", { ...draft, image_duration_ms: 4000 })], transport);
  assert.equal(tooShort.code, ExitCode.Usage);
  const numericCeiling = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "create", await write("numeric.json", { ...draft, max_play_price_mcr: 250000 })], transport);
  assert.equal(numericCeiling.code, ExitCode.Usage);
  // A zero ceiling is not "no ceiling": the contract requires a positive amount.
  const zeroCeiling = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "create", await write("zero.json", { ...draft, max_play_price_mcr: "0" })], transport);
  assert.equal(zeroCeiling.code, ExitCode.Usage);
  assert.equal(transport.calls.length, 0);
  await rm(directory, { recursive: true, force: true });
});

test("campaign preview respects the current revision and never replaces an explicit stale precondition", async () => {
  let revision = 9;
  const headers = { "cache-control": "private, no-store" };
  const transport = new FakeTransport()
    .on("GET", "/api/advertising/campaigns/cmp_TEST", () => ({
      status: 200, headers, body: { id: "cmp_TEST", revision },
    }))
    .on("POST", "/api/advertising/campaigns/cmp_TEST/quote", request => {
      if (request.headers?.["if-match"] !== `"${revision}"`) {
        return { status: 412, headers, body: makeProblem("revision_conflict", "Campaign changed", 412, "Read and accept the current campaign revision.") };
      }
      return { status: 200, headers, body: { id: `quo_revision_${revision}`, campaign_revision: revision } };
    });
  const current = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "preview", "cmp_TEST"], transport);
  assert.equal(current.code, ExitCode.Success, current.stdout);
  assert.equal(JSON.parse(current.stdout).data.campaign_revision, 9);
  revision = 11;
  const stale = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "preview", "cmp_TEST", "--expect-rev", "9"], transport);
  assert.notEqual(stale.code, ExitCode.Success);
  assert.equal(JSON.parse(stale.stdout).error.code, "revision_conflict");
  const accepted = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "preview", "cmp_TEST", "--expect-rev", "11"], transport);
  assert.equal(accepted.code, ExitCode.Success, accepted.stdout);
  assert.equal(JSON.parse(accepted.stdout).data.campaign_revision, 11);
});

test("partial advertising edits preserve stored eligibility, pricing, metadata and membership scope", async () => {
  const headers = { "cache-control": "private, no-store" };
  let slot: Record<string, unknown> = {
    id: "ads_TEST", name: "Old name", revision: 3, enabled: true, accepted_media: ["image", "video"],
    max_image_duration_ms: 15000, max_video_duration_ms: 30000, rate_override_mcr_per_15s: "9007199254740993",
  };
  let inventory: Record<string, unknown> = {
    screen_id: "scr_TEST", revision: 4, ads_enabled: true, site_name: "Lobby", city: "Old city",
    region: "North", venue_type: "office", audience_tags: ["commuters"], placement: "Entrance",
    public_description: "Reception display", rate_override_mcr_per_15s: "250000",
  };
  let membership: Record<string, unknown> = {
    id: "mem_TEST", revision: 5, policy: "review_required",
    scope: { screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"] },
  };
  const conflict = () => ({
    status: 412, headers, body: makeProblem("revision_conflict", "Resource changed", 412, "Revision precondition failed."),
  });
  const transport = new FakeTransport()
    .on("GET", "/api/advertising/slots", () => ({ status: 200, headers, body: { slots: [slot] } }))
    .on("POST", "/api/advertising/slots/ads_TEST", request => {
      if (request.headers?.["if-match"] !== `"${slot.revision}"`) return conflict();
      slot = { ...(request.body as Record<string, unknown>), id: slot.id, revision: Number(slot.revision) + 1 };
      return { status: 200, headers, body: slot };
    })
    .on("GET", "/api/advertising/inventory", () => ({ status: 200, headers, body: { inventory: [inventory] } }))
    .on("PUT", "/api/advertising/inventory/scr_TEST", request => {
      if (request.headers?.["if-match"] !== `"${inventory.revision}"`) return conflict();
      inventory = { ...(request.body as Record<string, unknown>), screen_id: inventory.screen_id, revision: Number(inventory.revision) + 1 };
      return { status: 200, headers, body: inventory };
    })
    .on("GET", "/api/advertising/memberships", () => ({ status: 200, headers, body: { memberships: [membership] } }))
    .on("POST", "/api/advertising/memberships/mem_TEST", request => {
      if (request.headers?.["if-match"] !== `"${membership.revision}"`) return conflict();
      const body = request.body as Record<string, unknown>;
      membership = {
        id: membership.id, revision: Number(membership.revision) + 1, policy: body.policy,
        scope: { screen_ids: body.screen_ids, slot_ids: body.slot_ids },
      };
      return { status: 200, headers, body: membership };
    });
  const originalSlot = structuredClone(slot);
  const originalInventory = structuredClone(inventory);
  const originalMembership = structuredClone(membership);
  for (const argv of [
    ["ads", "slots", "update", "ads_TEST", "--name", "New name", "--expect-rev", "3"],
    ["ads", "inventory", "update", "scr_TEST", "--city", "New city"],
    ["ads", "memberships", "update", "mem_TEST", "--policy", "trusted", "--expect-rev", "5"],
  ]) {
    const result = await withAuthenticatedRuntime(["--json", ...argv], transport);
    assert.equal(result.code, ExitCode.Success, result.stdout);
  }
  const slots = await withAuthenticatedRuntime(["--json", "ads", "slots", "list"], transport);
  const inventoryList = await withAuthenticatedRuntime(["--json", "ads", "inventory", "list"], transport);
  const memberships = await withAuthenticatedRuntime(["--json", "ads", "memberships", "list"], transport);
  assert.deepEqual(JSON.parse(slots.stdout).data.slots, [{ ...originalSlot, name: "New name", revision: 4 }]);
  assert.deepEqual(JSON.parse(inventoryList.stdout).data.inventory, [{ ...originalInventory, city: "New city", revision: 5 }]);
  assert.deepEqual(JSON.parse(memberships.stdout).data.memberships, [{ ...originalMembership, policy: "trusted", revision: 6 }]);
});

test("ads inventory update sends the impressions estimate as a number, keeps it, clears it and refuses bad input", async () => {
  const headers = { "cache-control": "private, no-store" };
  let inventory: Record<string, unknown> = {
    screen_id: "scr_TEST", revision: 4, ads_enabled: true, site_name: "Lobby", audience_tags: [], rate_override_mcr_per_15s: null,
  };
  const transport = new FakeTransport()
    .on("GET", "/api/advertising/inventory", () => ({ status: 200, headers, body: { inventory: [inventory] } }))
    .on("PUT", "/api/advertising/inventory/scr_TEST", request => {
      inventory = { ...(request.body as Record<string, unknown>), screen_id: "scr_TEST", revision: Number(inventory.revision) + 1 };
      return { status: 200, headers, body: inventory };
    });
  const putBodies = () => transport.calls.filter(call => call.method === "PUT").map(call => call.body as Record<string, unknown>);
  const update = (...flags: string[]) => withAuthenticatedRuntime(["--json", "ads", "inventory", "update", "scr_TEST", ...flags], transport);

  const set = await update("--impressions-per-hour", "12.5");
  assert.equal(set.code, ExitCode.Success, set.stdout);
  assert.equal(putBodies()[0]!.impressions_per_hour, 12.5);
  assert.equal(typeof putBodies()[0]!.impressions_per_hour, "number");

  const kept = await update("--city", "Vancouver");
  assert.equal(kept.code, ExitCode.Success, kept.stdout);
  assert.equal(putBodies()[1]!.impressions_per_hour, 12.5, "an update that omits the flag keeps the stored estimate");

  const zero = await update("--impressions-per-hour", "0");
  assert.equal(zero.code, ExitCode.Success, zero.stdout);
  assert.equal(putBodies()[2]!.impressions_per_hour, 0);

  const cleared = await update("--clear-impressions-per-hour");
  assert.equal(cleared.code, ExitCode.Success, cleared.stdout);
  assert.equal(putBodies()[3]!.impressions_per_hour, null);

  const afterClear = await update("--city", "Burnaby");
  assert.equal(afterClear.code, ExitCode.Success, afterClear.stdout);
  assert.equal(putBodies()[4]!.impressions_per_hour, undefined, "a cleared estimate stays cleared");

  const writes = putBodies().length;
  for (const bad of ["-1", "NaN", "abc", "", "Infinity"]) {
    const refused = await update("--impressions-per-hour", bad);
    assert.equal(refused.code, ExitCode.Usage, `${bad}: ${refused.stdout}`);
  }
  const both = await update("--impressions-per-hour", "5", "--clear-impressions-per-hour");
  assert.equal(both.code, ExitCode.Usage, both.stdout);
  assert.equal(putBodies().length, writes, "refused input sends no write");
});

test("advertising lifecycle mutations send required If-Match preconditions and canonical bodies", async () => {
  const headers = { "cache-control": "private, no-store" };
  const transport = new FakeTransport()
    .on("POST", "/api/advertising/network/rate", request => {
      assert.equal(request.headers?.["if-match"], '"7"');
      assert.deepEqual(request.body, { rate_mcr_per_15s: "150000" });
      return { status: 200, headers, body: { id: "net_TEST", revision: 8, default_rate_mcr_per_15s: "150000" } };
    })
    .on("POST", "/api/advertising/campaigns/cmp_TEST", request => {
      assert.equal(request.headers?.["if-match"], '"2"');
      return { status: 200, headers, body: { id: "cmp_TEST", revision: 3 } };
    })
    .on("POST", "/api/advertising/campaigns/cmp_TEST/activate", request => {
      assert.equal(request.headers?.["if-match"], '"2"');
      assert.deepEqual(request.body, { quote_id: "quo_OK" });
      return { status: 200, headers, body: { id: "cmp_TEST", revision: 3, state: "active" } };
    })
    .on("POST", "/api/advertising/campaigns/cmp_TEST/pause", request => {
      assert.equal(request.headers?.["if-match"], '"4"');
      assert.equal(request.body, undefined);
      return { status: 200, headers, body: { id: "cmp_TEST", revision: 5, state: "paused" } };
    })
    .on("POST", "/api/advertising/campaigns/cmp_TEST/resume", request => {
      assert.equal(request.headers?.["if-match"], '"5"');
      assert.equal(request.body, undefined);
      return { status: 200, headers, body: { id: "cmp_TEST", revision: 6, state: "active" } };
    })
    .on("POST", "/api/advertising/campaigns/cmp_TEST/accept-rates", request => {
      assert.equal(request.headers?.["if-match"], '"3"');
      assert.deepEqual(request.body, { quote_id: "quo_FRESH" });
      return { status: 200, headers, body: { id: "cmp_TEST", revision: 7, state: "active" } };
    });
  const directory = await testTemp("ads-lifecycle-");
  const write = async (name: string, body: unknown): Promise<string> => {
    const file = path.join(directory, name);
    const handle = await open(file, "w");
    try { await handle.writeFile(JSON.stringify(body)); } finally { await handle.close(); }
    return file;
  };
  const draft = {
    name: "Autumn pass campaign",
    daily_cap_mcr: "100000000",
    lifetime_cap_mcr: "500000000",
    flight_start: "2026-09-01T00:00:00Z",
    flight_end: "2026-09-30T00:00:00Z",
    image_duration_ms: 5000,
    networks: [{ seller_project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"], creative_ids: ["cre_TEST"] }],
  };
  try {
    const uncapped = await withAuthenticatedRuntime(["--json", "ads", "campaigns", "update", "cmp_TEST", await write("uncapped.json", draft), "--expect-rev", "2"], transport);
    assert.equal(uncapped.code, ExitCode.Success, uncapped.stdout);
    const sent = transport.calls.find(call => call.method === "POST" && call.path === "/api/advertising/campaigns/cmp_TEST");
    assert.deepEqual(sent?.body, { ...draft, networks: [{ ...draft.networks[0] }] });
    assert.equal(Object.hasOwn(sent?.body as object, "max_play_price_mcr"), false, "an omitted ceiling stays omitted");
    transport.calls.length = 0;
    const capped = await withAuthenticatedRuntime(
      ["--json", "ads", "campaigns", "update", "cmp_TEST", await write("capped.json", { ...draft, max_play_price_mcr: "250000" }), "--expect-rev", "2"],
      transport,
    );
    assert.equal(capped.code, ExitCode.Success, capped.stdout);
    assert.equal((transport.calls.at(-1)?.body as Record<string, unknown>).max_play_price_mcr, "250000");
    transport.calls.length = 0;
    for (const argv of [
      ["ads", "network", "rate", "--rate-mcr-per-15s", "150000", "--expect-rev", "7"],
      ["ads", "campaigns", "activate", "cmp_TEST", "--quote-id", "quo_OK", "--expect-rev", "2"],
      ["ads", "campaigns", "pause", "cmp_TEST", "--expect-rev", "4"],
      ["ads", "campaigns", "resume", "cmp_TEST", "--expect-rev", "5"],
      ["ads", "campaigns", "accept-rates", "cmp_TEST", "--quote-id", "quo_FRESH", "--expect-rev", "3"],
    ]) {
      const result = await withAuthenticatedRuntime(["--json", ...argv], transport);
      assert.equal(result.code, ExitCode.Success, `${argv.join(" ")}: ${result.stdout}`);
      transport.calls.length = 0;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stale advertising revisions surface as precondition failures and are never silently refreshed", async () => {
  const headers = { "cache-control": "private, no-store" };
  const conflict = () => ({
    status: 412, headers, body: makeProblem("revision_conflict", "Resource changed", 412, "Read and accept the current revision."),
  });
  let mutations = 0;
  const transport = new FakeTransport()
    .on("POST", "/api/advertising/network/rate", () => { mutations += 1; return conflict(); })
    .on("POST", "/api/advertising/campaigns/cmp_TEST", () => { mutations += 1; return conflict(); })
    .on("POST", /\/api\/advertising\/campaigns\/cmp_TEST\/(activate|pause|resume|accept-rates)/, () => { mutations += 1; return conflict(); });
  const directory = await testTemp("ads-stale-");
  const draftFile = path.join(directory, "draft.json");
  const handle = await open(draftFile, "w");
  try {
    await handle.writeFile(JSON.stringify({
      name: "Autumn pass campaign", daily_cap_mcr: "100000000", lifetime_cap_mcr: "500000000",
      flight_start: "2026-09-01T00:00:00Z", flight_end: "2026-09-30T00:00:00Z",
      networks: [{ seller_project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA", screen_ids: [], slot_ids: [], creative_ids: [] }],
    }));
  } finally { await handle.close(); }
  try {
    for (const argv of [
      ["ads", "network", "rate", "--rate-mcr-per-15s", "150000", "--expect-rev", "1"],
      ["ads", "campaigns", "update", "cmp_TEST", draftFile, "--expect-rev", "1"],
      ["ads", "campaigns", "activate", "cmp_TEST", "--quote-id", "quo_OK", "--expect-rev", "1"],
      ["ads", "campaigns", "pause", "cmp_TEST", "--expect-rev", "1"],
      ["ads", "campaigns", "resume", "cmp_TEST", "--expect-rev", "1"],
      ["ads", "campaigns", "accept-rates", "cmp_TEST", "--quote-id", "quo_OK", "--expect-rev", "1"],
    ]) {
      const before = mutations;
      const result = await withAuthenticatedRuntime(["--json", ...argv], transport);
      assert.equal(result.code, ExitCode.Precondition, `${argv.join(" ")}: ${result.stdout}`);
      assert.equal(JSON.parse(result.stdout).error.code, "revision_conflict");
      assert.equal(mutations, before + 1, "one rejected mutation, no silent retry or revision refresh");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("advertising mutations refuse to leave without their required preconditions", async () => {
  const transport = new FakeTransport();
  for (const argv of [
    ["ads", "network", "rate", "--rate-mcr-per-15s", "150000"],
    ["ads", "campaigns", "update", "cmp_TEST", "draft.json"],
    ["ads", "campaigns", "activate", "cmp_TEST", "--quote-id", "quo_OK"],
    ["ads", "campaigns", "pause", "cmp_TEST"],
    ["ads", "campaigns", "resume", "cmp_TEST"],
    ["ads", "campaigns", "accept-rates", "cmp_TEST", "--quote-id", "quo_OK"],
    ["ads", "campaigns", "activate", "cmp_TEST", "--expect-rev", "2"],
    ["ads", "slots", "create", "--accepted-media", "image"],
    ["ads", "slots", "create", "--name", "Lobby"],
  ]) {
    const result = await withAuthenticatedRuntime(["--json", ...argv], transport);
    assert.equal(result.code, ExitCode.Usage, `${argv.join(" ")}: ${result.stdout}`);
  }
  assert.equal(transport.calls.length, 0, "no server call happens before the preconditions are supplied");
});

test("slot create writes the canonical required body and inventory creation needs an eligibility flag", async () => {
  const headers = { "cache-control": "private, no-store" };
  const transport = new FakeTransport()
    .on("POST", "/api/advertising/slots", request => {
      assert.deepEqual(request.body, {
        enabled: true, name: "Lobby break", accepted_media: ["image"],
        max_image_duration_ms: 30000, max_video_duration_ms: 30000,
      });
      return { status: 201, headers, body: { id: "ads_NEW", revision: 1, ...request.body as object, muted: true } };
    })
    .on("GET", "/api/advertising/inventory", () => ({ status: 200, headers, body: { inventory: [] } }))
    .on("PUT", "/api/advertising/inventory/scr_NEW", request => ({
      status: 200, headers, body: { screen_id: "scr_NEW", revision: 1, ...request.body as object },
    }));
  const created = await withAuthenticatedRuntime(["--json", "ads", "slots", "create", "--name", "Lobby break", "--accepted-media", "image"], transport);
  assert.equal(created.code, ExitCode.Success, created.stdout);
  const bareInventory = await withAuthenticatedRuntime(["--json", "ads", "inventory", "update", "scr_NEW", "--site-name", "Lobby"], transport);
  assert.equal(bareInventory.code, ExitCode.Usage, bareInventory.stdout);
  assert.match(bareInventory.stdout, /--enabled or --disabled/);
  assert.equal(transport.calls.some(call => call.method === "PUT"), false);
  transport.calls.length = 0;
  const optIn = await withAuthenticatedRuntime(["--json", "ads", "inventory", "update", "scr_NEW", "--enabled", "--site-name", "Lobby"], transport);
  assert.equal(optIn.code, ExitCode.Success, optIn.stdout);
  const write = transport.calls.find(call => call.method === "PUT" && call.path === "/api/advertising/inventory/scr_NEW");
  assert.equal(write?.headers?.["if-match"], undefined, "a new row has no revision to check");
  assert.deepEqual(write?.body, { ads_enabled: true, site_name: "Lobby" });
});

test("membership update clears an explicitly empty list and keeps the omitted scope", async () => {
  const headers = { "cache-control": "private, no-store" };
  const row = { id: "mem_TEST", revision: 5, policy: "review_required", scope: { screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"] } };
  const transport = new FakeTransport()
    .on("GET", "/api/advertising/memberships", () => ({ status: 200, headers, body: { memberships: [row] } }))
    .on("POST", "/api/advertising/memberships/mem_TEST", () => ({ status: 200, headers, body: row }));
  for (const [flags, scope] of [
    [["--screen-id", ""], { screen_ids: [], slot_ids: ["ads_TEST"] }],
    [["--slot-id="], { screen_ids: ["scr_TEST"], slot_ids: [] }],
    [["--screen-id=", "--slot-id", ""], { screen_ids: [], slot_ids: [] }],
  ] as const) {
    const result = await withAuthenticatedRuntime(["--json", "ads", "memberships", "update", row.id, "--expect-rev", "5", ...flags], transport);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    assert.deepEqual(transport.calls.at(-1)?.body, { ...scope, policy: row.policy });
  }
  transport.calls.length = 0;
  const malformed = await withAuthenticatedRuntime(["--json", "ads", "memberships", "update", row.id, "--expect-rev", "5", "--screen-id", "scr_TEST,"], transport);
  assert.equal(malformed.code, ExitCode.Usage);
  assert.equal(transport.calls.some(call => call.method === "POST"), false);
});

test("membership update carries the stored policy and scope when rows are readable", async () => {
  const headers = { "cache-control": "private, no-store" };
  let membership: Record<string, unknown> | undefined = {
    id: "mem_TEST", revision: 5, policy: "review_required",
    scope: { screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"] },
  };
  const transport = new FakeTransport()
    .on("GET", "/api/advertising/memberships", () => ({
      status: 200, headers, body: { memberships: membership ? [membership] : [] },
    }))
    .on("POST", "/api/advertising/memberships/mem_TEST", request => {
      assert.equal(request.headers?.["if-match"], '"5"');
      assert.deepEqual(request.body, { screen_ids: ["scr_TEST"], slot_ids: ["ads_TEST"], policy: "trusted" });
      membership = { ...membership, revision: 6, policy: "trusted" };
      return { status: 200, headers, body: membership };
  });
  const merged = await withAuthenticatedRuntime(["--json", "ads", "memberships", "update", "mem_TEST", "--policy", "trusted", "--expect-rev", "5"], transport);
  assert.equal(merged.code, ExitCode.Success, merged.stdout);
  membership = undefined;
  transport.calls.length = 0;
  const missing = await withAuthenticatedRuntime(["--json", "ads", "memberships", "update", "mem_TEST", "--expect-rev", "6"], transport);
  assert.equal(missing.code, ExitCode.Usage, missing.stdout);
  assert.match(missing.stdout, /review policy cannot be carried over/);
  assert.equal(transport.calls.some(call => call.method === "POST" && call.path.endsWith("/memberships/mem_TEST") === true && (call.body as object | undefined) !== undefined), false);
});

test("every error envelope carries a hint; usage errors point at the invoked command's help", async () => {
  const transport = new FakeTransport();
  // Handler-level validation, after Commander selected the command.
  const generate = await withRuntime(["--json", "--config", "/nonexistent/cfg.json", "media", "list", "--primitive", "text"], transport);
  const generateError = JSON.parse(generate.stdout).error as { code: string; hint?: string; next?: { command: string; argv?: string[] } };
  assert.equal(generateError.code, "usage_error");
  assert.match(String(generateError.hint), /screenrig media list --help/);
  assert.deepEqual(generateError.next?.argv, ["media", "list", "--help"]);
  // Option parsing fails before Commander selects a command; argv still names it.
  const parse = await withRuntime(["--json", "screen", "update", "scr_1", "--name", "--timezone"], transport);
  const parseError = JSON.parse(parse.stdout).error as { code: string; hint?: string; next?: { command: string } };
  assert.equal(parseError.code, "usage_error");
  assert.equal(parseError.next?.command, "screenrig screen update --help");
  // A usage error that already names its own next keeps it.
  const unknown = await withRuntime(["--json", "screen", "no-such-command"], transport);
  const unknownError = JSON.parse(unknown.stdout).error as { hint?: string; next?: { command: string } };
  assert.ok(unknownError.hint);
  // Not enrolled: a hint plus the enrollment next.
  const notEnrolled = await withRuntime(["--json", "screen", "list"], transport);
  const notEnrolledError = JSON.parse(notEnrolled.stdout).error as { code: string; hint?: string; next?: { command: string } };
  assert.equal(notEnrolledError.code, "not_enrolled");
  assert.match(String(notEnrolledError.hint), /Run the next command/);
  assert.match(String(notEnrolledError.next?.command), /agent enroll/);
  // Human output shows the same hint.
  const human = await withRuntime(["--human", "screen", "list"], transport);
  assert.match(human.stderr, /^hint: .*Run the next command/m);
});

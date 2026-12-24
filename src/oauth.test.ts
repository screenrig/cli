import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { readConfigFile, resolveConfig, writeConfigAtomic, type ConfigFs, type PendingLogin, type ScreenRigConfig } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { DeviceLogin } from "./login.js";
import { credentialCheck } from "./handlers/doctor.js";
import { serviceLogout } from "./service-login.js";
import { run } from "./main.js";
import { processRuntime, type CliRuntime } from "./runtime.js";
import { OAuthClient } from "./oauth.js";
import { OAuthSession } from "./oauth-session.js";
import { CliError, networkError } from "./problems.js";
import { withLeakReporter, type LeakDetectedEvent } from "./redact.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport } from "./transport/fake.js";
import { FetchTransport } from "./transport/http.js";
import type { TransportRequest, TransportResponse } from "./transport/types.js";

const API = "https://api.screenrig.ai";
const NOW = new Date("2026-08-14T17:00:00.000Z");
const NOW_S = NOW.getTime() / 1000;
const PROJECT = "prj_AAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_PROJECT = "prj_BBBBBBBBBBBBBBBBBBBBBBBB";
const AGENT = "agt_AAAAAAAAAAAAAAAAAAAAAAAA";
/** Tokens from before sign-in: the API refuses them, so the CLI never sends them. */
const RETIRED_IDENTITY = `sr_live_idt_lookup_${"a".repeat(64)}`;
const RETIRED_PROJECT = "sr_live_project_private_secret";

let serial = 0;
/** A token shaped like the server's JWTs. The CLI reads its claims and never verifies it. */
function jwt(claims: Record<string, unknown>): string {
  serial += 1;
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "EdDSA", typ: "at+jwt", kid: "k1" })}.${part({ jti: `jti${serial}`, ...claims })}.${"c2lnbmF0dXJl".repeat(4)}`;
}

function access(options: { project?: string; exp?: number; scope?: string; sid?: string } = {}): string {
  return jwt({
    sub: `agent:${AGENT}`, sid: options.sid ?? "grt_AAAA", exp: options.exp ?? NOW_S + 900,
    scope: options.scope ?? "access:manage screens content playlists advertising reports project identity",
    ...(options.project === undefined ? { prj: PROJECT } : options.project ? { prj: options.project } : {}),
  });
}

function refresh(gen = 1): string {
  return jwt({ sub: `agent:${AGENT}`, sid: "grt_AAAA", gen, exp: NOW_S + 90 * 86400 });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): TransportResponse {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers }, body };
}

function form(req: TransportRequest): URLSearchParams {
  return new URLSearchParams(String(req.body));
}

function oauthError(error: string, status = 400, headers: Record<string, string> = {}): TransportResponse {
  return json(status, { error, error_description: `the server said ${error}` }, headers);
}

function tokenResponse(accessToken: string, refreshToken?: string, scope = "access:manage screens content playlists advertising reports project identity"): TransportResponse {
  return json(200, {
    access_token: accessToken, token_type: "Bearer", expires_in: 900, scope,
    ...(refreshToken ? { refresh_token: refreshToken, refresh_expires_at: NOW_S + 90 * 86400 } : {}),
  });
}

function withDiscovery(transport: FakeTransport, metadata: Record<string, unknown> = {}): FakeTransport {
  return transport.on("GET", "/.well-known/oauth-authorization-server", () => json(200, {
    issuer: API,
    token_endpoint: `${API}/oauth/token`,
    revocation_endpoint: `${API}/oauth/revoke`,
    device_authorization_endpoint: `${API}/oauth/device_authorization`,
    grant_types_supported: ["refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
    ...metadata,
  }, { "cache-control": "public, max-age=300" }));
}

function projectBody(id = PROJECT, name = "Screens"): TransportResponse {
  return json(200, {
    id, name, organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization",
    revision: 1, status: "active", screen_count: 0, used_bytes: 0, reserved_bytes: 0,
  });
}

interface Harness {
  dir: string;
  fs: ConfigFs;
  configPath: string;
  read(): Promise<ScreenRigConfig | undefined>;
  cli(argv: string[], transport: FakeTransport, extra?: Partial<CliRuntime>): Promise<{ code: number; stdout: string; stderr: string }>;
  session(transport: FakeTransport, sleep?: (ms: number) => Promise<void>): OAuthSession;
  done(): Promise<void>;
}

async function harness(config?: ScreenRigConfig): Promise<Harness> {
  const dir = await testTemp("oauth-");
  const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => dir, settings: { XDG_CONFIG_HOME: dir } };
  const configPath = path.join(dir, "screenrig", "config.json");
  if (config) await writeConfigAtomic(configPath, config, fs);
  const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 20)));
  return {
    dir, fs, configPath,
    read: () => readConfigFile(configPath, fs),
    async cli(argv, transport, extra) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const chunks = { out: [] as Buffer[], err: [] as Buffer[] };
      stdout.on("data", (chunk) => chunks.out.push(Buffer.from(chunk)));
      stderr.on("data", (chunk) => chunks.err.push(Buffer.from(chunk)));
      const code = await run({
        argv, settings: fs.settings, stdout, stderr, now: () => NOW, sleep: async () => undefined, homedir: () => dir,
        cwd: () => process.cwd(), fs, transport, ...extra,
      });
      return { code, stdout: Buffer.concat(chunks.out).toString("utf8"), stderr: Buffer.concat(chunks.err).toString("utf8") };
    },
    session: (transport, sleep = realSleep) => new OAuthSession(configPath, API, transport, { fs, now: () => NOW, sleep }),
    done: () => rm(dir, { recursive: true, force: true }),
  };
}

function grantConfig(overrides: Partial<ScreenRigConfig> = {}, token = access({ exp: NOW_S - 10 })): ScreenRigConfig {
  return {
    api_url: API, project_id: PROJECT, project_name: "Screens",
    organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization",
    token, identity_token: token, agent_id: AGENT,
    oauth: { issuer: API, client_id: "screenrig-cli", refresh_token: refresh(1), refresh_expires_at: NOW_S + 90 * 86400, identity: true },
    ...overrides,
  };
}

test("two CLI processes renewing one expired token rotate the family once", async () => {
  const h = await harness(grantConfig());
  const renewed = access();
  const next = refresh(2);
  let rotations = 0;
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", async (req) => {
    rotations += 1;
    assert.equal(form(req).get("grant_type"), "refresh_token");
    assert.equal(form(req).get("projects"), PROJECT);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return tokenResponse(renewed, next);
  });
  try {
    const [first, second] = await Promise.all([h.session(transport).accessFor(PROJECT), h.session(transport).accessFor(PROJECT)]);
    assert.equal(rotations, 1);
    assert.equal(first, renewed);
    assert.equal(second, renewed);
    const stored = await h.read();
    assert.equal(stored?.oauth?.refresh_token, next);
    assert.equal(stored?.oauth?.refresh_request, undefined);
    assert.equal(stored?.token, renewed);
    assert.equal(stored?.identity_token, renewed);
  } finally {
    await h.done();
  }
});

test("credentials and the pending request_id are kept on 5xx, 429 and network errors, and a retry replays the request_id", async () => {
  const original = grantConfig();
  const h = await harness(original);
  const answers: Array<() => TransportResponse> = [
    () => oauthError("temporarily_unavailable", 503),
    () => oauthError("rate_limited", 429, { "retry-after": "30" }),
    () => { throw networkError("fetch failed (ECONNRESET)"); },
    () => tokenResponse(access(), refresh(2)),
  ];
  const ids: string[] = [];
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", (req) => {
    ids.push(form(req).get("request_id") ?? "");
    return answers.shift()!();
  });
  try {
    for (const [code, exit] of [["service_unavailable", ExitCode.Server], ["rate_limited", ExitCode.RateLimited], ["transport_error", ExitCode.Network]] as const) {
      await assert.rejects(h.session(transport).accessFor(PROJECT), (err: CliError) => err.problem.code === code && err.exitCode === exit);
      const kept = await h.read();
      assert.equal(kept?.oauth?.refresh_token, original.oauth?.refresh_token);
      assert.equal(kept?.token, original.token);
      assert.ok(kept?.oauth?.refresh_request?.request_id);
    }
    assert.ok(await h.session(transport).accessFor(PROJECT));
    assert.equal(ids.length, 4);
    assert.ok(ids[0]!.length >= 43);
    assert.deepEqual(new Set(ids).size, 1, "every exact retry reuses the request_id");
  } finally {
    await h.done();
  }
});

test("a delayed lost-response retry recovers the refresh token and renews expired access before an API call", async () => {
  const h = await harness(grantConfig());
  const recovered = "opaque-recovered-successor";
  const latest = "opaque-current-successor";
  const expired = access({ exp: NOW_S - 600 });
  const fresh = access({ scope: "access:read screens identity" });
  const ids: string[] = [];
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", req => {
      assert.equal(req.timeout_ms, 60_000, "a slow OAuth request has a full minute");
      ids.push(form(req).get("request_id")!);
      if (ids.length === 1) throw networkError("rotation committed but its response was lost");
      if (ids.length === 2) {
        assert.equal(ids[1], ids[0], "a delayed retry keeps the exact request ID");
        return tokenResponse(expired, recovered);
      }
      assert.equal(ids.length, 3, "recovery needs one new rotation, never an unbounded loop");
      assert.equal(form(req).get("refresh_token"), recovered);
      assert.notEqual(ids[2], ids[1], "the recovered successor starts its own rotation");
      return tokenResponse(fresh, latest, "access:read screens identity");
    })
    .on("GET", "/api/project", req => {
      assert.equal(req.headers?.authorization, `Bearer ${fresh}`, "expired replay access never reaches the API");
      return projectBody();
    });
  try {
    await assert.rejects(h.session(transport).accessFor(PROJECT), (err: CliError) => err.problem.code === "transport_error");
    const pending = (await h.read())!;
    pending.oauth!.refresh_request!.started_at = "2020-01-01T00:00:00Z";
    await writeConfigAtomic(h.configPath, pending, h.fs);
    const result = await h.cli(["project", "show"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(ids.length, 3);
    const stored = (await h.read())!;
    assert.equal(stored.oauth?.refresh_token, latest);
    assert.equal(stored.oauth?.refresh_request, undefined);
    assert.equal(stored.token, fresh);
    assert.equal(stored.agent_id, AGENT);
    assert.equal(stored.signed_out_at, undefined);
  } finally { await h.done(); }
});

test("an issuer repeatedly returning expired access is bounded and keeps the latest session", async () => {
  const h = await harness(grantConfig());
  let calls = 0;
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => {
    calls += 1;
    return tokenResponse(access({ exp: NOW_S - 600 }), `opaque-successor-${calls}`);
  });
  try {
    await assert.rejects(h.session(transport).accessFor(PROJECT), (err: CliError) =>
      err.problem.code === "unexpected_response" && err.problem.status === 502);
    assert.equal(calls, 2);
    const stored = (await h.read())!;
    assert.equal(stored.oauth?.refresh_token, "opaque-successor-2");
    assert.equal(stored.oauth?.refresh_request, undefined);
    assert.equal(stored.signed_out_at, undefined);
  } finally { await h.done(); }
});

test("a partial rotation or ambiguous refusal preserves the exact retry until a successor arrives", async () => {
  const original = grantConfig();
  const h = await harness(original);
  const answers = [
    tokenResponse(access()), tokenResponse(access(), original.oauth!.refresh_token),
    oauthError("invalid_grant", 503), oauthError("invalid_grant", 429), oauthError("session_ended", 400),
    oauthError("invalid_grant", 408),
  ];
  const ids = new Set<string>();
  const successor = refresh(2);
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", req => {
    ids.add(form(req).get("request_id")!);
    return answers.shift() ?? tokenResponse(access(), successor);
  });
  try {
    for (let left = answers.length; left > 0; left--) {
      await assert.rejects(h.session(transport).accessFor(PROJECT), (err: CliError) => err.problem.code !== "session_ended");
      const kept = await h.read();
      assert.equal(kept?.oauth?.refresh_token, original.oauth!.refresh_token);
      assert.ok(kept?.oauth?.refresh_request?.request_id);
    }
    assert.ok(await h.session(transport).accessFor(PROJECT));
    assert.equal(ids.size, 1);
    assert.ok((await h.read())?.oauth?.refresh_token === successor);
  } finally { await h.done(); }
});

test("invalid_grant ends the session, removes its credentials and names screenrig login", async () => {
  const h = await harness(grantConfig());
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => oauthError("invalid_grant"))
    .on("GET", "/api/project", () => projectBody());
  try {
    const result = await h.cli(["--json", "project", "show"], transport);
    assert.equal(result.code, ExitCode.Auth);
    const error = (JSON.parse(result.stdout) as { error: { code: string; next?: { command: string } } }).error;
    assert.equal(error.code, "session_ended");
    assert.equal(error.next?.command, "screenrig login");
    const stored = await h.read();
    assert.equal(stored?.oauth, undefined);
    assert.equal(stored?.token, undefined);
    assert.equal(stored?.identity_token, undefined);
    assert.ok(stored?.signed_out_at);
    assert.equal(transport.calls.length, 0, "nothing reached /api");
    const after = await h.cli(["--json", "project", "show"], transport);
    assert.equal(after.code, ExitCode.Auth);
    assert.equal((JSON.parse(after.stdout) as { error: { next?: { command: string } } }).error.next?.command, "screenrig login");
  } finally {
    await h.done();
  }
});

test("discovery issuer and endpoint mismatches send nothing", async () => {
  for (const metadata of [
    { issuer: "https://api.elsewhere.example" },
    { token_endpoint: "https://api.elsewhere.example/oauth/token" },
    { token_endpoint: "http://api.screenrig.ai/oauth/token" },
    { revocation_endpoint: "https://evil.example/oauth/revoke" },
  ]) {
    const transport = withDiscovery(new FakeTransport(), metadata).on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)));
    await assert.rejects(new OAuthClient(API, transport).refresh(refresh(1), { requestId: "r".repeat(43) }),
      (err: CliError) => err.problem.code === "oauth_unavailable");
    assert.deepEqual(transport.oauthCalls.map((call) => call.method), ["GET"], JSON.stringify(metadata));
  }
});

test("a redirect from the token endpoint is refused and nothing is sent onward", async () => {
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => ({ status: 307, headers: { location: "https://evil.example/oauth/token" }, body: "" }));
  await assert.rejects(new OAuthClient(API, transport).refresh(refresh(1), { requestId: "r".repeat(43) }),
    (err: CliError) => err.problem.code === "credential_redirect_refused");
  assert.equal(transport.oauthCalls.filter((call) => call.path === "/oauth/token").length, 1);

  const seen: Array<{ url: string; redirect?: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({ url, redirect: init?.redirect });
    return new Response(null, { status: 307, headers: { location: "https://evil.example/oauth/token" } });
  }) as typeof fetch;
  await assert.rejects(new FetchTransport(API, undefined, fetchImpl).request({
    method: "POST", path: "/oauth/token", body: "grant_type=refresh_token", credential: true,
    headers: { "content-type": "application/x-www-form-urlencoded" },
  }), (err: CliError) => err.problem.code === "credential_redirect_refused");
  await assert.rejects(new FetchTransport(API, "bearer-token", fetchImpl).request({ method: "GET", path: "/api/project" }),
    (err: CliError) => err.problem.code === "credential_redirect_refused");
  assert.deepEqual(seen, [
    { url: `${API}/oauth/token`, redirect: "manual" },
    { url: `${API}/api/project`, redirect: "manual" },
  ]);
});

test("every OAuth error code maps to its CLI problem and exit code", async () => {
  const rows: Array<[string, number, string, number]> = [
    ["invalid_grant", 400, "session_ended", ExitCode.Auth],
    ["invalid_client", 401, "client_auth_failed", ExitCode.Auth],
    ["invalid_request", 400, "invalid_request", ExitCode.Client],
    ["invalid_scope", 400, "insufficient_access", ExitCode.Auth],
    ["invalid_target", 400, "invalid_request", ExitCode.Client],
    ["unauthorized_client", 400, "client_not_allowed", ExitCode.Auth],
    ["access_denied", 400, "login_denied", ExitCode.Auth],
    ["expired_token", 400, "login_expired", ExitCode.Timeout],
    ["temporarily_unavailable", 503, "service_unavailable", ExitCode.Server],
    ["rate_limited", 429, "rate_limited", ExitCode.RateLimited],
  ];
  for (const [error, status, code, exit] of rows) {
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => oauthError(error, status));
    await assert.rejects(new OAuthClient(API, transport).refresh(refresh(1), { requestId: "r".repeat(43) }), (err: CliError) => {
      assert.equal(err.problem.code, code, error);
      assert.equal(err.exitCode, exit, error);
      assert.equal(err.problem.status, status, error);
      return true;
    });
  }
  const pending = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => oauthError("authorization_pending"));
  assert.deepEqual(await new OAuthClient(API, pending).pollDevice("d".repeat(43)), { status: "pending" });
  const slow = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => oauthError("slow_down"));
  assert.deepEqual(await new OAuthClient(API, slow).pollDevice("d".repeat(43)), { status: "slow_down" });
});

test("a config holding only a retired credential names screenrig login, sends nothing, and exits 3", async () => {
  const h = await harness({
    api_url: API, project_id: PROJECT, project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization",
    token: RETIRED_PROJECT, identity_token: RETIRED_IDENTITY, agent_id: AGENT, log_socket: "/tmp/screenrig.sock",
  });
  const transport = withDiscovery(new FakeTransport());
  try {
    for (const argv of [["screen", "list"], ["project", "list"], ["project", "use", PROJECT], ["agent", "status"], ["logout"],
      ["agent", "disconnect", "--yes"], ["agent", "revoke-identity", "--yes"], ["agent", "enroll"], ["agent", "enroll", "--force"]]) {
      const result = await h.cli(["--json", ...argv], transport);
      assert.equal(result.code, ExitCode.Auth, `${argv.join(" ")}: ${result.stdout}`);
      const error = (JSON.parse(result.stdout) as { error: { code: string; detail: string; next: { command: string } } }).error;
      assert.equal(error.code, "credential_retired");
      assert.match(error.detail, /Run screenrig login/);
      assert.equal(error.next.command, "screenrig login");
      assert.ok(!result.stdout.includes(RETIRED_PROJECT) && !result.stdout.includes(RETIRED_IDENTITY));
    }
    assert.equal(transport.calls.length + transport.oauthCalls.length, 0, "a retired credential is never sent and never exchanged");
    const stored = await h.read();
    assert.equal(stored?.token, RETIRED_PROJECT, "nothing is rewritten until screenrig login");
    assert.equal(stored?.oauth, undefined);
  } finally {
    await h.done();
  }
});

test("screenrig login from a config holding a retired credential starts a new installation and drops it", async () => {
  const h = await harness({
    api_url: API, project_id: PROJECT, project_name: "Screens", token: RETIRED_PROJECT, identity_token: RETIRED_IDENTITY,
    projects: { [OTHER_PROJECT]: { token: RETIRED_PROJECT, project_name: "Lobby" } }, agent_id: AGENT, log_socket: "/tmp/screenrig.sock",
  });
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", (req) => {
      assert.equal(req.headers?.authorization, undefined, "the retired credential is not sent with the sign-in");
      return json(200, { device_code: "F".repeat(43), user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
        verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK", expires_in: 600, interval: 5 });
    })
    .on("POST", "/oauth/token", () => tokenResponse(access(), refresh(1)))
    .on("GET", "/api/project", () => projectBody());
  try {
    const result = await h.cli(["--json", "login"], transport);
    assert.equal(result.code, 0, result.stdout);
    const stored = await h.read();
    assert.ok(stored?.oauth?.refresh_token);
    assert.equal(stored?.log_socket, "/tmp/screenrig.sock");
    assert.equal(JSON.stringify(stored).includes("sr_live_"), false);
    assert.equal(stored?.project_id, PROJECT);
    assert.equal(stored?.projects?.[OTHER_PROJECT], undefined);
  } finally {
    await h.done();
  }
});

function enrollmentBody(pair: { access: string; refresh: string }, project = OTHER_PROJECT): TransportResponse {
  return json(201, {
    project: { id: project, name: "Screens", organization_id: "org_BBBBBBBBBBBBBBBBBBBBBBBB", organization_name: "Acme" },
    invitation: { id: "inv_AAAAAAAAAAAAAAAAAAAAAAAA", delivery: "queued" },
    agent: { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens", "content", "playlists", "advertising", "reports", "project"], state: "active", authenticated_requests: 0, metered_credits: 0, created_at: NOW.toISOString(), connected_at: NOW.toISOString() },
    connection_ready: false, issuance_id: "iss_AAAA", issuance_expires_at: "2026-08-14T17:10:00.000Z",
    access_token: pair.access, token_type: "Bearer", expires_in: 900, refresh_token: pair.refresh,
    refresh_expires_at: NOW_S + 90 * 86400, scope: "access:manage screens content playlists advertising reports project identity",
  }, { "cache-control": "private, no-store" });
}

function agentSelf(): TransportResponse {
  return json(200, {
    agent: { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens", "content", "playlists", "advertising", "reports", "project"], state: "active", authenticated_requests: 1, metered_credits: 0, created_at: NOW.toISOString(), connected_at: NOW.toISOString() },
    connection_ready: false,
  }, { "cache-control": "private, no-store" });
}

test("agent enroll over a retired credential creates a new project, replaces the credential and says so", async () => {
  for (const extra of [[], ["--force"]]) {
    const h = await harness({
      api_url: API, project_id: PROJECT, project_name: "Screens", token: RETIRED_PROJECT, identity_token: RETIRED_IDENTITY,
      projects: { [PROJECT]: { token: RETIRED_PROJECT, project_name: "Lobby" } }, agent_id: AGENT, log_socket: "/tmp/screenrig.sock",
    });
    const pair = { access: access({ project: OTHER_PROJECT, sid: "grt_BBBB" }), refresh: "opaque-new-family" };
    const transport = new FakeTransport()
      .on("POST", "/api/enrollments", (req) => {
        assert.equal(req.headers?.authorization, undefined, "the retired credential is never sent");
        return enrollmentBody(pair);
      })
      .on("GET", "/api/project", () => ({ ...projectBody(OTHER_PROJECT), headers: { "content-type": "application/json", "cache-control": "private, no-store" } }))
      .on("GET", "/api/agents/self", (req) => {
        assert.equal(req.headers?.authorization, `Bearer ${pair.access}`);
        return agentSelf();
      });
    try {
      const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme", ...extra], transport);
      assert.equal(result.code, 0, result.stdout);
      const envelope = JSON.parse(result.stdout) as { data: { project: { id: string }; replaced_credential?: boolean }; warnings: Array<{ code: string; message: string }> };
      assert.equal(envelope.data.project.id, OTHER_PROJECT);
      assert.equal(envelope.data.replaced_credential, true);
      assert.equal(envelope.warnings[0]?.code, "credential_replaced");
      assert.match(envelope.warnings[0]!.message, /retired/);
      assert.ok(!result.stdout.includes(RETIRED_PROJECT) && !result.stdout.includes(RETIRED_IDENTITY));
      const stored = await h.read();
      assert.equal(JSON.stringify(stored).includes("sr_live_"), false, "nothing of the retired credential is kept");
      assert.equal(stored?.token, pair.access);
      assert.equal(stored?.project_id, OTHER_PROJECT);
      assert.equal(stored?.oauth?.refresh_token, pair.refresh);
      assert.equal(stored?.projects?.[PROJECT], undefined);
      assert.equal(stored?.log_socket, "/tmp/screenrig.sock");
      const human = await h.cli(["agent", "status"], new FakeTransport().on("GET", "/api/agents/self", () => agentSelf()));
      assert.notEqual(human.code, ExitCode.Auth, "the replaced installation is no longer retired");
    } finally {
      await h.done();
    }
  }
});

test("agent enroll over a retired credential checks its input before replacing anything", async () => {
  const config = { api_url: API, project_id: PROJECT, token: RETIRED_PROJECT, agent_id: AGENT };
  const h = await harness(config);
  const transport = new FakeTransport();
  try {
    const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com"], transport);
    assert.equal(result.code, ExitCode.Usage, result.stdout);
    assert.equal((await h.read())?.token, RETIRED_PROJECT);
    assert.equal(transport.calls.length, 0);
  } finally {
    await h.done();
  }
});

test("agent enroll over a sign-in the server ended replaces it with a new project", async () => {
  const h = await harness(grantConfig());
  const pair = { access: access({ project: OTHER_PROJECT, sid: "grt_BBBB" }), refresh: "opaque-new-family" };
  let enrolled = false;
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => oauthError("invalid_grant"))
    .on("POST", "/api/enrollments", (req) => {
      assert.equal(req.headers?.authorization, undefined);
      enrolled = true;
      return enrollmentBody(pair);
    })
    .on("GET", "/api/agents/self", (req) => req.headers?.authorization === `Bearer ${pair.access}`
      ? agentSelf()
      : { status: 401, headers: { "content-type": "application/problem+json", "www-authenticate": 'Bearer error="invalid_token"' }, body: { status: 401, code: "unauthorized", title: "Unauthorized", detail: "The access token is expired, revoked or not valid here." } })
    .on("GET", "/api/project", () => ({ ...projectBody(OTHER_PROJECT), headers: { "content-type": "application/json", "cache-control": "private, no-store" } }));
  try {
    const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.ok(enrolled);
    const envelope = JSON.parse(result.stdout) as { data: { project: { id: string }; replaced_credential?: boolean }; warnings: Array<{ code: string }> };
    assert.equal(envelope.data.project.id, OTHER_PROJECT);
    assert.equal(envelope.data.replaced_credential, true);
    assert.equal(envelope.warnings[0]?.code, "credential_replaced");
    const stored = await h.read();
    assert.equal(stored?.token, pair.access);
    assert.equal(stored?.oauth?.refresh_token, pair.refresh);
    assert.equal(stored?.signed_out_at, undefined);
  } finally {
    await h.done();
  }
});

test("agent enroll over a live credential keeps it and its project", async () => {
  for (const extra of [[], ["--force"]]) {
    const live = access();
    const h = await harness(grantConfig({}, live));
    const before = await h.read();
    const transport = withDiscovery(new FakeTransport())
      .on("POST", "/api/enrollments", () => {
        throw new Error("a live credential must not be enrolled over");
      })
      .on("GET", "/api/agents/self", (req) => {
        assert.equal(req.headers?.authorization, `Bearer ${live}`);
        return agentSelf();
      })
      .on("GET", "/api/project", () => projectBody());
    try {
      const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme", ...extra], transport);
      assert.equal(result.code, 0, result.stdout);
      const envelope = JSON.parse(result.stdout) as { data: { project: { id: string }; replaced_credential?: boolean }; warnings: unknown[] };
      assert.equal(envelope.data.project.id, PROJECT);
      assert.equal(envelope.data.replaced_credential, undefined);
      assert.deepEqual(envelope.warnings, []);
      assert.deepEqual(await h.read(), before, "the live credential is untouched");
    } finally {
      await h.done();
    }
  }
});

test("agent enroll keeps a credential refused for another reason", async () => {
  const live = access();
  const h = await harness(grantConfig({}, live));
  const before = await h.read();
  const transport = withDiscovery(new FakeTransport())
    .on("GET", "/api/agents/self", () => json(503, { status: 503, code: "service_unavailable", title: "Unavailable", detail: "down" }));
  try {
    const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme"], transport);
    assert.notEqual(result.code, 0);
    assert.deepEqual(await h.read(), before);
    assert.equal(transport.calls.some((call) => call.path === "/api/enrollments"), false);
  } finally {
    await h.done();
  }
});

test("enroll stores the oauth response shape as a grant", async () => {
  const h = await harness();
  const pair = { access: access(), refresh: "opaque-enrollment-family" };
  const transport = new FakeTransport()
    .on("POST", "/api/enrollments", (req) => {
      assert.equal((req.body as { credential_format?: string }).credential_format, "oauth");
      return json(201, {
        project: { id: PROJECT, name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Lobby" },
        invitation: { id: "inv_AAAAAAAAAAAAAAAAAAAAAAAA", delivery: "queued" },
        agent: { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens", "content", "playlists", "advertising", "reports", "project"], state: "active", authenticated_requests: 0, metered_credits: 0, created_at: NOW.toISOString(), connected_at: NOW.toISOString() },
        connection_ready: false, issuance_id: "iss_AAAA", issuance_expires_at: "2026-08-14T17:10:00.000Z",
        access_token: pair.access, token_type: "Bearer", expires_in: 900, refresh_token: pair.refresh,
        refresh_expires_at: NOW_S + 90 * 86400, scope: "access:manage screens content playlists advertising reports project identity",
      }, { "cache-control": "private, no-store" });
    })
    .on("GET", "/api/project", (req) => {
      assert.equal(req.headers?.authorization, `Bearer ${pair.access}`);
      return { ...projectBody(), headers: { "content-type": "application/json", "cache-control": "private, no-store" } };
    })
    .on("GET", "/api/agents/self", () => json(200, {
      agent: { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens", "content", "playlists", "advertising", "reports", "project"], state: "active", authenticated_requests: 1, metered_credits: 0, created_at: NOW.toISOString(), connected_at: NOW.toISOString() },
      connection_ready: false,
    }, { "cache-control": "private, no-store" }));
  try {
    const result = await h.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Lobby"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.ok(!result.stdout.includes("eyJ"));
    const stored = await h.read();
    assert.equal(stored?.token, pair.access);
    assert.equal(stored?.identity_token, pair.access);
    assert.equal(stored?.oauth?.refresh_token, pair.refresh);
    assert.equal(stored?.oauth?.issuer, API);
    assert.equal(stored?.enrollment, undefined);
  } finally {
    await h.done();
  }
});

test("a 401 invalid_token renews the access token once and retries once; a second refusal ends the session", async () => {
  const live = access();
  const h = await harness(grantConfig({}, live));
  let renewed = access();
  let rotations = 0;
  let refusals = 1;
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => {
      rotations += 1;
      if (rotations > 1) renewed = access();
      return tokenResponse(renewed, refresh(rotations + 1));
    })
    .on("GET", "/api/project", (req) => {
      if (refusals > 0) {
        refusals -= 1;
        return { status: 401, headers: { "content-type": "application/problem+json", "www-authenticate": 'Bearer error="invalid_token"' }, body: { status: 401, code: "unauthorized", title: "Unauthorized", detail: "The access token is expired, revoked or not valid here." } };
      }
      assert.equal(req.headers?.authorization, `Bearer ${renewed}`);
      return projectBody();
    });
  try {
    const ok = await h.cli(["--json", "project", "show"], transport);
    assert.equal(ok.code, 0, ok.stdout);
    assert.equal(rotations, 1);
    assert.deepEqual(transport.calls.map((call) => call.headers?.authorization), [`Bearer ${live}`, `Bearer ${renewed}`]);
    refusals = 2;
    const ended = await h.cli(["--json", "project", "show"], transport);
    assert.equal(ended.code, ExitCode.Auth);
    assert.equal((JSON.parse(ended.stdout) as { error: { code: string } }).error.code, "session_ended");
    assert.equal(rotations, 2);
  } finally {
    await h.done();
  }
});

test("screen assign and update --playlist-id report the write's request id when the advisory read retries after renewal", async () => {
  for (const argv of [
    ["--json", "screen", "assign", "scr_ASPECT", "--playlist-id", "pl_ASPECT"],
    ["--json", "screen", "update", "scr_ASPECT", "--playlist-id", "pl_ASPECT"],
  ]) {
    const h = await harness(grantConfig({}, access()));
    const renewed = access();
    let patched!: () => void;
    const patchSent = new Promise<void>((resolve) => { patched = resolve; });
    let refusals = 1;
    // Neither answer echoes X-Request-ID, so the envelope names the id the CLI sent. The
    // read is refused only once the write is out, so its retry is the newest request.
    const transport = withDiscovery(new FakeTransport())
      .on("POST", "/oauth/token", () => tokenResponse(renewed, refresh(2)))
      .on("GET", "/api/playlists/pl_ASPECT", async () => {
        await Promise.race([patchSent, new Promise((resolve) => { setTimeout(resolve, 10_000).unref(); })]);
        if (refusals > 0) {
          refusals -= 1;
          return { status: 401, headers: { "content-type": "application/problem+json", "www-authenticate": 'Bearer error="invalid_token"' }, body: { status: 401, code: "unauthorized", title: "Unauthorized", detail: "The access token is expired, revoked or not valid here." } };
        }
        return json(200, { id: "pl_ASPECT", name: "Portrait", revision: 1, pages: [] });
      })
      .on("PATCH", "/api/screens/scr_ASPECT", (req) => {
        patched();
        return json(200, { id: "scr_ASPECT", revision: 2, ...(req.body as object) });
      });
    try {
      const out = await h.cli(argv, transport);
      assert.equal(out.code, 0, out.stdout);
      const playlistReads = transport.calls.filter((call) => call.path === "/api/playlists/pl_ASPECT");
      assert.equal(playlistReads.length, 2, "the advisory read retried after renewal");
      const write = transport.calls.find((call) => call.method === "PATCH");
      assert.equal((JSON.parse(out.stdout) as { request_id: string }).request_id, write?.headers?.["x-request-id"]);
    } finally {
      await h.done();
    }
  }
});

test("logout revokes the refresh token, removes the session, and the next call exits 3", async () => {
  const config = grantConfig({}, access());
  const h = await harness(config);
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/revoke", (req) => {
      assert.equal(form(req).get("token"), config.oauth?.refresh_token);
      assert.equal(form(req).get("client_id"), "screenrig-cli");
      return { status: 200, headers: {}, body: undefined };
    })
    .on("GET", "/api/project", () => projectBody());
  try {
    const out = await h.cli(["--json", "logout"], transport);
    assert.equal(out.code, 0, out.stdout);
    assert.equal((JSON.parse(out.stdout) as { data: { revoked: boolean } }).data.revoked, true);
    const stored = await h.read();
    assert.equal(stored?.oauth, undefined);
    assert.equal(stored?.token, undefined);
    assert.equal(stored?.identity_token, undefined);
    const after = await h.cli(["--json", "project", "show"], transport);
    assert.equal(after.code, ExitCode.Auth);
    assert.equal(transport.calls.length, 0);
  } finally {
    await h.done();
  }
});

test("logout keeps the session when revocation may not have reached the server", async () => {
  const config = grantConfig({}, access());
  const h = await harness(config);
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/revoke", () => oauthError("temporarily_unavailable", 503));
  try {
    const out = await h.cli(["--json", "logout"], transport);
    assert.equal(out.code, ExitCode.Server);
    assert.equal((await h.read())?.oauth?.refresh_token, config.oauth?.refresh_token);
  } finally {
    await h.done();
  }
});

test("device login polls through pending, slow_down and network errors with backoff, outside the lock", async () => {
  const h = await harness({ api_url: API });
  const sleeps: number[] = [];
  const answers: Array<() => TransportResponse> = [
    () => oauthError("authorization_pending"),
    () => oauthError("slow_down"),
    () => { throw networkError("fetch failed (ETIMEDOUT)"); },
    () => tokenResponse(access(), refresh(1)),
  ];
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", (req) => {
      assert.equal(form(req).get("scope"), "access:manage");
      assert.equal(req.headers?.authorization, undefined);
      return json(200, { device_code: "D".repeat(43), user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
        verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK", expires_in: 600, interval: 5 });
    })
    .on("POST", "/oauth/token", async (req) => {
      assert.equal(form(req).get("device_code"), "D".repeat(43));
      await assert.rejects(stat(`${h.configPath}.lock`), (err: NodeJS.ErrnoException) => err.code === "ENOENT");
      return answers.shift()!();
    });
  try {
    const session = h.session(transport);
    const device = new DeviceLogin(session, h.configPath, { fs: h.fs, now: () => NOW, sleep: async (ms) => { sleeps.push(ms); } });
    const shown: string[] = [];
    const outcome = await device.run({ access: "manage", wait: true }, (login) => shown.push(login.user_code));
    assert.equal(outcome.status, "signed_in");
    assert.deepEqual(shown, ["BCDF-GHJK"]);
    assert.deepEqual(sleeps, [5000, 5000, 10000, 20000]);
    const stored = await h.read();
    assert.equal(stored?.login, undefined);
    assert.ok(stored?.oauth?.refresh_token);
    assert.equal(stored?.project_id, PROJECT);
    assert.equal(stored?.agent_id, AGENT);
  } finally {
    await h.done();
  }
});

test("login --no-wait prints a resume handle with no secret, and --resume finishes the sign-in", async () => {
  const h = await harness({ api_url: API });
  const deviceCode = "Zq9_".repeat(10) + "abc";
  let approved = false;
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", () => json(200, { device_code: deviceCode, user_code: "BCDF-GHJK",
      verification_uri: "https://screenrig.ai/dashboard/connect", verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK",
      expires_in: 600, interval: 5 }))
    .on("POST", "/oauth/token", () => approved ? tokenResponse(access(), refresh(1)) : oauthError("authorization_pending"))
    .on("GET", "/api/project", () => projectBody());
  try {
    const pending = await h.cli(["--json", "login", "--no-wait"], transport);
    assert.equal(pending.code, 0, pending.stdout);
    assert.ok(!pending.stdout.includes(deviceCode) && !pending.stderr.includes(deviceCode));
    const data = (JSON.parse(pending.stdout) as { data: { status: string; login_id: string; user_code: string; next: { argv: string[] } } }).data;
    assert.equal(data.status, "pending");
    assert.match(data.login_id, /^login_[A-Za-z0-9_-]{22}$/);
    assert.equal(data.user_code, "BCDF-GHJK");
    assert.deepEqual(data.next.argv, ["login", "--resume", data.login_id]);
    const info = await stat(h.configPath);
    if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o600);
    assert.equal((await h.read())?.login?.device_code, deviceCode);
    assert.equal(transport.oauthCalls.filter((call) => call.path === "/oauth/token").length, 0);

    const saved = await readFile(h.configPath, "utf8");
    const calls = transport.calls.length;
    const status = await h.cli(["--json", "agent", "status"], transport);
    assert.equal(status.code, 0, status.stdout);
    const connection = JSON.parse(status.stdout).data;
    assert.equal(connection.status, "connecting");
    assert.equal(connection.login_id, data.login_id);
    assert.equal(connection.user_code, data.user_code);
    assert.equal(connection.verification_uri_complete, JSON.parse(pending.stdout).data.verification_uri_complete);
    assert.deepEqual(connection.next, data.next);
    assert.ok(!status.stdout.includes(deviceCode) && !status.stderr.includes(deviceCode));
    const resolved = await resolveConfig({ flags: {}, fs: h.fs });
    const tokenCheck = credentialCheck(resolved, NOW);
    assert.equal(tokenCheck.status, "warn");
    assert.equal(tokenCheck.path, "reconnect_existing");
    assert.deepEqual(tokenCheck.next, data.next);
    assert.equal(transport.calls.length, calls, "Inspecting a pending sign-in must not start or poll a connection");
    assert.equal(await readFile(h.configPath, "utf8"), saved, "Status and doctor guidance preserve the exact pending config");

    await assert.rejects(Promise.resolve(h.cli(["--json", "login", "--resume", "login_AAAAAAAAAAAAAAAAAAAAAA"], transport)).then((r) => {
      if (r.code !== 0) throw new Error((JSON.parse(r.stdout) as { error: { code: string } }).error.code);
    }), /login_not_found/);

    approved = true;
    const done = await h.cli(["--json", "login", "--resume", data.login_id], transport);
    assert.equal(done.code, 0, done.stdout);
    const signedIn = (JSON.parse(done.stdout) as { data: { status: string; access: string; project: { id: string } } }).data;
    assert.equal(signedIn.status, "signed_in");
    assert.equal(signedIn.access, "manage");
    assert.equal(signedIn.project.id, PROJECT);
    const stored = await h.read();
    assert.equal(stored?.login, undefined);
    assert.equal(stored?.project_name, "Screens");
  } finally {
    await h.done();
  }
});

test("status and doctor do not resume expired or malformed pending sign-ins", async () => {
  const login = pendingLogin();
  for (const patch of [
    { expires_at: new Date(NOW.getTime() - 1).toISOString() },
    { expires_at: NOW.toISOString() },
    { expires_at: "invalid" },
    { id: "login_invalid" },
  ]) {
    const h = await harness({ api_url: API, login: { ...login, ...patch } });
    try {
      const saved = await readFile(h.configPath, "utf8");
      const transport = new FakeTransport();
      const status = await h.cli(["agent", "status"], transport);
      assert.equal(status.code, 0, status.stdout);
      assert.equal(JSON.parse(status.stdout).data.status, "not_enrolled");
      const check = credentialCheck(await resolveConfig({ flags: {}, fs: h.fs }), NOW);
      assert.equal(check.path, "first_run_enroll");
      assert.equal(transport.calls.length, 0);
      assert.equal(await readFile(h.configPath, "utf8"), saved);
    } finally {
      await h.done();
    }
  }
});

test("an active selected connection takes precedence over another pending sign-in", async () => {
  const h = await harness(grantConfig({
    login: {
      id: "login_AAAAAAAAAAAAAAAAAAAAAA", issuer: API, device_code: "private-device-code",
      user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
      verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK",
      expires_at: new Date(NOW.getTime() + 600_000).toISOString(), interval: 5, access: "manage", project_id: OTHER_PROJECT,
    },
  }, access()));
  const transport = new FakeTransport().on("GET", "/api/agents/self", () => json(200, {
    connection_ready: true,
    agent: { id: AGENT, name: "Selected agent", agent_type: "project", state: "active", capabilities: ["screens"],
      authenticated_requests: 0, metered_credits: 0, created_at: NOW.toISOString() },
  }, { "cache-control": "private, no-store" }));
  try {
    const saved = await readFile(h.configPath, "utf8");
    const status = await h.cli(["agent", "status"], transport);
    assert.equal(status.code, 0, status.stdout);
    const connection = JSON.parse(status.stdout).data;
    assert.equal(connection.status, "active");
    assert.equal(connection.login_id, undefined);
    const check = credentialCheck(await resolveConfig({ flags: {}, fs: h.fs }), NOW);
    assert.equal(check.status, "pass");
    assert.equal(check.next, undefined);
    assert.equal(await readFile(h.configPath, "utf8"), saved);
  } finally {
    await h.done();
  }
});

test("login --access propose asks for access:propose and reports the level the project allows", async () => {
  const scope = "access:propose screens content playlists";
  const self = { agent: { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens"], state: "active",
    authenticated_requests: 0, metered_credits: 0, created_at: NOW.toISOString() }, connection_ready: true, access: "propose", effective_access: "propose" };
  const h = await harness({ api_url: API });
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", (req) => {
      assert.equal(form(req).get("scope"), "access:propose");
      assert.equal(form(req).get("name"), "Office displays");
      return json(200, { device_code: "D".repeat(43), user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
        verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK", expires_in: 600, interval: 5 });
    })
    .on("POST", "/oauth/token", () => tokenResponse(access({ scope }), refresh(1), scope))
    .on("GET", "/api/project", () => projectBody())
    .on("GET", "/api/agents/self", () => json(200, self, { "cache-control": "private, no-store" }));
  try {
    const refused = await h.cli(["--json", "login", "--access", "contribute"], transport);
    assert.equal(refused.code, ExitCode.Usage, refused.stdout);
    const result = await h.cli(["--json", "login", "--access", "propose", "--name", "Office displays"], transport);
    assert.equal(result.code, 0, result.stdout);
    const data = (JSON.parse(result.stdout) as { data: { status: string; access: string; effective_access: string; access_limited_by?: string } }).data;
    assert.equal(data.status, "signed_in");
    assert.equal(data.access, "propose");
    assert.equal(data.effective_access, "propose");
    assert.equal(data.access_limited_by, undefined);
    const human = await h.cli(["--human", "agent", "status"], transport);
    assert.match(human.stdout, /access: Propose/);
  } finally {
    await h.done();
  }
});

test("device approval selects its sole project and reports project access when identity is read-only", async () => {
  const login = { ...pendingLogin(), access: "propose" as const, project_id: OTHER_PROJECT, extends_grant: true };
  const original = grantConfig({ login }, subset([PROJECT]));
  const h = await harness(original);
  const approved = jwt({ sub: `agent:${AGENT}`, sid: "grt_AAAA", client_id: "screenrig-cli", exp: NOW_S + 900,
    scope: "access:read screens identity", projects: { [OTHER_PROJECT]: ["access:propose", "screens", "identity"] } });
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => tokenResponse(approved, undefined, "access:read screens identity"))
    .on("GET", "/api/project", () => projectBody(OTHER_PROJECT, "Lobby"));
  try {
    const result = await h.cli(["--json", "login", "--resume", login.id], transport);
    assert.equal(result.code, ExitCode.Success, result.stdout);
    const data = JSON.parse(result.stdout).data;
    assert.equal(data.access, "propose");
    assert.equal(data.identity, true);
    assert.equal(data.project.id, OTHER_PROJECT);
    const stored = await h.read();
    assert.equal(stored?.project_id, OTHER_PROJECT);
    assert.equal(stored?.project_name, "Lobby");
    assert.equal(stored?.projects?.[PROJECT]?.project_name, "Screens");
    assert.equal(stored?.oauth?.refresh_token, original.oauth?.refresh_token);
  } finally { await h.done(); }
});

test("a mismatched or ambiguous device approval preserves the existing grant and selection", async () => {
  const login = { ...pendingLogin(), project_id: OTHER_PROJECT, extends_grant: true };
  const original = grantConfig({ login }, subset([PROJECT]));
  const incomplete = jwt({ sub: `agent:${AGENT}`, sid: "grt_AAAA", exp: NOW_S + 900,
    scope: "access:manage identity", projects: { [OTHER_PROJECT]: ["screens"] } });
  for (const issued of [subset([PROJECT]), subset([PROJECT, OTHER_PROJECT]), subset([]), incomplete]) {
    const h = await harness(original);
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => tokenResponse(issued));
    try {
      const result = await h.cli(["--json", "login", "--resume", login.id], transport);
      assert.equal(result.code, ExitCode.Config);
      assert.deepEqual(await h.read(), original);
      assert.equal(transport.calls.length, 0);
    } finally { await h.done(); }
  }
});

test("login from a signed-in installation extends its grant and selects the approved project", async () => {
  const live = access();
  const config = grantConfig({}, live);
  const h = await harness(config);
  const added = access({ project: OTHER_PROJECT, scope: "access:read screens identity" });
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", (req) => {
      assert.equal(req.headers?.authorization, `Bearer ${live}`);
      assert.equal(form(req).get("scope"), "access:read");
      assert.equal(form(req).get("project_id"), OTHER_PROJECT);
      assert.equal(form(req).has("name"), false);
      return json(200, { device_code: "E".repeat(43), user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
        verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK", expires_in: 600, interval: 5 });
    })
    .on("POST", "/oauth/token", () => tokenResponse(added, undefined, "access:read screens identity"))
    .on("GET", "/api/project", () => projectBody(OTHER_PROJECT, "Lobby"));
  try {
    const result = await h.cli(["--json", "login", "--project", OTHER_PROJECT, "--access", "read"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.equal((JSON.parse(result.stdout) as { data: { access: string } }).data.access, "read");
    const stored = await h.read();
    assert.equal(stored?.project_id, OTHER_PROJECT);
    assert.equal(stored?.token, added);
    assert.equal(stored?.projects?.[PROJECT]?.token, undefined);
    assert.equal(stored?.oauth?.refresh_token, config.oauth?.refresh_token, "extending a grant does not rotate its family");
  } finally {
    await h.done();
  }
});

test("the sign-in issuer is bound apart from the API origin", async () => {
  const h = await harness(grantConfig({ oauth: { issuer: "https://api.elsewhere.example", client_id: "screenrig-cli", refresh_token: refresh(1) } }, access()));
  try {
    const result = await h.cli(["--json", "project", "show"], new FakeTransport());
    assert.equal(result.code, ExitCode.Config);
    assert.match(result.stdout, /sign-in issued by https:\/\/api\.elsewhere\.example/);
  } finally {
    await h.done();
  }
});

test("commands and doctor warn when the session ends within 30 days", async () => {
  const config = grantConfig({}, access());
  config.oauth = { ...config.oauth!, refresh_expires_at: NOW_S + 5 * 86400 };
  const h = await harness(config);
  const transport = new FakeTransport().on("GET", "/api/project", () => projectBody());
  try {
    const result = await h.cli(["--json", "project", "show"], transport);
    assert.equal(result.code, 0, result.stdout);
    const warnings = (JSON.parse(result.stdout) as { warnings: Array<{ code: string; message: string }> }).warnings;
    assert.ok(warnings.some((warning) => warning.code === "sign_in_expiring" && warning.message.includes("5 days")));
  } finally {
    await h.done();
  }
});

test("agent disconnect and revoke-identity under a grant remove what they end", async () => {
  const live = access();
  const h = await harness(grantConfig({ projects: { [OTHER_PROJECT]: { token: access({ project: OTHER_PROJECT }) } } }, live));
  const agent = { id: AGENT, name: "ScreenRig CLI", agent_type: "cli", capabilities: ["screens"], state: "active", authenticated_requests: 1, metered_credits: 0, created_at: NOW.toISOString(), connected_at: NOW.toISOString() };
  const noStore = { "cache-control": "private, no-store" };
  const transport = new FakeTransport()
    .on("GET", "/api/agents/self", () => json(200, { agent, connection_ready: false }, noStore))
    .on("POST", "/api/agents/self/disconnect", (req) => {
      assert.equal(req.headers?.authorization, `Bearer ${live}`);
      return { status: 204, headers: noStore, body: undefined };
    })
    .on("POST", "/api/agent-identity/revoke", () => ({ status: 204, headers: noStore, body: undefined }));
  try {
    const disconnected = await h.cli(["--json", "agent", "disconnect", "--yes"], transport);
    assert.equal(disconnected.code, 0, disconnected.stdout);
    let stored = await h.read();
    assert.equal(stored?.token, undefined);
    assert.equal(stored?.identity_token, undefined, "the identity slot held the disconnected project's token");
    assert.ok(stored?.oauth, "the grant keeps its other projects");
    assert.ok(stored?.projects?.[OTHER_PROJECT]?.token);

    await writeConfigAtomic(h.configPath, { ...stored!, identity_token: access({ project: OTHER_PROJECT }) }, h.fs);
    const revoked = await h.cli(["--json", "agent", "revoke-identity", "--yes"], transport);
    assert.equal(revoked.code, 0, revoked.stdout);
    stored = await h.read();
    assert.equal(stored?.oauth, undefined);
    assert.equal(stored?.identity_token, undefined);
    assert.equal(JSON.stringify(stored).includes("eyJ"), false);
  } finally {
    await h.done();
  }
});

test("discovery that is missing or not JSON, and token answers that are not bearer session JWTs, send nothing further", async () => {
  for (const answer of [
    { status: 404, headers: { "content-type": "text/html" }, body: "<h1>Not found</h1>" },
    { status: 200, headers: { "content-type": "text/html" }, body: "<html>proxy</html>" },
  ] as TransportResponse[]) {
    const transport = new FakeTransport().on("GET", "/.well-known/oauth-authorization-server", () => answer).on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)));
    await assert.rejects(new OAuthClient(API, transport).refresh(refresh(1), { requestId: "r".repeat(43) }), (err: CliError) => err.problem.code === "oauth_unavailable");
    assert.deepEqual(transport.oauthCalls.map((call) => call.method), ["GET"]);
  }
  for (const body of [
    { access_token: access(), token_type: "mac", expires_in: 900 },
    { access_token: "opaque-token", token_type: "Bearer", expires_in: 900 },
    { access_token: access(), token_type: "Bearer", refresh_token: "", expires_in: 900 },
  ]) {
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => json(200, body));
    await assert.rejects(new OAuthClient(API, transport).refresh(refresh(1), { requestId: "r".repeat(43) }), (err: CliError) => err.problem.code === "unexpected_response");
  }
  const sent = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)));
  await new OAuthClient(API, sent).refresh(refresh(1), { requestId: "r".repeat(43), projects: [PROJECT] });
  const call = sent.oauthCalls.find((item) => item.path === "/oauth/token")!;
  assert.equal(call.credential, true);
  assert.equal(call.headers?.["content-type"], "application/x-www-form-urlencoded");
  assert.deepEqual([...form(call).keys()].sort(), ["client_id", "grant_type", "projects", "refresh_token", "request_id", "resource"]);
});

test("project_required is a selection error and never asks for a grant", async () => {
  const live = jwt({ sub: `agent:${AGENT}`, sid: "grt_AAAA", exp: NOW_S + 900, scope: "identity access:manage", projects: { [PROJECT]: ["content"], [OTHER_PROJECT]: ["reports"] } });
  const h = await harness(grantConfig({ project_id: undefined, project_name: undefined, organization_name: undefined }, live));
  const transport = new FakeTransport().on("GET", "/api/card-types", () => json(400, { code: "project_required", status: 400, title: "Select a project", next: { command: "screenrig login", reason: "wrong guidance" } }));
  try {
    const answer = await h.cli(["cards", "list"], transport);
    const error = JSON.parse(answer.stdout).error;
    assert.equal(error.code, "project_required");
    assert.equal(error.next.command, "screenrig project list");
    assert.match(error.next.reason, /select|Select/);
    assert.doesNotMatch(answer.stdout, /login|enroll|grant/);
    assert.equal(transport.oauthCalls.length, 0);
  } finally { await h.done(); }
});

function subset(projects: string[], exp = NOW_S + 900): string {
  return jwt({ sub: `agent:${AGENT}`, sid: "grt_AAAA", exp, scope: "access:manage identity", projects: Object.fromEntries(projects.map((id, index) => [id, index ? ["access:read", "reports"] : ["access:manage", "content"]])) });
}

test("one subset token serves global objects across projects without rotation or ambient headers", async () => {
  const live = subset([PROJECT, OTHER_PROJECT]);
  const h = await harness(grantConfig({}, live));
  const transport = new FakeTransport().on("GET", "/api/cards/crd_OTHER", req => {
    assert.equal(req.headers?.authorization, `Bearer ${live}`);
    assert.equal(req.headers?.["screenrig-project"], undefined);
    assert.equal(req.query, undefined);
    return json(200, { id: "crd_OTHER", project_id: OTHER_PROJECT });
  });
  try {
    const result = await h.cli(["card", "show", "crd_OTHER"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.oauthCalls.length, 0);
    assert.equal(JSON.parse(result.stdout).context, undefined, "a global object must not inherit another project's context");
  } finally { await h.done(); }
});

test("opaque refresh rotates one token subset with the same request ID beyond the replay interval", async () => {
  const old = subset([PROJECT, OTHER_PROJECT], NOW_S - 10);
  const original = grantConfig({ token_projects: [PROJECT, OTHER_PROJECT], oauth: { ...grantConfig().oauth!, refresh_token: "opaque-family-before" } }, old);
  const h = await harness(original);
  const next = subset([PROJECT, OTHER_PROJECT]);
  const ids: string[] = [];
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", req => {
    assert.equal(form(req).get("refresh_token"), "opaque-family-before");
    assert.equal(form(req).get("project_id"), null);
    assert.equal(form(req).get("projects"), `${PROJECT} ${OTHER_PROJECT}`);
    ids.push(form(req).get("request_id")!);
    if (ids.length === 1) throw networkError("answer lost");
    return tokenResponse(next, "opaque-family-after");
  });
  try {
    await assert.rejects(h.session(transport).accessFor(PROJECT));
    const pending = (await h.read())!;
    pending.oauth!.refresh_request!.started_at = "2020-01-01T00:00:00Z";
    await writeConfigAtomic(h.configPath, pending, h.fs);
    assert.equal(await h.session(transport).accessFor(OTHER_PROJECT), next);
    assert.equal(ids[0], ids[1]);
    const saved = (await h.read())!;
    assert.equal(saved.token, next);
    assert.deepEqual(saved.token_projects, [PROJECT, OTHER_PROJECT]);
    assert.equal(saved.oauth?.refresh_token, "opaque-family-after");
    assert.ok(Object.values(saved.projects ?? {}).every(slot => !slot.token));
  } finally { await h.done(); }
});

test("project token requests a consented subset; project directory retains in_token without granting access", async () => {
  const live = subset([PROJECT]);
  const selected = subset([OTHER_PROJECT]);
  const h = await harness(grantConfig({}, live));
  let rotations = 0;
  const transport = withDiscovery(new FakeTransport())
    .on("GET", "/api/projects", () => json(200, { projects: [
      { project: projectBody().body, organization: { id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Example organization" }, in_token: true },
      { project: projectBody(OTHER_PROJECT, "Lobby").body, organization: { id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Example organization" }, in_token: false },
    ] }))
    .on("POST", "/oauth/token", req => {
      rotations++;
      assert.equal(form(req).get("projects"), OTHER_PROJECT);
      return tokenResponse(selected, "next-opaque-refresh");
    });
  try {
    const listed = await h.cli(["project", "list"], transport);
    assert.equal(JSON.parse(listed.stdout).data.projects[1].in_token, false);
    const refused = await h.cli(["project", "use", OTHER_PROJECT], transport);
    assert.equal(JSON.parse(refused.stdout).error.code, "project_not_in_token");
    assert.equal(rotations, 0);
    const token = await h.cli(["project", "token", "--projects", OTHER_PROJECT], transport);
    assert.equal(token.code, 0, token.stdout);
    assert.deepEqual(JSON.parse(token.stdout).data.projects, [OTHER_PROJECT]);
    assert.equal((await h.read())?.token, selected);
    assert.doesNotMatch(token.stdout, /eyJ|opaque/);
  } finally { await h.done(); }
});

test("selecting several consented projects preserves the current choice and its recovery state", async () => {
  const pending = { ["a".repeat(64)]: { created_at: NOW.toISOString(), idempotency_key: "old-write-recovery" } };
  const h = await harness(grantConfig({ pending_writes: pending }, subset([PROJECT])));
  const selected = subset([OTHER_PROJECT, PROJECT]);
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => tokenResponse(selected, refresh(2)));
  try {
    await h.session(transport).selectProjects([OTHER_PROJECT, PROJECT]);
    const stored = await h.read();
    assert.equal(stored?.project_id, PROJECT);
    assert.deepEqual(stored?.pending_writes, pending);
  } finally { await h.done(); }
});

test("subset selection rejects zero, duplicate and more than 64 IDs before network access", async () => {
  const h = await harness(grantConfig({}, subset([PROJECT])));
  const transport = withDiscovery(new FakeTransport());
  try {
    for (const ids of [[], [PROJECT, PROJECT], Array.from({length: 65}, (_, i) => `prj_${i}`)]) await assert.rejects(h.session(transport).selectProjects(ids));
    assert.equal(transport.oauthCalls.length, 0);
  } finally { await h.done(); }
});


test("a refused subset can be corrected without replacing the refresh family", async () => {
  const h = await harness(grantConfig({}, subset([PROJECT])));
  const token = subset([OTHER_PROJECT]);
  let attempts = 0;
  const ids: string[] = [];
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", req => {
    ids.push(form(req).get("request_id")!);
    if (++attempts === 1) return oauthError("invalid_scope");
    assert.equal(form(req).get("projects"), OTHER_PROJECT);
    assert.equal(form(req).get("resource"), `${API}/api`);
    return tokenResponse(token, "opaque-successor");
  });
  try {
    await assert.rejects(h.session(transport).selectProjects(["prj_UNCONSENTED"]));
    assert.equal((await h.read())?.oauth?.refresh_request, undefined);
    assert.ok((await h.read())?.oauth?.refresh_token);
    assert.equal(await h.session(transport).selectProjects([OTHER_PROJECT]), token);
    assert.notEqual(ids[0], ids[1]);
  } finally { await h.done(); }
});


test("retrying explicit subset selection replays one rotation without minting again", async () => {
  const h = await harness(grantConfig({}, subset([PROJECT])));
  const token = subset([OTHER_PROJECT]);
  const ids: string[] = [];
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", req => {
    ids.push(form(req).get("request_id")!);
    if (ids.length === 1) throw networkError("answer lost");
    return tokenResponse(token, "opaque-replayed-successor");
  });
  try {
    await assert.rejects(h.session(transport).selectProjects([OTHER_PROJECT]));
    assert.equal(await h.session(transport).selectProjects([OTHER_PROJECT]), token);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    assert.equal((await h.read())?.oauth?.refresh_request, undefined);
    assert.equal((await h.read())?.project_id, OTHER_PROJECT);
  } finally { await h.done(); }
});


test("project token requires explicit enrollment and sends nothing on a fresh installation", async () => {
  const h = await harness();
  const transport = new FakeTransport();
  try {
    const result = await h.cli(["project", "token", "--projects", PROJECT], transport);
    assert.equal(result.code, ExitCode.Auth);
    assert.equal(JSON.parse(result.stdout).error.code, "not_enrolled");
    assert.equal(transport.calls.length + transport.oauthCalls.length, 0);
  } finally { await h.done(); }
});

test("login and agent enroll send the plugin helper's install source", async () => {
  const source = "claude/claude-plugins-official";
  const signIn = await harness({ api_url: API });
  signIn.fs.settings.SCREENRIG_INSTALL_SOURCE = source;
  signIn.fs.settings.CODESPACES = "true";
  const sent: Array<string | null> = [];
  const devices = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/device_authorization", (req) => {
      sent.push(form(req).get("install_source"));
      assert.equal(form(req).get("name"), "Claude Code · Cloud");
      return json(200, { device_code: "E".repeat(43), user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
        verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK", expires_in: 600, interval: 5 });
    })
    .on("POST", "/oauth/token", () => tokenResponse(access(), refresh(1)))
    .on("GET", "/api/project", () => projectBody());
  try {
    const result = await signIn.cli(["--json", "login"], devices);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(sent, [source]);
  } finally { await signIn.done(); }

  const enroll = await harness();
  enroll.fs.settings.SCREENRIG_INSTALL_SOURCE = source;
  enroll.fs.settings.CODESPACES = "true";
  const pair = { access: access({ project: OTHER_PROJECT, sid: "grt_BBBB" }), refresh: "opaque-install-source" };
  const bodies: unknown[] = [];
  const enrollments = new FakeTransport()
    .on("POST", "/api/enrollments", (req) => {
      bodies.push((req.body as { install_source?: string }).install_source);
      assert.equal((req.body as { name: string }).name, "Claude Code · Cloud");
      return enrollmentBody(pair);
    })
    .on("GET", "/api/project", () => ({ ...projectBody(OTHER_PROJECT), headers: { "content-type": "application/json", "cache-control": "private, no-store" } }))
    .on("GET", "/api/agents/self", () => agentSelf());
  try {
    const result = await enroll.cli(["--json", "agent", "enroll", "--email", "owner@example.com", "--organization", "Acme"], enrollments);
    assert.equal(result.code, 0, result.stdout);
    assert.deepEqual(bodies, [source]);
  } finally { await enroll.done(); }
});

test("oauthProblem redacts credentials in error_description and unknown error codes and reports security.leak_detected", async () => {
  const clientSecret = `sr_cs_${"R".repeat(43)}`;
  const authCode = `srac_${"C".repeat(43)}`;
  const basic = Buffer.from("scl_demo:secret-credential-99").toString("base64");
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () =>
    json(400, {
      error: "invalid_grant",
      error_description: `rejected ${authCode} with Basic ${basic} and client_secret=${clientSecret}`,
    }),
  );
  const oauth = new OAuthClient(API, transport);
  const leaks: LeakDetectedEvent[] = [];
  await assert.rejects(
    () => withLeakReporter((event) => leaks.push(event), () => oauth.refresh("srr_1." + "X".repeat(43), { requestId: "req_leak_oauth" })),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.doesNotMatch(error.problem.detail, /RRRR|CCCC|secret-credential-99/);
      assert.match(error.problem.detail, /srac_\*\*\*/);
      assert.match(error.problem.detail, /Basic \*\*\*/);
      assert.match(error.problem.detail, /client_secret=sr_cs_\*\*\*/);
      return true;
    },
  );
  assert.deepEqual(leaks, [{ level: "error", event_code: "security.leak_detected", surface: "oauth_error" }]);

  // An unknown error code carrying a secret is redacted in both code and detail.
  const unknownTransport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () =>
    json(400, { error: `err_${clientSecret}`, error_description: `failed ${clientSecret}` }),
  );
  const unknownOauth = new OAuthClient(API, unknownTransport);
  await assert.rejects(
    () => unknownOauth.refresh("srr_1." + "X".repeat(43), { requestId: "req_leak_unknown" }),
    (error: unknown) => {
      assert.ok(error instanceof CliError);
      assert.doesNotMatch(`${error.problem.code} ${error.problem.detail}`, /RRRR/);
      return true;
    },
  );
});

function pendingLogin(): PendingLogin {
  return {
    id: "login_AAAAAAAAAAAAAAAAAAAAAA", issuer: API, device_code: "private-device-code",
    user_code: "BCDF-GHJK", verification_uri: "https://screenrig.ai/dashboard/connect",
    verification_uri_complete: "https://screenrig.ai/dashboard/connect?code=BCDF-GHJK",
    expires_at: new Date(NOW.getTime() + 600_000).toISOString(), interval: 5, access: "manage", project_id: PROJECT,
  };
}

test("a delayed logout clears only the original grant and pending login", async () => {
  for (const same of [false, true]) {
    const h = await harness(grantConfig({}, access()));
    const newer = access({ sid: same ? "grt_AAAA" : "grt_BBBB" });
    const replacement = grantConfig({ login: pendingLogin(), oauth: { ...grantConfig().oauth!, refresh_token: "rotated" } }, newer);
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/revoke", async () => {
      await writeConfigAtomic(h.configPath, replacement, h.fs);
      return json(200, {});
    });
    try {
      await h.session(transport).logout();
      const stored = await h.read();
      assert.equal(stored?.token, same ? undefined : newer);
      assert.equal(stored?.oauth?.refresh_token, same ? undefined : "rotated");
      assert.deepEqual(stored?.login, replacement.login);
    } finally { await h.done(); }
  }
});

test("suspension retains the rotation, final revocation preserves independent login", async () => {
  const h = await harness(grantConfig({ login: pendingLogin() }));
  let suspended = true;
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () =>
    suspended ? oauthError("temporarily_unavailable", 503) : oauthError("invalid_grant"));
  try {
    await assert.rejects(h.session(transport).identityToken());
    assert.ok((await h.read())?.oauth?.refresh_request);
    suspended = false;
    await assert.rejects(h.session(transport).identityToken());
    assert.equal((await h.read())?.oauth, undefined);
    assert.deepEqual((await h.read())?.login, pendingLogin());
  } finally { await h.done(); }
});

test("inactive selection permits directory discovery without automatically adding any project", async () => {
  for (const remaining of [true, false]) {
    const pending = { ["c".repeat(64)]: { created_at: NOW.toISOString(), idempotency_key: "existing-write-key" } };
    const h = await harness(grantConfig({ pending_writes: pending }, subset([PROJECT], NOW_S - 10)));
    const requests: string[] = [];
    const transport = withDiscovery(new FakeTransport())
      .on("POST", "/oauth/token", req => {
        const f = form(req);
        requests.push(f.get("projects") ?? f.get("scope")!);
        if (f.get("projects") === PROJECT) return json(400, { error: "invalid_scope", error_description: "project_selection_inactive: removed" });
        if (f.get("projects") === OTHER_PROJECT) return tokenResponse(subset([OTHER_PROJECT]), refresh(3));
        assert.equal(f.get("scope"), "identity");
        assert.equal(f.has("projects"), false);
        return tokenResponse(subset([]), refresh(2), "access:manage identity");
      })
      .on("GET", "/api/projects", () => json(200, { projects: remaining ? [
        { project: projectBody(OTHER_PROJECT).body, organization: { id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", name: "Example organization" }, in_token: false },
      ] : [] }));
    try {
      const listed = await h.cli(["project", "list"], transport);
      assert.equal(listed.code, 0, listed.stdout);
      assert.equal(JSON.parse(listed.stdout).data.projects.length, remaining ? 1 : 0);
      assert.deepEqual(requests, [PROJECT, "identity"]);
      assert.deepEqual((await h.read())?.token_projects, []);
      if (remaining) {
        const chosen = await h.cli(["project", "token", "--projects", OTHER_PROJECT], transport);
        assert.equal(chosen.code, 0, chosen.stdout);
        const recovered = await h.read();
        assert.deepEqual(recovered?.token_projects, [OTHER_PROJECT]);
        assert.equal(recovered?.project_id, OTHER_PROJECT);
        assert.equal(recovered?.projects?.[PROJECT]?.project_name, "Screens");
        assert.deepEqual(recovered?.projects?.[PROJECT]?.pending_writes, pending);
        assert.equal(recovered?.pending_writes, undefined);
      }
    } finally { await h.done(); }
  }
});

test("a lost selection that becomes inactive cannot report directory-only access as selection success", async () => {
  const h = await harness(grantConfig({}, subset([PROJECT])));
  let attempts = 0;
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", req => {
    if (++attempts === 1) throw networkError("answer lost");
    if (form(req).get("scope") === "identity") return tokenResponse(subset([]), refresh(2), "access:manage identity");
    return json(400, { error: "invalid_scope", error_description: "project_selection_inactive: removed" });
  });
  try {
    await assert.rejects(h.session(transport).selectProjects([OTHER_PROJECT]));
    const result = await h.cli(["project", "token", "--projects", OTHER_PROJECT], transport);
    assert.equal(result.code, ExitCode.Auth);
    assert.match(JSON.parse(result.stdout).error.next.command, /project token/);
    assert.deepEqual((await h.read())?.token_projects, []);
  } finally { await h.done(); }
});

test("refresh cannot settle against a removed config or a newer sign-in", async () => {
  for (const outcome of ["success", "invalid_scope", "invalid_grant"]) {
    const h = await harness(grantConfig());
    const newer = grantConfig({ oauth: { ...grantConfig().oauth!, refresh_token: "new-grant" } }, access({ sid: "other" }));
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", async () => {
      if (outcome === "success") {
        await rm(h.configPath);
        return tokenResponse(access(), refresh(2));
      }
      await writeConfigAtomic(h.configPath, newer, h.fs);
      return oauthError(outcome);
    });
    try {
      await assert.rejects(h.session(transport).identityToken(), /changed during a refresh/);
      assert.equal((await h.read())?.oauth?.refresh_token, outcome === "success" ? undefined : "new-grant");
    } finally { await h.done(); }
  }
});

test("a refused write or disconnect never retries as a replacement sign-in", async () => {
  for (const disconnect of [false, true]) {
    const h = await harness(grantConfig({}, access()));
    const newer = grantConfig({ oauth: { ...grantConfig().oauth!, refresh_token: "replacement" } }, access({ sid: "other" }));
    const transport = withDiscovery(new FakeTransport())
      .on("GET", "/api/agents/self", agentSelf)
      .on(disconnect ? "POST" : "PATCH", disconnect ? "/api/agents/self/disconnect" : "/api/project", async () => {
        await writeConfigAtomic(h.configPath, newer, h.fs);
        return json(401, { status: 401, code: "unauthorized", title: "Unauthorized", detail: "Expired." },
          { "www-authenticate": 'Bearer error="invalid_token"', "content-type": "application/problem+json" });
      });
    try {
      const result = await h.cli(disconnect ? ["agent", "disconnect", "--yes"] : ["project", "rename", "Lobby"], transport);
      assert.equal(result.code, ExitCode.Config);
      assert.equal(transport.calls.filter(call => call.method !== "GET").length, 1);
      assert.doesNotMatch(JSON.parse(result.stdout).error.next?.command ?? "", /disconnect/);
      assert.deepEqual(await h.read(), newer);
    } finally { await h.done(); }
  }
});

test("a delayed approval start preserves a replacement sign-in or newer pending approval", async () => {
  for (const replace of [false, true]) {
    const original = grantConfig({}, access());
    const h = await harness(original);
    const newer = replace ? grantConfig({ oauth: { ...original.oauth!, refresh_token: "other" } }, access({ sid: "other" }))
      : { ...original, login: pendingLogin() };
    const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/device_authorization", async () => {
      await writeConfigAtomic(h.configPath, newer, h.fs);
      return json(200, { ...pendingLogin(), device_code: "E".repeat(43), expires_in: 600 });
    });
    try {
      const result = await h.cli(["login", "--project", OTHER_PROJECT], transport);
      assert.equal(result.code, ExitCode.Config);
      assert.deepEqual(await h.read(), newer);
      assert.ok(!transport.oauthCalls.some(call => call.path === "/oauth/token"));
    } finally { await h.done(); }
  }
});

test("an approval for another grant cannot replace access while keeping this refresh family", async () => {
  const login = { ...pendingLogin(), extends_grant: true };
  const original = grantConfig({ login }, access());
  const h = await harness(original);
  const transport = withDiscovery(new FakeTransport()).on("POST", "/oauth/token", () => tokenResponse(access({ sid: "other" })));
  try {
    const result = await h.cli(["login", "--resume", login.id], transport);
    assert.equal(result.code, ExitCode.Config);
    assert.deepEqual(await h.read(), original);
  } finally { await h.done(); }
});

test("a successful disconnect that races a new login never recommends disconnecting the replacement", async () => {
  const h = await harness(grantConfig({}, access()));
  const newer = grantConfig({ oauth: { ...grantConfig().oauth!, refresh_token: "other" } }, access({ sid: "other" }));
  const transport = new FakeTransport().on("GET", "/api/agents/self", agentSelf).on("POST", "/api/agents/self/disconnect", async () => {
    await writeConfigAtomic(h.configPath, newer, h.fs);
    return { status: 204, headers: { "cache-control": "private, no-store" }, body: undefined };
  });
  try {
    const result = await h.cli(["agent", "disconnect", "--yes"], transport);
    assert.equal(result.code, ExitCode.Config);
    assert.doesNotMatch(JSON.parse(result.stdout).error.next?.command ?? "", /disconnect/);
    assert.deepEqual(await h.read(), newer);
  } finally { await h.done(); }
});

test("a released CLI's pending write survives renewal on its first retry", async () => {
  const original = access({ exp: NOW_S - 10 });
  const hash = createHash("sha256").update(JSON.stringify([API, original, "PATCH", "/api/project", [], [], "present"]))
    .update(JSON.stringify({ name: "Lobby" })).digest("hex");
  const pending = { idempotency_key: "saved-write-key", command: "project rename", created_at: NOW.toISOString() };
  const h = await harness(grantConfig({ pending_writes: { [hash]: pending } }, original));
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)))
    .on("PATCH", "/api/project", () => projectBody(PROJECT, "Lobby"));
  try {
    const result = await h.cli(["project", "rename", "Lobby"], transport);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(transport.calls[0]?.headers?.["idempotency-key"], pending.idempotency_key);
    assert.equal((await h.read())?.pending_writes, undefined);
  } finally { await h.done(); }
});

test("an old logout or reconnect cannot take over a new service client or grant", async () => {
  const h = await harness(grantConfig({}, access()));
  const transport = withDiscovery(new FakeTransport());
  const runtime = { fs: h.fs, now: () => NOW, sleep: async () => undefined };
  try {
    const original = await resolveConfig({ flags: {}, fs: h.fs });
    const session = new OAuthSession(h.configPath, API, transport, runtime, undefined, original.signInKey);
    const service = { api_url: API, service_client: { client_id: "scl_test", secret_file: "unused" } };
    await writeConfigAtomic(h.configPath, service, h.fs);
    await assert.rejects(serviceLogout({ ...processRuntime(), ...runtime }, original), /sign-in changed/);
    assert.deepEqual(await h.read(), service);
    const next = grantConfig({ oauth: { ...grantConfig().oauth!, refresh_token: "replacement" } }, access({ sid: "other" }));
    await writeConfigAtomic(h.configPath, next, h.fs);
    await assert.rejects(session.logout(original), /sign-in changed/);
    await assert.rejects(session.accessFor(undefined), /sign-in changed/);
    assert.equal(transport.oauthCalls.length, 0);
    assert.deepEqual(await h.read(), next);
  } finally { await h.done(); }
});

test("a superseded device approval stops polling before consuming a code", async () => {
  const login = pendingLogin();
  const h = await harness({ api_url: API, login });
  const transport = withDiscovery(new FakeTransport());
  const replacement = { api_url: API, login: { ...login, id: "login_BBBBBBBBBBBBBBBBBBBBBB" } };
  const device = new DeviceLogin(h.session(transport), h.configPath, {
    fs: h.fs, now: () => NOW, sleep: () => writeConfigAtomic(h.configPath, replacement, h.fs),
  });
  try {
    await assert.rejects(device.run({ access: "manage", wait: true, resume: login.id }, () => {}), /pending sign-in changed/);
    assert.equal(transport.oauthCalls.length, 0);
    assert.deepEqual(await h.read(), replacement);
  } finally { await h.done(); }
});

test("an access-token refusal cannot replace a working refresh family during enrollment", async () => {
  for (const renew of [false, true]) {
    const h = await harness(grantConfig({}, access()));
    const transport = withDiscovery(new FakeTransport())
      .on("GET", "/api/agents/self", () => json(401, { code: "unauthorized", title: "Unauthorized", status: 401, detail: "Refused" },
        { "content-type": "application/problem+json", ...(renew ? { "www-authenticate": 'Bearer error="invalid_token"' } : {}) }))
      .on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)));
    try {
      const result = await h.cli(["agent", "enroll", "--email", "owner@example.com", "--organization", "Lobby"], transport);
      assert.notEqual(result.code, 0);
      assert.ok((await h.read())?.oauth?.refresh_token);
      assert.ok(!transport.calls.some(call => call.path === "/api/enrollments"));
    } finally { await h.done(); }
  }
});

test("a 401 cannot confirm a disconnect or global revocation", async () => {
  for (const command of ["disconnect", "revoke-identity"]) {
    const original = grantConfig({}, access());
    const h = await harness(original);
    const transport = new FakeTransport().on("GET", "/api/agents/self", agentSelf)
      .on("POST", command === "disconnect" ? "/api/agents/self/disconnect" : "/api/agent-identity/revoke",
        () => json(401, { status: 401, code: "unauthorized", title: "Unauthorized", detail: "Refused" },
          { "content-type": "application/problem+json" }));
    try {
      const result = await h.cli(["agent", command, "--yes"], transport);
      assert.equal(result.code, ExitCode.Auth);
      assert.deepEqual(await h.read(), original);
    } finally { await h.done(); }
  }
});

test("a grant without an access token survives enrollment and can still be revoked explicitly", async () => {
  const grant = grantConfig({ token: undefined, identity_token: undefined, oauth: { ...grantConfig().oauth!, refresh_token: "opaque" } });
  const h = await harness(grant);
  const transport = withDiscovery(new FakeTransport())
    .on("POST", "/oauth/token", () => tokenResponse(access(), refresh(2)))
    .on("POST", "/api/agent-identity/revoke", () => ({ status: 204, headers: { "cache-control": "private, no-store" }, body: undefined }));
  try {
    const result = await h.cli(["agent", "enroll", "--email", "owner@example.com", "--organization", "Lobby"], transport);
    assert.equal(result.code, ExitCode.Config);
    assert.equal((await h.read())?.oauth?.refresh_token, "opaque");
    const revoked = await h.cli(["agent", "revoke-identity", "--yes"], transport);
    assert.equal(revoked.code, 0, revoked.stdout);
    assert.equal((await h.read())?.oauth, undefined);
  } finally { await h.done(); }
});

import assert from "node:assert/strict";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ApiClient } from "./client.js";
import { writeConfigAtomic, type ConfigFs } from "./config.js";
import { ExitCode } from "./exit-codes.js";
import { run } from "./main.js";
import { type CliRuntime } from "./runtime.js";
import { CliError } from "./problems.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport } from "./transport/fake.js";

const TOKEN = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_secretsecretsecretsecretsecr";
const NO_STORE = { "cache-control": "private, no-store" };

function collect(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("finish", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

async function invoke(argv: string[], transport: FakeTransport): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = await testTemp("plan-features-");
  try {
    const fs: ConfigFs = { mkdir, open, rename, rm, chmod, stat, homedir: () => home, settings: { XDG_CONFIG_HOME: home } };
    await writeConfigAtomic(
      path.join(home, "screenrig", "config.json"),
      { api_url: "https://api.screenrig.ai", token: TOKEN, project_name: "Screens", organization_id: "org_AAAAAAAAAAAAAAAAAAAAAAAA", organization_name: "Example organization" },
      fs,
    );
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outP = collect(stdout);
    const errP = collect(stderr);
    const runtime: CliRuntime = {
      argv, settings: fs.settings, stdout, stderr, now: () => new Date("2026-10-30T12:00:00.000Z"), sleep: async () => undefined,
      homedir: fs.homedir, cwd: () => home, fs, transport,
    };
    const code = await run(runtime);
    stdout.end();
    stderr.end();
    return { code, stdout: await outP, stderr: await errP };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** The project problem document the API writes: the error is errors[0], extensions beside it. */
function planProblem(error: Record<string, unknown>): unknown {
  return {
    errors: [{
      status: 402, code: "feature_not_in_plan", type: "https://screenrig.ai/problems/feature-not-in-plan",
      title: "This feature is not in the project's plan", detail: "Video walls are part of Plus. This project is on Standard.",
      feature: "video_walls", plan: "standard", required_plan: "plus", ...error,
    }],
    instance: "urn:screenrig:request:req_plan", request_id: "req_plan",
  };
}

const SERVER_HINT = "This feature is unavailable to this project. Credit does not unlock it. Do not retry. Use screenrig project capabilities to check which features are enabled.";

const CAPABILITIES = {
  project_id: "prj_AAAAAAAAAAAAAAAAAAAAAAAA",
  plan_id: "standard",
  features: { advertiser: true, screens: true },
  feature_revision: 3,
  capabilities: ["media", "signage.pairing"],
  media_video_bytes: 500_000_000,
  plan_features: {
    featuresets: ["founding"],
    features: [
      { id: "video_walls", enabled: true, required_plan: "plus" },
      { id: "reports", enabled: true, required_plan: "plus" },
      { id: "campaigns", enabled: true, required_plan: "plus" },
      { id: "direct_campaigns", enabled: false, required_plan: "premium" },
      { id: "sso", enabled: false, required_plan: "premium" },
      { id: "audit_log", enabled: false, required_plan: "premium" },
      { id: "tags", enabled: false, required_plan: "premium" },
      { id: "scim", enabled: false, required_plan: "enterprise" },
      { id: "change_control", enabled: false, required_plan: "enterprise", pack: "enterprise_governance" },
    ],
  },
  limits: { screens: 0, members: 25, video_bytes: 1_000_000_000, event_retention_days: 7 },
};

test("feature_not_in_plan reaches the agent with its fields, the plan and the capabilities command", async () => {
  const transport = new FakeTransport().on("GET", "/api/screens", () => ({
    status: 402, headers: { "content-type": "application/problem+json" }, body: planProblem({ hint: SERVER_HINT }),
  }));
  const result = await invoke(["--json", "screen", "list"], transport);
  assert.equal(result.code, ExitCode.Client, result.stdout);
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.code, "feature_not_in_plan");
  assert.equal(error.status, 402);
  assert.equal(error.feature, "video_walls");
  assert.equal(error.plan, "standard");
  assert.equal(error.required_plan, "plus");
  assert.equal(error.next.command, "screenrig project capabilities");
  assert.match(error.hint, /Plus/);
  assert.match(error.hint, /[Cc]redit does not unlock it/);
  assert.equal(transport.calls.length, 1, "a refusal that credit cannot lift is not retried");
  assert.doesNotMatch(result.stdout, /stripe|x402|billing balance|top.?up|\$/i);

  const human = await invoke(["--human", "screen", "list"], transport);
  assert.match(human.stderr, /feature_not_in_plan\/402/);
  assert.match(human.stderr, /^required_plan: plus$/m);
  assert.match(human.stderr, /next: screenrig project capabilities/);
});

test("the server's own hint on feature_not_in_plan is kept and the plan is added", async () => {
  const transport = new FakeTransport().on("GET", "/api/screens", () => ({
    status: 402, headers: { "content-type": "application/problem+json" }, body: planProblem({ hint: SERVER_HINT }),
  }));
  const error = JSON.parse((await invoke(["--json", "screen", "list"], transport)).stdout).error;
  assert.equal(error.hint, `${SERVER_HINT} The Plus plan includes it.`);
  assert.equal(error.next.command, "screenrig project capabilities");
});

test("a plan-limit refusal that carries required_plan names the plan; one that does not is untouched", async () => {
  const limit = (status: number, code: string, extra: Record<string, unknown>) => planProblem({ status, code, hint: "At the limit.", feature: undefined, plan: undefined, required_plan: undefined, ...extra });
  const transport = new FakeTransport()
    .on("GET", "/api/screens", () => ({ status: 409, headers: {}, body: limit(409, "project_limit_reached", { required_plan: "plus" }) }))
    .on("GET", "/api/media", () => ({ status: 409, headers: {}, body: limit(409, "member_limit_reached", { required_plan: "premium" }) }))
    .on("GET", "/api/playlists", () => ({ status: 409, headers: {}, body: limit(409, "member_limit_reached", {}) }));
  const projects = JSON.parse((await invoke(["--json", "screen", "list"], transport)).stdout).error;
  assert.equal(projects.code, "project_limit_reached");
  assert.equal(projects.required_plan, "plus");
  assert.match(projects.hint, /^At the limit\. The Plus plan raises this limit/);
  const media = JSON.parse((await invoke(["--json", "media", "list"], transport)).stdout).error;
  assert.equal(media.code, "member_limit_reached");
  assert.match(media.hint, /^At the limit\. The Premium plan raises this limit/);
  const playlists = JSON.parse((await invoke(["--json", "playlist", "list"], transport)).stdout).error;
  assert.equal(playlists.hint, "At the limit.");
  assert.equal("required_plan" in playlists, false);
});

test("a refused download gets the same plan guidance", async () => {
  const transport = new FakeTransport().onDownload("GET", "/api/audit", () => ({
    status: 402, headers: { "content-type": "application/problem+json" }, problem: planProblem({ feature: "audit_log", required_plan: "premium", hint: SERVER_HINT }),
  }));
  await assert.rejects(new ApiClient({ transport, token: TOKEN }).download({ method: "GET", path: "/api/audit" }), (error: unknown) => {
    assert.ok(error instanceof CliError, String(error));
    assert.equal(error.problem.feature, "audit_log");
    assert.equal(error.problem.required_plan, "premium");
    assert.match(error.problem.hint ?? "", /Premium/);
    assert.equal(error.problem.next?.command, "screenrig project capabilities");
    return true;
  });
});

// The commands whose writes or files a plan feature gates: each 402 reaches the agent with the
// feature, the plan that includes it and the capabilities command, never as a raw error.
const GATED: Array<{ argv: string[]; method: string; path: RegExp; feature: string; required_plan: string; download?: boolean }> = [
  { argv: ["screen", "takeover", "set", "scr_1", "--playlist-id", "pl_1"], method: "POST", path: /^\/api\/screens\/scr_1\/takeover$/, feature: "takeover", required_plan: "plus" },
  { argv: ["screen", "takeover", "set", "--tag", "Lobby", "--playlist-id", "pl_1"], method: "POST", path: /^\/api\/screens\/actions$/, feature: "takeover", required_plan: "plus" },
  { argv: ["screen", "live", "start", "scr_1"], method: "POST", path: /^\/api\/screens\/scr_1\/live$/, feature: "live_view", required_plan: "enterprise" },
  { argv: ["playback", "plays"], method: "GET", path: /^\/api\/playback\/plays$/, feature: "play_totals", required_plan: "plus" },
  { argv: ["playback", "totals"], method: "GET", path: /^\/api\/playback\/totals$/, feature: "play_totals", required_plan: "plus" },
  { argv: ["playback", "completeness"], method: "GET", path: /^\/api\/playback\/completeness$/, feature: "play_totals", required_plan: "plus" },
  { argv: ["playback", "list"], method: "GET", path: /^\/api\/playback$/, feature: "play_totals", required_plan: "plus" },
  { argv: ["screen", "health-history", "scr_1"], method: "GET", path: /^\/api\/screens\/scr_1\/health\/history$/, feature: "health_history", required_plan: "plus" },
  { argv: ["project", "health-trend"], method: "GET", path: /^\/api\/health\/trend$/, feature: "health_history", required_plan: "plus" },
  { argv: ["ads", "network", "create", "--name", "Main"], method: "POST", path: /^\/api\/advertising\/network$/, feature: "ad_network", required_plan: "plus" },
  { argv: ["ads", "slots", "create", "--name", "Lobby break", "--accepted-media", "image,video"], method: "POST", path: /^\/api\/advertising\/slots$/, feature: "ad_network", required_plan: "plus" },
  { argv: ["playback", "plays", "--format", "pdf"], method: "GET", path: /^\/api\/playback\/plays$/, feature: "log_exports", required_plan: "premium", download: true },
  { argv: ["alerts", "list", "--format", "pdf"], method: "GET", path: /^\/api\/alerts$/, feature: "log_exports", required_plan: "premium", download: true },
  { argv: ["screen", "health-history", "scr_1", "--format", "pdf"], method: "GET", path: /^\/api\/screens\/scr_1\/health\/history$/, feature: "log_exports", required_plan: "premium", download: true },
  { argv: ["triggers", "create", "--name", "Sirens", "--tag", "Lobby"], method: "POST", path: /^\/api\/triggers$/, feature: "cap_alerts", required_plan: "premium" },
  { argv: ["notifications", "create", "--pagerduty", "0123456789abcdef0123456789abcdef", "--conditions", "screen_offline"], method: "POST", path: /^\/api\/notifications$/, feature: "alert_paging", required_plan: "enterprise" },
];

for (const gated of GATED) {
  test(`${gated.argv.slice(0, 3).join(" ")} refused for ${gated.feature} names the plan and the capabilities command`, async () => {
    const refusal = { status: 402, headers: { "content-type": "application/problem+json" }, body: planProblem({ feature: gated.feature, required_plan: gated.required_plan, hint: SERVER_HINT }) };
    const transport = new FakeTransport();
    if (gated.download) transport.onDownload(gated.method, gated.path, () => ({ status: refusal.status, headers: refusal.headers, problem: refusal.body }));
    else transport.on(gated.method, gated.path, () => refusal);
    const result = await invoke(["--json", ...gated.argv], transport);
    assert.equal(result.code, ExitCode.Client, result.stdout);
    const error = JSON.parse(result.stdout).error;
    assert.equal(error.code, "feature_not_in_plan", result.stdout);
    assert.equal(error.feature, gated.feature);
    assert.equal(error.required_plan, gated.required_plan);
    assert.equal(error.next.command, "screenrig project capabilities");
    assert.match(error.hint, new RegExp(gated.required_plan === "plus" ? "Plus" : gated.required_plan === "premium" ? "Premium" : "Enterprise"));
  });
}

test("help distinguishes the minimum plan from actual access on the project and Player", async () => {
  for (const [command, pattern] of [
    ["project capabilities", /Check enabled for actual access.*Enterprise agreement/],
    ["app dev", /Real serial ports require an Enterprise agreement.*permission from the paired Player/],
    ["playlist create", /4 to 12 displays needs Enterprise\./],
    ["support submit", /human_available is true/],
  ] as const) {
    const result = await invoke(["help", ...command.split(" "), "--json"], new FakeTransport());
    assert.equal(result.code, ExitCode.Success, result.stderr);
    assert.match(JSON.parse(result.stdout).data.usage, pattern, command);
  }
});

test("project capabilities passes plan_features and limits through untouched in JSON", async () => {
  const transport = new FakeTransport().on("GET", "/api/project/capabilities", () => ({ status: 200, headers: NO_STORE, body: CAPABILITIES }));
  const result = await invoke(["--json", "project", "capabilities"], transport);
  assert.equal(result.code, ExitCode.Success, result.stdout);
  const data = JSON.parse(result.stdout).data;
  assert.deepEqual(data.plan_features, CAPABILITIES.plan_features);
  assert.deepEqual(data.limits, CAPABILITIES.limits);
  assert.equal(data.plan_id, "standard");
});

test("project capabilities shows the featuresets and which plan features are on and off", async () => {
  const transport = new FakeTransport().on("GET", "/api/project/capabilities", () => ({ status: 200, headers: NO_STORE, body: CAPABILITIES }));
  const result = await invoke(["--human", "project", "capabilities"], transport);
  assert.equal(result.code, ExitCode.Success, result.stderr);
  assert.match(result.stdout, /^plan_id: standard$/m);
  assert.match(result.stdout, /^featuresets: founding$/m);
  assert.match(result.stdout, /^plan_features_on: video_walls, reports, campaigns$/m);
  assert.match(result.stdout, /^plan_features_off: direct_campaigns \(premium\), sso \(premium\), audit_log \(premium\), tags \(premium\), scim \(enterprise\), change_control \(enterprise, enterprise_governance\)$/m);
  assert.match(result.stdout, /^limits: screens=none members=25 video_bytes=1000000000 event_retention_days=7$/m);
});

test("a limit of 0 reads as none, because the plan has no cap on it", async () => {
  const body = { ...CAPABILITIES, limits: { screens: 0, members: 0 } };
  const transport = new FakeTransport().on("GET", "/api/project/capabilities", () => ({ status: 200, headers: NO_STORE, body }));
  const result = await invoke(["--human", "project", "capabilities"], transport);
  assert.match(result.stdout, /^limits: screens=none members=none$/m);
});

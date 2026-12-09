import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { SDK_PROTOCOL_VERSION } from "./adapters/sdk-injection.js";
import { readConfigFile, writeConfigAtomic } from "./config.js";
import { run } from "./main.js";
import type { SignedRawPutRequest } from "./runtime.js";
import { testTemp } from "./test-temp.js";
import { FakeTransport, fakeSessionJwt, memoryBackend } from "./transport/fake.js";

async function appFixture(t: { after: (fn: () => Promise<void>) => void }) {
  const configDir = await testTemp("app-upload-");
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const fs = { mkdir, open, rename, rm, chmod, stat, homedir: () => configDir, settings: { XDG_CONFIG_HOME: configDir } };
  await writeConfigAtomic(path.join(configDir, "screenrig", "config.json"), {
    api_url: "https://api.screenrig.ai", token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret",
  }, fs);
  const appDir = path.join(configDir, "app");
  await mkdir(appDir);
  await writeFile(path.join(appDir, "index.html"), "<!doctype html><html><head></head><body>hello</body></html>");
  return { configDir, fs, appDir };
}

async function runApp(
  fixture: Awaited<ReturnType<typeof appFixture>>,
  argv: string[],
  transport: FakeTransport,
  puts: SignedRawPutRequest[],
  putStatus = 200,
  put?: () => Promise<{ status: number }>,
): Promise<{ code: number; envelope: Record<string, any> }> {
  let output = "";
  const stdout = new Writable({ write(chunk, _encoding, callback) { output += chunk; callback(); } });
  const stderr = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const code = await run({
    argv: ["--json", ...argv], settings: fixture.fs.settings, stdout, stderr, fs: fixture.fs, homedir: fixture.fs.homedir,
    cwd: () => fixture.configDir, transport,
    now: () => new Date("2026-09-10T00:00:00Z"), sleep: async () => undefined,
    signedRawPut: async (request) => { puts.push(request); return put ? put() : { status: putStatus }; },
  });
  return { code, envelope: JSON.parse(output) };
}

for (const action of ["upload", "update"] as const) {
  test(`app ${action} sends the archive straight to the object store: declare, signed PUT, commit`, async (t) => {
    const fixture = await appFixture(t);
    const argv = ["app", action, ...(action === "update" ? ["app_EXISTING", fixture.appDir, "--expect-rev", "7"] : [fixture.appDir, "--name", "Lobby board", "--context", "Test context."]), "--poll-ms", "1"];

    const transport = memoryBackend();
    const puts: SignedRawPutRequest[] = [];
    const direct = await runApp(fixture, argv, transport, puts);
    assert.equal(direct.code, 0, JSON.stringify(direct.envelope));

    // Declare, signed PUT, commit; the API never receives the archive.
    const writes = transport.calls.filter((call) => call.method === "POST").map((call) => call.path);
    const declarePath = action === "update" ? "/api/applications/app_EXISTING/uploads" : "/api/applications/uploads";
    assert.deepEqual(writes, [declarePath, "/api/applications/uploads/op_AAAAAAAAAAAAAAAAAAAAAAAA/commit"]);
    const declare = transport.calls.find((call) => call.path === declarePath)!;
    const data = direct.envelope.data;
    assert.deepEqual(declare.body, {
      ...(action === "upload" ? { name: "Lobby board", context: "Test context." } : {}),
      sha256: data.pack.sha256,
      compressed_bytes: (declare.body as { compressed_bytes: number }).compressed_bytes,
      expanded_bytes: (declare.body as { expanded_bytes: number }).expanded_bytes,
      file_count: data.pack.file_count,
      sdk_version: SDK_PROTOCOL_VERSION,
    });
    assert.equal(declare.headers?.["if-match"], action === "update" ? '"7"' : undefined);
    assert.ok(declare.headers?.["idempotency-key"], "the declaration is idempotent");
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.url, "https://storage.example.invalid/signed/application-upload");
    assert.deepEqual(puts[0]!.headers, { "content-type": "application/gzip", "content-length": String((declare.body as { compressed_bytes: number }).compressed_bytes) });
    const sent = puts[0]!.body as Uint8Array;
    assert.equal(sent.byteLength, (declare.body as { compressed_bytes: number }).compressed_bytes);
    assert.equal(createHash("sha256").update(sent).digest("hex"), data.pack.sha256);
    const commit = transport.calls.find((call) => call.path.endsWith("/commit"))!;
    assert.deepEqual(commit.body, { sha256: data.pack.sha256, compressed_bytes: sent.byteLength });
    assert.ok(commit.headers?.["idempotency-key"], "the commit is idempotent");

    // The envelope names the application, its release and the publish operation.
    assert.deepEqual(Object.keys(data).sort(), ["application", "operation", "pack"]);
    assert.deepEqual(data.application, {
      id: action === "update" ? "app_EXISTING" : "app_AAAAAAAAAAAAAAAAAAAAAAAA",
      release_id: action === "update" ? "rel_NEW" : "rel_AAAAAAAAAAAAAAAAAAAAAAAA",
      operation_id: "op_AAAAAAAAAAAAAAAAAAAAAAAA",
    });
    assert.equal(direct.envelope.operation_id, data.application.operation_id);
    assert.equal(data.operation.state, "succeeded");
  });
}

test("app upload declares its name and context in the JSON body, Unicode as typed, and never streams the archive", async (t) => {
  const fixture = await appFixture(t);
  for (const name of ["Lobby board", "Engineering — Fleet and usage lab", "東京 🖥️"]) {
    const transport = memoryBackend();
    const result = await runApp(fixture, ["app", "upload", fixture.appDir, "--name", ` ${name} `, "--context", "Café ☕ lobby.", "--no-wait"], transport, []);
    assert.equal(result.code, 0, JSON.stringify(result.envelope));
    const declare = transport.calls.find((call) => call.path === "/api/applications/uploads")!;
    assert.equal((declare.body as { name: string }).name, name);
    assert.equal((declare.body as { context: string }).context, "Café ☕ lobby.");
    assert.deepEqual(Object.keys(declare.headers ?? {}).filter((key) => key.startsWith("screenrig-")), []);
    assert.equal(transport.calls.some((call) => call.body instanceof Uint8Array), false, "the API never receives the archive");
    assert.equal(transport.calls.some((call) => call.path === "/api/applications" && call.method === "POST"), false);
  }
});

for (const explicit of [false, true]) {
  test(`app upload selects its project with a multi-project token (explicit: ${explicit})`, async (t) => {
    const fixture = await appFixture(t);
    const north = "prj_AAAAAAAAAAAAAAAAAAAAAAAA", south = "prj_BBBBBBBBBBBBBBBBBBBBBBBB";
    const token = fakeSessionJwt({ sub: "agent:agt_EXAMPLE", sid: "grt_UPLOAD", exp: 4102444800, scope: "identity", projects: {
      [north]: ["access:manage", "content", "project"], [south]: ["access:manage", "content", "project"],
    } });
    const configPath = path.join(fixture.configDir, "screenrig", "config.json");
    const context = (id: string, name: string) => ({
      project: { id, name, organization_id: "org_EXAMPLE", organization_name: "Cafes" },
      organization: { id: "org_EXAMPLE", name: "Cafes" },
    });
    await writeConfigAtomic(configPath, {
      api_url: "https://api.screenrig.ai", token, identity_token: token, project_id: north, project_name: "North",
      oauth: { issuer: "https://api.screenrig.ai", client_id: "screenrig-cli", identity: true,
        refresh_token: fakeSessionJwt({ sid: "grt_UPLOAD", exp: 4102444800 }) },
      organization_id: "org_EXAMPLE", organization_name: "Cafes",
      projects: { [south]: { project_name: "South", organization_id: "org_EXAMPLE", organization_name: "Cafes" } },
    }, fixture.fs);
    const backend = memoryBackend();
    const declarationPath = `/api/projects/${south}/applications/uploads`;
    const transport = new FakeTransport()
      .on("GET", "/api/projects", () => ({ status: 200, headers: {}, body: { projects: [context(north, "North"), context(south, "South")] } }))
      .on("POST", declarationPath, request => backend.request({ ...request, path: "/api/applications/uploads" }))
      .on("POST", "/api/applications/uploads", () => ({ status: 400, headers: {}, body: {
        status: 400, code: "project_required", detail: "Select a granted project.",
      } }));
    for (const method of ["GET", "POST"]) transport.on(method, /.*/, request => backend.request(request));
    if (!explicit) {
      const selected = await runApp(fixture, ["project", "use", south], transport, []);
      assert.equal(selected.code, 0, JSON.stringify(selected.envelope));
      assert.equal((await readConfigFile(configPath, fixture.fs))?.project_id, south);
    }
    const puts: SignedRawPutRequest[] = [];
    const result = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--name", "Cafe Menu",
      ...(explicit ? ["--project-id", south] : [])], transport, puts);
    assert.equal(result.code, 0, JSON.stringify(result.envelope));
    assert.equal(result.envelope.context.project.id, south);
    assert.equal(result.envelope.data.operation.state, "succeeded");
    assert.equal(puts.length, 1);
    assert.deepEqual(transport.calls.filter(call => call.method === "POST").map(call => call.path),
      [declarationPath, "/api/applications/uploads/op_AAAAAAAAAAAAAAAAAAAAAAAA/commit"]);
    const updated = await runApp(fixture, ["app", "update", "app_EXISTING", fixture.appDir, "--expect-rev", "7",
      ...(explicit ? ["--project-id", south] : [])], transport, []);
    assert.equal(updated.code, 0, JSON.stringify(updated.envelope));
    assert.deepEqual(transport.calls.filter(call => call.method === "POST").slice(-2).map(call => call.path),
      ["/api/applications/app_EXISTING/uploads", "/api/applications/uploads/op_AAAAAAAAAAAAAAAAAAAAAAAA/commit"]);
    assert.equal((await readConfigFile(configPath, fixture.fs))?.project_id, explicit ? north : south);
  });
}

/** The memory backend, with a commit that answers `commitStatus` until `failures` run out. */
function directOnly(failures: number, commitStatus: number, code: string): { transport: FakeTransport; commits: () => number } {
  const transport = new FakeTransport();
  const backend = memoryBackend();
  let commits = 0;
  transport.on("POST", /\/commit$/, (req) => {
    commits += 1;
    if (commits <= failures) {
      return { status: commitStatus, headers: { "content-type": "application/problem+json" }, body: { status: commitStatus, code, title: "Refused", detail: "Commit refused." } };
    }
    return backend.request(req);
  });
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) transport.on(method, /.*/, (req) => backend.request(req));
  return { transport, commits: () => commits };
}

test("app upload repeats a commit the server could not answer", async (t) => {
  const fixture = await appFixture(t);
  const recovered = directOnly(2, 500, "dependency_unavailable");
  const result = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], recovered.transport, []);
  assert.equal(result.code, 0, JSON.stringify(result.envelope));
  assert.equal(recovered.commits(), 3);
  assert.equal(result.envelope.data.application.release_id, "rel_AAAAAAAAAAAAAAAAAAAAAAAA");

  const unavailable = directOnly(10, 500, "dependency_unavailable");
  const failed = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], unavailable.transport, []);
  assert.notEqual(failed.code, 0);
  assert.equal(failed.envelope.error.code, "dependency_unavailable");
  assert.equal(unavailable.commits(), 4, "the commit is sent four times in all");

  const refused = directOnly(10, 400, "invalid_request");
  const rejected = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], refused.transport, []);
  assert.notEqual(rejected.code, 0);
  assert.equal(refused.commits(), 1, "a refusal is not repeated");
});

test("app upload does not commit when the signed PUT is refused", async (t) => {
  const fixture = await appFixture(t);
  const transport = memoryBackend();
  const puts: SignedRawPutRequest[] = [];
  const result = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], transport, puts, 403);
  assert.notEqual(result.code, 0);
  assert.equal(result.envelope.error.code, "transport_error");
  assert.match(result.envelope.error.detail, /Application package upload was refused by storage: HTTP 403/);
  assert.equal(puts.length, 1);
  assert.equal(transport.calls.some((call) => call.path.endsWith("/commit")), false);
});

test("app upload sends the package again after a dropped connection, and the same command resumes an upload it could not finish", async (t) => {
  const fixture = await appFixture(t);
  const reset = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));

  let calls = 0;
  const once = memoryBackend();
  const recovered = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], once, [], 200,
    () => (calls += 1) === 1 ? reset() : Promise.resolve({ status: 200 }));
  assert.equal(recovered.code, 0, JSON.stringify(recovered.envelope));
  assert.equal(calls, 2, "one dropped connection costs one more PUT, not the command");

  const transport = memoryBackend();
  const puts: SignedRawPutRequest[] = [];
  const failed = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], transport, puts, 200, reset);
  assert.equal(failed.code, 10, JSON.stringify(failed.envelope));
  assert.equal(puts.length, 4);
  assert.equal(failed.envelope.error.operation_id, "op_AAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(failed.envelope.error.detail, "Application package upload to storage was interrupted: the connection was closed (UND_ERR_SOCKET). It did not finish after 4 attempts.");
  assert.equal(failed.envelope.error.hint, "Run the same command again to upload it again.");
  assert.ok(failed.envelope.warnings.some((warning: { code: string }) => warning.code === "write_recovery_saved"));
  assert.equal(transport.calls.some((call) => call.path.endsWith("/cancel") || call.path.endsWith("/commit")), false);
  const declareKey = (path: string) => transport.calls.filter((call) => call.path === path).map((call) => call.headers?.["idempotency-key"]);

  const resumed = await runApp(fixture, ["app", "upload", "--context", "Test context.", fixture.appDir, "--no-wait"], transport, puts);
  assert.equal(resumed.code, 0, JSON.stringify(resumed.envelope));
  const keys = declareKey("/api/applications/uploads");
  assert.equal(keys.length, 2);
  assert.equal(keys[1], keys[0], "the rerun replays the saved declaration, which answers the same upload with a new URL");
});

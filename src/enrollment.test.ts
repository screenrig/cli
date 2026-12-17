import assert from "node:assert/strict";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ensureCredential } from "./enrollment.js";
import { readConfigFile, resolveConfig, writeConfigAtomic, type ConfigFs, type ResolvedConfig } from "./config.js";
import { testTemp } from "./test-temp.js";
import { CliError, makeProblem } from "./problems.js";
import { fakeSessionJwt } from "./transport/fake.js";

const REFRESH = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_refresh_secret";
const OAUTH = { refreshToken: REFRESH, identity: false };
const GRANT = { issuer: "https://api.screenrig.ai", client_id: "screenrig-cli", refresh_token: REFRESH, identity: false };

function fixture(home: string): { fs: ConfigFs; resolved: ResolvedConfig } {
  const fs = {
    mkdir,
    open,
    rename,
    rm,
    chmod,
    stat,
    homedir: () => home,
    settings: { XDG_CONFIG_HOME: home },
  };
  return {
    fs,
    resolved: {
      apiUrl: "https://api.screenrig.ai",
      configPath: path.join(home, "screenrig", "config.json"),
      source: { apiUrl: "default", token: "none" },
    },
  };
}

test("explicit enrollment atomically persists email, verifies, and completes outside the plugin", async () => {
  const home = await testTemp("enrollment-first-");
  const { fs, resolved } = fixture(home);
  let enrollments = 0;
  const result = await ensureCredential({
    resolved,
    runtime: { fs, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined },
    generateClientId: () => `cli_${"A".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-first-idempotency",
    enrollmentEmail: "Owner@example.com",
    verify: async (token, projectId) => {
      assert.equal(token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret");
      assert.equal(projectId, "prj_enrollment");
      assert.deepEqual(await readConfigFile(resolved.configPath, fs), {
        api_url: "https://api.screenrig.ai",
        token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret",
        oauth: GRANT,
        project_id: "prj_enrollment",
        project_name: "Lobby displays",
        enrollment: {
          client_id: `cli_${"A".repeat(43)}`,
          idempotency_key: "enroll-first-idempotency",
          credential_format: "oauth",
          email: "Owner@example.com",
        },
        updated_at: "2026-08-14T20:00:00.000Z",
      });
    },
    enroll: async (state) => {
      enrollments += 1;
      assert.deepEqual(state, {
        clientId: `cli_${"A".repeat(43)}`,
        idempotencyKey: "enroll-first-idempotency",
        credentialFormat: "oauth",
        email: "Owner@example.com",
      });
      assert.deepEqual(await readConfigFile(resolved.configPath, fs), {
        api_url: "https://api.screenrig.ai",
        enrollment: {
          client_id: `cli_${"A".repeat(43)}`,
          idempotency_key: "enroll-first-idempotency",
          credential_format: "oauth",
          email: "Owner@example.com",
        },
        updated_at: "2026-08-14T20:00:00.000Z",
      });
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret", projectId: "prj_enrollment", projectName: "Lobby displays", oauth: OAUTH };
    },
  });
  assert.equal(enrollments, 1);
  assert.equal(result.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret");
  assert.equal(result.source.token, "config");
  assert.equal(result.projectName, "Lobby displays");
  assert.deepEqual(await readConfigFile(resolved.configPath, fs), {
    api_url: "https://api.screenrig.ai",
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_enrollment_secret",
    oauth: GRANT,
    project_id: "prj_enrollment",
    project_name: "Lobby displays",
    updated_at: "2026-08-14T20:00:00.000Z",
  });
  await rm(home, { recursive: true, force: true });
});

test("existing credential bypasses enrollment and remains unchanged", async () => {
  const home = await testTemp("enrollment-existing-");
  const { fs, resolved } = fixture(home);
  const existing = { ...resolved, token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_existing_secret", source: { ...resolved.source, token: "config" as const } };
  const result = await ensureCredential({
    resolved: existing,
    runtime: { fs, now: () => new Date(), sleep: async () => undefined },
    enroll: async () => { throw new Error("enrollment must not run"); },
    verify: async () => { throw new Error("verification must not run"); },
  });
  assert.equal(result, existing);
  await rm(home, { recursive: true, force: true });
});

test("concurrent explicit enrollment calls perform one enrollment and share the credential", async () => {
  const home = await testTemp("enrollment-concurrent-");
  const { fs, resolved } = fixture(home);
  let enrollments = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runtime = {
    fs,
    now: () => new Date(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
  const enroll = async () => {
    enrollments += 1;
    await gate;
    return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_shared_secret", projectId: "prj_shared", oauth: OAUTH };
  };
  const generators = {
    generateClientId: () => `cli_${"B".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-shared-idempotency",
    enrollmentEmail: "owner@example.com",
  };
  const verify = async () => undefined;
  const first = ensureCredential({ resolved, runtime, enroll, verify, ...generators });
  while (enrollments === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  const second = ensureCredential({ resolved, runtime, enroll, verify, ...generators });
  release?.();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(enrollments, 1);
  assert.equal(one.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_shared_secret");
  assert.equal(two.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_shared_secret");
  await rm(home, { recursive: true, force: true });
});

test("an enrollment waiting for verification cannot be adopted by a different request", async t => {
  const home = await testTemp("enrollment-other-request-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const { fs } = fixture(home);
  // Both invocations resolve an empty config before either takes the lock.
  const resolved = await resolveConfig({ flags: {}, fs });
  const runtime = { fs, now: () => new Date(), sleep: async () => undefined };
  const request = { resolved, runtime, enrollmentEmail: "owner@example.com", enrollmentOrganization: "One" };
  await assert.rejects(ensureCredential({
    ...request,
    enroll: async () => ({ token: fakeSessionJwt({ sid: "one", prj: "prj_one", exp: 4102444800 }), projectId: "prj_one", oauth: OAUTH }),
    verify: async () => { throw new Error("verification interrupted"); },
  }), /verification interrupted/);
  const first = await readConfigFile(resolved.configPath, fs);
  for (const change of [
    { enrollmentEmail: "other@example.com" },
    { enrollmentOrganization: "Two" },
    { enrollmentIntent: "advertising" as const },
  ]) {
    await assert.rejects(ensureCredential({
      ...request, ...change,
      enroll: async () => assert.fail("must not enroll again"),
      verify: async () => assert.fail("must not use another enrollment's credential"),
    }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error");
    assert.deepEqual(await readConfigFile(resolved.configPath, fs), first);
  }
});

test("a later refusal preserves the exact recovery request after a lost enrollment response", async t => {
  const home = await testTemp("enrollment-refused-retry-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const { fs, resolved } = fixture(home);
  const runtime = { fs, now: () => new Date(), sleep: async () => undefined };
  const verify = async () => undefined;
  await assert.rejects(ensureCredential({
    resolved, runtime, verify, enrollmentAgentIdClaim: `agid_${"F".repeat(43)}`, enrollmentOrganization: "One",
    enroll: async () => { throw new Error("lost response"); },
  }), /lost response/);
  const pending = (await readConfigFile(resolved.configPath, fs))!.enrollment!;
  const retry = await resolveConfig({ flags: {}, fs });
  const refused = new CliError(makeProblem("feature_unavailable", "Feature unavailable", 404, "Unavailable"));
  await assert.rejects(ensureCredential({
    resolved: retry, runtime, verify,
    enroll: async () => { throw refused; },
  }), refused);
  assert.deepEqual((await readConfigFile(resolved.configPath, fs))?.enrollment, pending);
  await ensureCredential({
    resolved: retry, runtime, verify,
    enroll: async state => {
      assert.equal(state.clientId, pending.client_id);
      assert.equal(state.idempotencyKey, pending.idempotency_key);
      assert.equal(state.agentidClaim, pending.agentid_claim);
      return { token: fakeSessionJwt({ sid: "one", exp: 4102444800 }), oauth: OAUTH };
    },
  });
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment, undefined);
});

test("ambiguous enrollment retries reuse the persisted client, contact email, and idempotency state", async () => {
  const home = await testTemp("enrollment-retry-");
  const { fs, resolved } = fixture(home);
  const seen: Array<{ clientId: string; idempotencyKey: string; email?: string; projectName?: string }> = [];
  const runtime = { fs, now: () => new Date(), sleep: async () => undefined };
  const generators = {
    generateClientId: () => `cli_${"C".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-retry-idempotency",
  };
  await assert.rejects(
    ensureCredential({
      resolved,
      runtime,
      ...generators,
      enrollmentEmail: "owner@example.com",
      verify: async () => undefined,
      enroll: async (state) => {
        seen.push(state);
        throw new Error("ambiguous transport failure");
      },
    }),
    /ambiguous transport failure/,
  );
  const pending = await readConfigFile(resolved.configPath, fs);
  assert.deepEqual(pending?.enrollment, {
    client_id: `cli_${"C".repeat(43)}`,
    idempotency_key: "enroll-retry-idempotency",
    credential_format: "oauth",
    email: "owner@example.com",
  });
  const result = await ensureCredential({
    resolved,
    runtime,
    generateClientId: () => { throw new Error("must reuse client id"); },
    generateIdempotencyKey: () => { throw new Error("must reuse idempotency key"); },
    enroll: async (state) => {
      seen.push(state);
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_replayed_secret", projectId: "prj_replayed", oauth: OAUTH };
    },
    verify: async () => undefined,
  });
  assert.equal(result.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_replayed_secret");
  assert.deepEqual(seen[0], seen[1]);
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment, undefined);
  await rm(home, { recursive: true, force: true });
});

test("verification never adopts a replacement login or project even after pending enrollment was cleared", async () => {
  for (const replacement of [{ sid: "other", prj: "prj_first" }, { sid: "same", prj: "prj_other" }]) {
    const home = await testTemp("enrollment-replaced-");
    const { fs, resolved } = fixture(home);
    const current = { api_url: resolved.apiUrl, project_id: replacement.prj, token: fakeSessionJwt({ ...replacement, exp: 4102444800 }) };
    try {
      await assert.rejects(ensureCredential({
        resolved, runtime: { fs, now: () => new Date(), sleep: async () => undefined },
        enrollmentEmail: "owner@example.com",
        enroll: async () => ({ token: fakeSessionJwt({ sid: "same", prj: "prj_first", exp: 4102444800 }), projectId: "prj_first", oauth: OAUTH }),
        verify: async () => { await writeConfigAtomic(resolved.configPath, current, fs); },
      }), /Enrollment state changed/);
      assert.deepEqual(await readConfigFile(resolved.configPath, fs), current);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("verification failure preserves the permanent token and exact enrollment retry state", async () => {
  const home = await testTemp("enrollment-verify-retry-");
  const { fs, resolved } = fixture(home);
  const runtime = { fs, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined };
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    generateClientId: () => `cli_${"D".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-verify-retry",
    enrollmentEmail: "owner@example.com",
    enroll: async () => ({ token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_verify_secret", projectId: "prj_verify", oauth: OAUTH }),
    verify: async () => { throw new Error("verification temporarily unavailable"); },
  }), /verification temporarily unavailable/);
  assert.deepEqual(await readConfigFile(resolved.configPath, fs), {
    api_url: "https://api.screenrig.ai",
    token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_verify_secret",
    oauth: GRANT,
    project_id: "prj_verify",
    enrollment: {
      client_id: `cli_${"D".repeat(43)}`,
      idempotency_key: "enroll-verify-retry",
      credential_format: "oauth",
      email: "owner@example.com",
    },
    updated_at: "2026-08-14T20:00:00.000Z",
  });

  let verifications = 0;
  const persisted = await resolveConfig({ flags: {}, fs });
  const second = await ensureCredential({
    resolved: persisted,
    runtime,
    enroll: async () => { throw new Error("must not enroll twice"); },
    verify: async (token, projectId) => {
      verifications += 1;
      assert.equal(token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_verify_secret");
      assert.equal(projectId, "prj_verify");
    },
  });
  assert.equal(second.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_verify_secret");
  assert.equal(verifications, 1);
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment, undefined);
  await rm(home, { recursive: true, force: true });
});

test("AgentID claim enrollment persists the claim, verifies, and completes", async () => {
  const home = await testTemp("enrollment-agentid-");
  const { fs, resolved } = fixture(home);
  const claim = `agid_${"K".repeat(43)}`;
  const seen: Array<{ clientId: string; idempotencyKey: string; email?: string; agentidClaim?: string }> = [];
  const result = await ensureCredential({
    resolved,
    runtime: { fs, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined },
    generateClientId: () => `cli_${"K".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-agentid-idempotency",
    enrollmentAgentIdClaim: claim,
    verify: async (token, projectId) => {
      assert.equal(token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_agentid_secret");
      assert.equal(projectId, "prj_agentid");
      assert.deepEqual((await readConfigFile(resolved.configPath, fs))?.enrollment, {
        client_id: `cli_${"K".repeat(43)}`,
        idempotency_key: "enroll-agentid-idempotency",
        credential_format: "oauth",
        agentid_claim: claim,
      });
    },
    enroll: async (state) => {
      seen.push(state);
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_agentid_secret", projectId: "prj_agentid", oauth: OAUTH };
    },
  });
  assert.deepEqual(seen, [{
    clientId: `cli_${"K".repeat(43)}`,
    idempotencyKey: "enroll-agentid-idempotency",
    credentialFormat: "oauth",
    agentidClaim: claim,
  }]);
  assert.equal(result.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_agentid_secret");
  assert.equal(result.source.token, "config");
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment, undefined);
  await rm(home, { recursive: true, force: true });
});

test("a pending AgentID claim enrollment rejects a different claim or an email switch, then redeems the bound claim in the oauth format", async () => {
  const home = await testTemp("enrollment-agentid-bound-");
  const { fs, resolved } = fixture(home);
  const claim = `agid_${"L".repeat(43)}`;
  await writeConfigAtomic(resolved.configPath, {
    api_url: resolved.apiUrl,
    enrollment: {
      client_id: `cli_${"L".repeat(43)}`,
      idempotency_key: "enroll-agentid-bound",
      agentid_claim: claim,
    },
  }, fs);
  const runtime = { fs, now: () => new Date(), sleep: async () => undefined };
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    enrollmentAgentIdClaim: `agid_${"M".repeat(43)}`,
    enroll: async () => { throw new Error("must reject before sending another enrollment"); },
    verify: async () => undefined,
  }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error");
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    enrollmentEmail: "owner@example.com",
    enroll: async () => { throw new Error("must reject before switching credential source"); },
    verify: async () => undefined,
  }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error");
  assert.deepEqual((await readConfigFile(resolved.configPath, fs))?.enrollment,
    { client_id: `cli_${"L".repeat(43)}`, idempotency_key: "enroll-agentid-bound", agentid_claim: claim });

  // This pending enrollment never asked for the oauth format, so it starts again under a new key.
  const seen: Array<{ agentidClaim?: string; email?: string }> = [];
  const resumed = await ensureCredential({
    resolved,
    runtime,
    generateClientId: () => `cli_${"N".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-agentid-oauth",
    enroll: async (state) => {
      seen.push(state);
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_agentid_resume", projectId: "prj_agentid_resume", oauth: OAUTH };
    },
    verify: async () => undefined,
  });
  assert.equal(resumed.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_agentid_resume");
  assert.deepEqual(seen, [{ clientId: `cli_${"N".repeat(43)}`, idempotencyKey: "enroll-agentid-oauth", credentialFormat: "oauth", agentidClaim: claim }]);
  await rm(home, { recursive: true, force: true });
});

test("a website setup code is persisted with the pending enrollment, sent in the request state, and cleared on completion", async () => {
  const home = await testTemp("enrollment-setup-code-");
  const { fs, resolved } = fixture(home);
  const seen: Array<{ idempotencyKey: string; email?: string; setupCode?: string }> = [];
  const result = await ensureCredential({
    resolved,
    runtime: { fs, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined },
    generateClientId: () => `cli_${"P".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-setup-code",
    enrollmentEmail: "owner@example.com",
    enrollmentSetupCode: "K7QX-2MPD",
    verify: async (_token, projectId) => {
      assert.equal(projectId, "prj_setup_code");
      assert.deepEqual((await readConfigFile(resolved.configPath, fs))?.enrollment, {
        client_id: `cli_${"P".repeat(43)}`,
        idempotency_key: "enroll-setup-code",
        credential_format: "oauth",
        email: "owner@example.com",
        setup_code: "K7QX-2MPD",
      });
    },
    enroll: async (state) => {
      seen.push(state);
      assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment?.setup_code, "K7QX-2MPD");
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_setup_code_secret", projectId: "prj_setup_code", oauth: OAUTH };
    },
  });
  assert.deepEqual(seen, [{
    clientId: `cli_${"P".repeat(43)}`,
    idempotencyKey: "enroll-setup-code",
    credentialFormat: "oauth",
    email: "owner@example.com",
    setupCode: "K7QX-2MPD",
  }]);
  assert.equal(result.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_setup_code_secret");
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment, undefined);
  assert.equal(JSON.stringify(await readConfigFile(resolved.configPath, fs)).includes("K7QX-2MPD"), false);
  await rm(home, { recursive: true, force: true });
});

test("an ambiguous retry replays the saved setup code, and a pending enrollment refuses a changed or added one", async () => {
  const home = await testTemp("enrollment-setup-code-retry-");
  const { fs, resolved } = fixture(home);
  const runtime = { fs, now: () => new Date(), sleep: async () => undefined };
  const seen: Array<{ clientId: string; idempotencyKey: string; setupCode?: string; agentidClaim?: string }> = [];
  const claim = `agid_${"Q".repeat(43)}`;
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    generateClientId: () => `cli_${"Q".repeat(43)}`,
    generateIdempotencyKey: () => "enroll-setup-code-retry",
    enrollmentAgentIdClaim: claim,
    enrollmentSetupCode: "K7QX-2MPD",
    verify: async () => undefined,
    enroll: async (state) => {
      seen.push(state);
      throw new Error("ambiguous transport failure");
    },
  }), /ambiguous transport failure/);
  const pending = (await readConfigFile(resolved.configPath, fs))?.enrollment;
  assert.deepEqual(pending, {
    client_id: `cli_${"Q".repeat(43)}`,
    idempotency_key: "enroll-setup-code-retry",
    credential_format: "oauth",
    agentid_claim: claim,
    setup_code: "K7QX-2MPD",
  });
  // A different code would change the request behind the same idempotency key.
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    enrollmentSetupCode: "ABCD-EFGH",
    enroll: async () => { throw new Error("must reject before sending another enrollment"); },
    verify: async () => undefined,
  }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error" && /different setup code/.test(error.problem.detail ?? ""));
  assert.deepEqual((await readConfigFile(resolved.configPath, fs))?.enrollment, pending);
  // The same code resumes, with or without being repeated.
  for (const repeated of [{ enrollmentSetupCode: "K7QX-2MPD" }, {}]) {
    const resumed = await ensureCredential({
      resolved,
      runtime,
      ...repeated,
      generateClientId: () => { throw new Error("must reuse client id"); },
      generateIdempotencyKey: () => { throw new Error("must reuse idempotency key"); },
      enroll: async (state) => {
        seen.push(state);
        return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_setup_retry_secret", projectId: "prj_setup_retry", oauth: OAUTH };
      },
      verify: async () => undefined,
    });
    assert.equal(resumed.token, "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_setup_retry_secret");
    assert.deepEqual(seen.at(-1), seen[0]);
    // Put the pending enrollment back for the next pass.
    await writeConfigAtomic(resolved.configPath, { api_url: resolved.apiUrl, enrollment: pending }, fs);
  }
  assert.equal(seen.length, 3);

  // A pending enrollment that started without a code does not take one later.
  await writeConfigAtomic(resolved.configPath, {
    api_url: resolved.apiUrl,
    enrollment: { client_id: `cli_${"R".repeat(43)}`, idempotency_key: "enroll-no-setup-code", credential_format: "oauth", email: "owner@example.com" },
  }, fs);
  await assert.rejects(ensureCredential({
    resolved,
    runtime,
    enrollmentSetupCode: "K7QX-2MPD",
    enroll: async () => { throw new Error("must reject before sending another enrollment"); },
    verify: async () => undefined,
  }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error" && /without a setup code/.test(error.problem.detail ?? ""));
  assert.equal((await readConfigFile(resolved.configPath, fs))?.enrollment?.setup_code, undefined);
  await rm(home, { recursive: true, force: true });
});

test("enrollment without a contact email or an AgentID claim is refused", async () => {
  const home = await testTemp("enrollment-no-source-");
  const { fs, resolved } = fixture(home);
  await assert.rejects(ensureCredential({
    resolved,
    runtime: { fs, now: () => new Date(), sleep: async () => undefined },
    enroll: async () => { throw new Error("enrollment must not run"); },
    verify: async () => undefined,
  }), (error: unknown) => error instanceof CliError && error.problem.code === "config_error");
  await rm(home, { recursive: true, force: true });
});

test("a pending enrollment saved with a project name by an earlier CLI resumes with it", async () => {
  const home = await testTemp("enrollment-saved-project-name-");
  const { fs, resolved } = fixture(home);
  await writeConfigAtomic(resolved.configPath, {
    api_url: resolved.apiUrl,
    enrollment: { client_id: `cli_${"P".repeat(43)}`, idempotency_key: "enroll-saved-name", credential_format: "oauth", email: "owner@example.com", organization: "Acme", project_name: "Lobby displays" },
  }, fs);
  let sent: { projectName?: string } | undefined;
  await ensureCredential({
    resolved,
    runtime: { fs, now: () => new Date("2026-08-14T20:00:00.000Z"), sleep: async () => undefined },
    enroll: async (state) => {
      sent = state;
      return { token: "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_saved_name_secret", projectId: "prj_saved_name", oauth: OAUTH };
    },
    verify: async () => undefined,
  });
  assert.equal(sent?.projectName, "Lobby displays");
  await rm(home, { recursive: true, force: true });
});

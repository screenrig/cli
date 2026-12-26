import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClient, privateBodies } from "./client.js";
import { ExitCode } from "./exit-codes.js";
import { createMemoryLogger } from "./log/logger.js";
import { CliError, networkError, timeoutError, withDefaultHint } from "./problems.js";
import { FakeTransport, fakeSessionJwt } from "./transport/fake.js";

const operation = (state: string) => ({ id: "op_test", state });

test("concurrent requests retry with the renewed token, including a late download refusal", async () => {
  const old = fakeSessionJwt({ sid: "session", exp: 1 });
  const fresh = fakeSessionJwt({ sid: "session", exp: 2 });
  const refusal = { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' }, body: undefined };
  let firstRetry!: () => void;
  const retried = new Promise<void>(resolve => { firstRetry = resolve; });
  const transport = new FakeTransport()
    .on("POST", "/api/items", req => {
      if (req.headers?.authorization !== "Bearer " + fresh) return refusal;
      firstRetry();
      return { status: 200, headers: {}, body: { ok: true } };
    })
    .onDownload("GET", "/api/report", async req => {
      if (req.headers?.authorization === "Bearer " + fresh) return { status: 200, headers: {} };
      await retried;
      return refusal;
    });
  const client = new ApiClient({ transport, token: old, auth: {
    async renewRejected(sent, invalid) {
      assert.ok(sent === old, "the refusal belongs to the credential used for the initial request");
      assert.equal(invalid, true);
      await new Promise<void>(resolve => setImmediate(resolve));
      return fresh;
    },
  } });
  const answers = await Promise.all([
    client.call({ method: "POST", path: "/api/items", idempotent: true, idempotencyKey: "first-upload" }),
    client.call({ method: "POST", path: "/api/items", idempotent: true, idempotencyKey: "second-upload" }),
    client.download({ method: "GET", path: "/api/report" }),
  ]);
  assert.deepEqual(answers.map(answer => answer.status), [200, 200, 200]);
  assert.equal(transport.calls.length, 6);
  assert.equal(new Set(transport.calls.map(call => call.headers?.["x-request-id"])).size, 6);
  assert.deepEqual(transport.calls.filter(call => call.method === "POST").map(call => call.headers?.["idempotency-key"]).sort(), ["first-upload", "first-upload", "second-upload", "second-upload"]);
});

test("operation polling bounds each request and sleep by the remaining deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const budgets: (number | undefined)[] = [];
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", (request) => {
    budgets.push(request.timeout_ms);
    if (budgets.length === 1) t.mock.timers.tick(2);
    return { status: 200, headers: {}, body: operation(budgets.length === 1 ? "queued" : "succeeded") };
  });
  const client = new ApiClient({ transport });
  const sleeps: number[] = [];
  const result = await client.waitForOperation("op_test", {
    timeoutMs: 5, pollMs: 1,
    sleep: async (ms) => { sleeps.push(ms); t.mock.timers.tick(ms); },
  });
  assert.equal(result.state, "succeeded");
  assert.deepEqual(budgets, [5, 2]);
  assert.deepEqual(sleeps, [1]);
});

test("operation polling never sleeps or starts another request past its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", () => ({
    status: 200, headers: {}, body: operation("queued"),
  }));
  const client = new ApiClient({ transport });
  const sleeps: number[] = [];
  await assert.rejects(client.waitForOperation("op_test", {
    timeoutMs: 5, pollMs: 60_000,
    sleep: async (ms) => { sleeps.push(ms); t.mock.timers.tick(ms); },
  }), (error: unknown) => error instanceof CliError && error.problem.code === "timeout");
  assert.deepEqual(sleeps, [5]);
  assert.equal(transport.calls.length, 1);
});

test("an operation response arriving after the deadline does not report success", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", () => {
    t.mock.timers.tick(6);
    return { status: 200, headers: {}, body: operation("succeeded") };
  });
  const client = new ApiClient({ transport });
  await assert.rejects(client.waitForOperation("op_test", {
    timeoutMs: 5, pollMs: 1, sleep: async () => { throw new Error("unexpected sleep"); },
  }), (error: unknown) => error instanceof CliError && error.problem.code === "timeout");
});

const problemOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CliError, String(error));
    return error.problem;
  }
  assert.fail("expected a CliError");
};

test("failed upload operations preserve the server's client-error status and detail", async () => {
  const detail = "The staged media object did not match its declared size, checksum, or type.";
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", () => ({
    status: 200, headers: {}, body: { ...operation("failed"), error: { code: "invalid_request", status: 400, detail } },
  }));
  const problem = await problemOf(new ApiClient({ transport }).waitForOperation("op_test", {
    timeoutMs: 1000, pollMs: 1, sleep: async () => { assert.fail("terminal operation must not poll again"); },
  }));
  assert.equal(problem.status, 400);
  assert.equal(problem.code, "invalid_request");
  assert.equal(problem.detail, detail);
  assert.equal(problem.operation_id, "op_test");
});

/** The problem a failed operation of `kind` reports for `error`, with the hint the output adds when it has none. */
async function failedOperation(kind: string, error: Record<string, unknown>) {
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", () => ({
    status: 200, headers: {}, body: { ...operation("failed"), kind, error },
  }));
  try {
    await new ApiClient({ transport }).waitForOperation("op_test", { timeoutMs: 1000, pollMs: 1, sleep: async () => assert.fail("a failed operation is not polled again") });
  } catch (caught) {
    assert.ok(caught instanceof CliError);
    assert.equal(caught.exitCode, ExitCode.OperationFailed);
    return withDefaultHint(caught.problem);
  }
  assert.fail("expected the failed operation to throw");
}

test("a failed upload whose bytes were refused is a client error with a re-upload hint, never wait and retry", async () => {
  // The operation reports the refusal with or without a status.
  for (const error of [
    { code: "invalid_request", detail: "The uploaded bytes are not the declared content_type." },
    { code: "invalid_request", status: 400, detail: "The uploaded bytes are not the declared content_type." },
  ]) {
    const refused = await failedOperation("media.upload", error);
    assert.equal(refused.status, 400);
    assert.equal(refused.code, "invalid_request");
    assert.match(refused.hint ?? "", /nothing was stored/);
    assert.equal(refused.operation_id, "op_test");
    assert.equal(refused.hint, "This upload is over and nothing was stored, so waiting cannot help. Fix the file if detail says what is wrong with it, then run the upload again.");
    assert.doesNotMatch(refused.hint ?? "", /Wait a minute|retry the same command/);
  }
});

test("a failed operation that met an outage keeps its retry guidance", async () => {
  const outage = await failedOperation("media.upload", { code: "dependency_unavailable", detail: "The object store could not be reached." });
  assert.equal(outage.status, 500);
  assert.equal(outage.code, "dependency_unavailable");
  assert.match(outage.hint ?? "", /Wait a minute and retry the same command/);
  // invalid_request on an operation that is not an upload keeps the general refusal hint.
  const generate = await failedOperation("media.generate", { code: "invalid_request", detail: "The prompt was refused." });
  assert.equal(generate.status, 400);
  assert.doesNotMatch(generate.hint ?? "", /upload/);
});

test("an empty 2xx where JSON is expected is unexpected_response, not success", async () => {
  const transport = new FakeTransport()
    .on("GET", "/api/screens", () => ({ status: 200, headers: { "x-request-id": "req_emptyread" }, body: undefined, rawText: "" }))
    .on("PATCH", "/api/screens/scr_1", () => ({ status: 200, headers: {}, body: "<html>proxy</html>", rawText: "<html>proxy</html>" }))
    .on("DELETE", "/api/screens/scr_1", () => ({ status: 204, headers: {}, body: undefined }))
    .on("HEAD", "/api/media/med_1/content", () => ({ status: 200, headers: {}, body: undefined }));
  const client = new ApiClient({ transport });
  const read = await problemOf(client.call({ method: "GET", path: "/api/screens" }));
  assert.equal(read.code, "unexpected_response");
  assert.equal(read.request_id, "req_emptyread");
  assert.match(read.detail, /GET \/api\/screens answered HTTP 200 with an empty body/);
  assert.match(read.hint ?? "", /Run the same command again/);
  const write = await problemOf(client.call({ method: "PATCH", path: "/api/screens/scr_1", body: {} }));
  assert.match(write.detail, /not JSON: <html>proxy<\/html>/);
  assert.match(write.hint ?? "", /unknown whether the change happened/);
  // 204 and HEAD legitimately carry no body.
  assert.equal((await client.call({ method: "DELETE", path: "/api/screens/scr_1" })).status, 204);
  assert.equal((await client.call({ method: "HEAD", path: "/api/media/med_1/content" })).status, 200);
});

test("a non-problem error body reaches the caller with status, request_id, and an excerpt", async () => {
  const transport = new FakeTransport()
    .on("GET", "/api/project", () => ({ status: 502, headers: { "x-request-id": "req_gateway" }, body: "<html><h1>502 Bad Gateway</h1></html>" }))
    .on("GET", "/api/screens", () => ({ status: 403, headers: {}, body: undefined }));
  const client = new ApiClient({ transport });
  const gateway = await problemOf(client.call({ method: "GET", path: "/api/project" }));
  assert.equal(gateway.status, 502);
  assert.equal(gateway.request_id, "req_gateway");
  assert.match(gateway.detail, /502 Bad Gateway/);
  assert.match(gateway.hint ?? "", /proxy/);
  const empty = await problemOf(client.call({ method: "GET", path: "/api/screens" }));
  assert.equal(empty.detail, "HTTP 403 answered with an empty body.");
  assert.ok(empty.hint);
});

test("transport failures say whether rerunning is safe", async () => {
  const transport = new FakeTransport()
    .on("GET", "/api/project", () => { throw networkError("getaddrinfo ENOTFOUND api.example.test"); })
    .on("PATCH", "/api/project", () => { throw timeoutError("API request timed out"); });
  const client = new ApiClient({ transport });
  const read = await problemOf(client.call({ method: "GET", path: "/api/project" }));
  assert.equal(read.code, "transport_error");
  assert.match(read.hint ?? "", /safe to run the same command again/);
  assert.equal(read.next?.command, "screenrig doctor");
  const write = await problemOf(client.call({ method: "PATCH", path: "/api/project", idempotent: true, body: { name: "x" } }));
  assert.equal(write.code, "timeout");
  assert.match(write.hint ?? "", /may already have happened/);
});

test("an operation wait timeout says the operation keeps running and how to resume", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const transport = new FakeTransport().on("GET", "/api/operations/op_test", () => ({
    status: 200, headers: {}, body: operation("running"),
  }));
  const client = new ApiClient({ transport });
  const problem = await problemOf(client.waitForOperation("op_test", {
    timeoutMs: 5, pollMs: 60_000,
    sleep: async (ms) => { t.mock.timers.tick(ms); },
  }));
  assert.equal(problem.operation_id, "op_test");
  assert.match(problem.hint ?? "", /keeps running/);
  assert.deepEqual(problem.next?.argv, ["operations", "wait", "op_test"]);
});

test("a server hint, next.argv, errors, and current_revision survive the client", async () => {
  const transport = new FakeTransport().on("PUT", "/api/playlists/pl_1", () => ({
    status: 412,
    headers: { "content-type": "application/problem+json", "x-request-id": "req_rev" },
    body: {
      type: "https://screenrig.ai/problems/revision-conflict", title: "Revision conflict", status: 412,
      detail: "Playlist changed.", code: "revision_conflict", request_id: "req_rev", current_revision: 8,
      hint: "Show the playlist again and retry with revision 8.",
      errors: [{ field: "revision", code: "stale", detail: "is 7, current is 8" }],
      next: { command: "screenrig playlist show pl_1 --editable", reason: "Read revision 8.", argv: ["playlist", "show", "pl_1", "--editable"] },
    },
  }));
  const client = new ApiClient({ transport });
  const problem = await problemOf(client.call({ method: "PUT", path: "/api/playlists/pl_1", idempotent: true, body: {} }));
  assert.equal(problem.hint, "Show the playlist again and retry with revision 8.");
  assert.equal(problem.current_revision, 8);
  assert.equal(problem.request_id, "req_rev");
  assert.deepEqual(problem.next?.argv, ["playlist", "show", "pl_1", "--editable"]);
  assert.deepEqual(problem.errors, [{ field: "revision", code: "stale", detail: "is 7, current is 8" }]);
});

test("the backend problem document's errors[0] reaches the caller as the problem", async () => {
  const transport = new FakeTransport().on("DELETE", "/api/media/med_1", () => ({
    status: 409,
    headers: { "content-type": "application/problem+json", "x-request-id": "req_media" },
    body: {
      action: "retry_backoff",
      errors: [{
        status: 409, code: "resource_conflict", type: "https://screenrig.ai/problems/resource-conflict",
        title: "Resource state conflicts with the request",
        detail: "The media item is still used by content a screen is showing.",
        hint: "Remove it from the playlists those screens use, or assign them other playlists, then delete it again.",
      }],
      instance: "urn:screenrig:request:req_media", request_id: "req_media", server_time: "2026-10-05T17:00:00Z",
    },
  }));
  const client = new ApiClient({ transport });
  const error = await client.call({ method: "DELETE", path: "/api/media/med_1", idempotent: true }).then(
    () => assert.fail("expected a CliError"),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof CliError);
  assert.equal(error.exitCode, ExitCode.Conflict);
  assert.equal(error.problem.code, "resource_conflict");
  assert.equal(error.problem.status, 409);
  assert.equal(error.problem.detail, "The media item is still used by content a screen is showing.");
  assert.match(error.problem.hint ?? "", /Remove it from the playlists/);
  assert.equal(error.problem.request_id, "req_media");
});

test("every HTTP request gets its own X-Request-ID and --request-id goes on the first only", async () => {
  const transport = new FakeTransport()
    .on("GET", "/api/project", (req) => ({ status: 200, headers: { "x-request-id": req.headers?.["x-request-id"] ?? "" }, body: {} }))
    .on("GET", "/api/screens", (req) => ({ status: 500, headers: { "x-request-id": req.headers?.["x-request-id"] ?? "" }, body: { code: "internal_error" } }));
  const requested = "req_CALLERCORRELATION01";
  const client = new ApiClient({ transport, requestId: requested });
  await client.call({ method: "GET", path: "/api/project" });
  await client.call({ method: "GET", path: "/api/project" });
  const failed = await problemOf(client.call({ method: "GET", path: "/api/screens" }));
  const sent = transport.calls.map((call) => call.headers?.["x-request-id"]);
  assert.equal(sent[0], requested);
  assert.equal(new Set(sent).size, 3);
  for (const id of sent) assert.match(id ?? "", /^req_[A-Za-z0-9_-]{16,64}$/);
  assert.equal(failed.request_id, sent[2]);
  assert.equal(client.requestId, sent[2]);
  assert.equal(client.invocationId, requested);

  const plain = new ApiClient({ transport });
  await plain.call({ method: "GET", path: "/api/project" });
  await plain.call({ method: "GET", path: "/api/project" });
  const [a, b] = transport.calls.slice(3).map((call) => call.headers?.["x-request-id"]);
  assert.notEqual(a, b);
  assert.notEqual(plain.invocationId, a);
});

test("--request-id is limited to what the API accepts", () => {
  assert.doesNotThrow(() => new ApiClient({ transport: new FakeTransport(), requestId: `req_${"a".repeat(64)}` }));
  for (const bad of [`req_${"a".repeat(65)}`, `req_${"a".repeat(15)}`, "req_has.a.dot.aaaaaaaaaaa", "abc_aaaaaaaaaaaaaaaaaaaa"]) {
    assert.throws(() => new ApiClient({ transport: new FakeTransport(), requestId: bad }), (error: unknown) => error instanceof CliError && error.problem.code === "usage_error", bad);
  }
});

test("only an active operation logger walks HTTP bodies for summaries", async () => {
  const { logger, events } = createMemoryLogger();
  const secret = `srac_${"L".repeat(43)}`;
  for (const active of [false, true]) {
    let requestReads = 0, responseReads = 0;
    const body = { get name() { requestReads++; return `Lobby ${secret}`; } };
    const result = { items: [{ get name() { responseReads++; return `Display ${secret}`; } }] };
    const transport = new FakeTransport()
      .on("POST", "/api/screens", () => ({ status: 201, headers: {}, body: result }))
      .on("GET", "/api/screens", () => ({
        status: 429, headers: { "retry-after": "19" },
        body: { code: "rate_limited", status: 429, title: "Too many requests", detail: `Slow down ${secret}` },
      }));
    const client = new ApiClient({ transport, logger: active ? logger : undefined });
    const response = await client.call({ method: "POST", path: "/api/screens", body });
    assert.equal(transport.calls[0]?.body, body);
    assert.equal(response.body, result);
    assert.equal(requestReads > 0, active);
    assert.equal(responseReads > 0, active);
    const problem = await problemOf(client.call({ method: "GET", path: "/api/screens" }));
    assert.equal(problem.code, "rate_limited");
    assert.equal(problem.retry_after_seconds, 19);
    assert.doesNotMatch(problem.detail, /LLLL/);
  }
  const http = events.filter((event) => event.kind === "http");
  assert.deepEqual(http.map((event) => event.phase), ["request", "response", "request", "error"]);
  assert.match(JSON.stringify(http[0]?.request), /Lobby/);
  assert.match(JSON.stringify(http[1]?.response), /Display/);
  assert.match(JSON.stringify(http[3]?.response), /Slow down/);
  assert.ok(events.some((event) => event.surface === "http_request_log"));
  assert.ok(events.some((event) => event.surface === "http_response_log"));
  assert.doesNotMatch(JSON.stringify(events), /LLLL/);
});

test("privateBodies withholds service-clients, scim-tokens, and other secret-issuing routes from operation logs", async () => {
  for (const [method, route] of [
    ["POST", "/api/service-clients"],
    ["POST", "/api/service-clients/scl_1/secrets"],
    ["GET", "/api/projects/prj_1/service-clients"],
    ["POST", "/api/scim-tokens"],
    ["DELETE", "/api/scim-tokens/tok_1"],
    ["POST", "/api/organizations/org_1/scim/tokens"],
    ["POST", "/api/bi-connections"],
    ["POST", "/api/enrollments"],
    ["POST", "/api/screens/provision"],
    ["POST", "/api/media/uploads"],
    ["POST", "/api/applications/uploads"],
  ] as const) {
    assert.equal(privateBodies(method, route), true, `${method} ${route}`);
  }
  assert.equal(privateBodies("GET", "/api/screens"), false);

  const clientSecret = `sr_cs_${"S".repeat(43)}`;
  const scimToken = `srscim_${"T".repeat(43)}`;
  const { logger, events } = createMemoryLogger({ command: ["service-client", "create"] });
  const transport = new FakeTransport()
    .on("POST", "/api/service-clients", () => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: { id: "scl_1", secret: clientSecret, note: "service-client-marker" },
    }))
    .on("POST", "/api/scim-tokens", () => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: { id: "sct_1", token: scimToken, note: "scim-token-marker" },
    }))
    .on("POST", "/api/organizations/org_1/scim/tokens", () => ({
      status: 201,
      headers: { "content-type": "application/json" },
      body: { id: "sct_2", token: scimToken, note: "org-scim-marker" },
    }));
  const client = new ApiClient({ transport, logger });
  await client.call({ method: "POST", path: "/api/service-clients", body: { name: "ci-marker", key: { kty: "OKP", d: "jwk-priv-marker" } } });
  await client.call({ method: "POST", path: "/api/scim-tokens", body: { label: "scim-req-marker" } });
  await client.call({ method: "POST", path: "/api/organizations/org_1/scim/tokens", body: { label: "org-scim-req-marker" } });

  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /sr_cs_S|srscim_T|service-client-marker|scim-token-marker|org-scim-marker|ci-marker|jwk-priv-marker|scim-req-marker|org-scim-req-marker/);
});

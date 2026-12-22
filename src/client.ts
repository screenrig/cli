import { accessClaims } from "./oauth.js";
import { RateLimitError, readWithRetryAfter, type ReadTiming } from "./rate-limits.js";
import { projectRequest } from "./project-routing.js";
import type { WriteRecovery } from "./write-recovery.js";
import type { NormalizedProblem } from "./envelope.js";
import { accessLimitHint } from "./reviews.js";
import { ExitCode } from "./exit-codes.js";
import { REQUEST_ID_MAX, REQUEST_ID_MIN, isValidIdempotencyKey, isValidRequestId, newIdempotencyKey, newRequestId } from "./ids.js";
import {
  CliError,
  makeProblem,
  bodySnippet,
  normalizeProblem,
  parseRetryAfter,
  problemCodeOf,
  timeoutError,
  unexpectedResponseError,
  usageError,
  withOverbookingGuidance,
  withPaymentGuidance,
  withRateLimitGuidance,
  withPlanGuidance,
  withQuotaGuidance,
  withRetryAfter,
  withScreenScopeGuidance,
} from "./problems.js";
import type { Transport, TransportDownloadResponse, TransportRequest, TransportResponse } from "./transport/types.js";
import type { Operation } from "./adapters/protocol.js";
import { loggerOf, queryKeys, requestSummary, responseSummary } from "./log/logger.js";
import type { OperationLogger } from "./log/types.js";

/**
 * Bodies that must not reach the operation log even after redaction: an
 * invitation create can carry a one-time credential URL, a webhook or
 * notification answer can carry its signing secret, and a webhook URL path may
 * itself embed a receiver token. A fleet link answer carries the URL that
 * creates screens, a trigger answer the password a CAP sender authenticates
 * with, a K/V webhook answer the secret its sender authenticates with, a data
 * source request the addresses and credentials it reads with, a screen link
 * answer the URL that opens its screen, a media sync
 * account the client secret of the customer's own Entra app, a media sync
 * create the sharing link of the folder it reads, and a connection or BI
 * connection the client secret, service account key, password, TOTP seed,
 * cookies or consent link. A service client answer can carry its client secret
 * (`sr_cs_`), a SCIM token answer its bearer token (`srscim_`), an enrollment
 * or provisioning answer its initial tokens or `#provision=` link, an upload
 * declaration its signed `upload_url`, a screen network change a Wi-Fi
 * password, and a screen's settings menu PIN write the PIN itself.
 */
export function privateBodies(method: string, path: string): boolean {
  path = path.replace(/^\/api\/projects\/[^/]+\//, "/api/");
  return (method === "POST" && (path === "/api/invitations" || path === "/api/enrollments" || path === "/api/screens/provision" || path === "/api/media/uploads" || path === "/api/applications/uploads" || /^\/api\/applications\/[^/]+\/uploads$/.test(path)))
    || /^\/api\/(?:webhooks|notifications|fleet-links|triggers|sources|connections|bi-connections|media-sync-accounts|media-syncs|service-clients|scim-tokens)(?:\/|$)/.test(path)
    || /^\/api\/organizations\/[^/]+\/(?:scim\/tokens|notifications|admin-invitations|member-invitations)(?:\/|$)/.test(path)
    || /^\/api\/(?:applications|cards)\/[^/]+\/kv-webhooks(?:\/|$)/.test(path)
    || /^\/api\/screens\/[^/]+\/(?:link|network|menu-pin)$/.test(path);
}

/** The error body as text, for a response that is not a problem document. Transports without raw text get the decoded body. */
function errorBodyText(rawText: string | undefined, body: unknown): string {
  if (typeof rawText === "string") return rawText;
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  try {
    return JSON.stringify(body);
  } catch {
    return "";
  }
}

const READ_METHODS = new Set(["GET", "HEAD"]);

/** A cursor-paged list is read for at most this many pages (each one a request). */
export const LIST_MAX_PAGES = 50;

/** listAll: no page cap (`uncapped`), and the names a route gives its cursor query parameter and items array. */
export interface ListAllOptions {
  /** Continue a list after inspecting its first response, retaining the same page and cursor guards. */
  firstPage?: TransportResponse;
  /** Allow one short Retry-After on a refused page without restarting the list. */
  readTiming?: ReadTiming;
  uncapped?: boolean;
  cursorParam?: string;
  itemsKey?: string;
  /** Query parameters sent once per value (?field=a:1&field=b:2) with every page, beside `query`. */
  queryRepeated?: Record<string, readonly string[]>;
}

/**
 * A transport failure says what went wrong but not what the caller may do
 * about it. Whether rerunning is safe depends on the method and on whether the
 * write kept a saved idempotency key for replay.
 */
function withTransportHint(err: unknown, method: string, keyed: boolean): unknown {
  if (!(err instanceof CliError) || err.problem.hint) return err;
  if (err.problem.code !== "timeout" && err.problem.code !== "transport_error") return err;
  const timeout = err.problem.code === "timeout";
  const reach = timeout
    ? "The API did not answer before --timeout."
    : "The CLI could not reach the API; check network connectivity and the configured API origin (screenrig doctor shows it).";
  const hint = READ_METHODS.has(method)
    ? `${reach} This was a read, so it is safe to run the same command again${timeout ? ", optionally with a larger --timeout" : ""}.`
    : keyed
      ? `${reach} The write may already have happened. Run the identical command again: it reuses the saved idempotency key, so work that already happened is returned, not repeated. screenrig recovery list shows writes still unresolved.`
      : `${reach} The write may already have happened. Inspect the resource with its show or list command before running the command again.`;
  return new CliError({ ...err.problem, hint }, err.exitCode, err.warnings);
}

/**
 * Renews an OAuth access token. A request refused with 401 invalid_token is
 * renewed once and sent once more; the rest of the CLI never sees the change.
 */
export interface CredentialRenewal {
  /** `invalidToken` is whether the refusal carried error="invalid_token". */
  renewRejected(token: string, invalidToken: boolean): Promise<string | undefined>;
}

function invalidTokenChallenge(response: { status: number; headers: Record<string, string> }): boolean {
  return response.status === 401 && /error="invalid_token"/.test(response.headers["www-authenticate"] ?? "");
}

/** A 401 on a session JWT: the renewal hook decides whether anything can be retried. */
function refusedSession(response: { status: number }, token: string | undefined): boolean {
  return response.status === 401 && typeof token === "string" && token.startsWith("eyJ");
}

/**
 * A refusal by the credential's own level names the sign-in that grants
 * Manage. A project or person cap (errors[0].access_limited_by) is not lifted
 * by signing in again, so it says what a person changes instead.
 */
function withAccessGuidance(problem: NormalizedProblem): NormalizedProblem {
  if (problem.code === "outside_screen_scope") return withScreenScopeGuidance(problem);
  if (problem.code !== "insufficient_access" || problem.next) return problem;
  if (problem.access_limited_by) return { ...problem, hint: accessLimitHint(problem.access_limited_by) };
  return { ...problem, next: { command: "screenrig login --access manage", argv: ["login", "--access", "manage"], reason: "This sign-in's access level cannot do this. A person approves Manage access in the dashboard." } };
}

/** The guidance this CLI adds to a refusal whose server body leaves it out. */
function responseError(problem: NormalizedProblem, headers: Record<string, string>): CliError {
  const guided = withPlanGuidance(
    withPaymentGuidance(
      withRateLimitGuidance(
        withQuotaGuidance(withOverbookingGuidance(withRetryAfter(problem, parseRetryAfter(headers["retry-after"], Date.now())))),
        headers,
      ),
    ),
  );
  return guided.status === 429 ? new RateLimitError(guided, headers.ratelimit) : new CliError(guided);
}

/** A renewed token that is refused again means the session ended. */
function sessionEnded(problem: NormalizedProblem): NormalizedProblem {
  return { ...problem, code: "session_ended", title: "Session ended",
    next: { command: "screenrig login", reason: "The server refused a freshly renewed access token. Sign this installation in again." } };
}

export interface ApiClientOptions {
  transport: Transport;
  token?: string;
  /** OAuth access-token renewal. */
  auth?: CredentialRenewal;
  /** Fixed for this client; identity credentials require an explicit target. */
  projectId?: string;
  /** `--request-id`: the X-Request-ID of the invocation's first HTTP request, and its invocation_id. */
  requestId?: string;
  /** Shares request-id state across every client of one invocation; overrides `requestId`. */
  requestIds?: RequestIds;
  idempotencyKey?: string;
  timeoutMs?: number;
  logger?: OperationLogger;
  writeRecovery?: WriteRecovery;
}

/**
 * Request ids for one CLI invocation. Every HTTP request gets its own
 * X-Request-ID so server logs never merge requests. A `--request-id` is sent
 * on the first request only and doubles as the invocation id; without one,
 * the invocation id is a fresh id that no request carries. The invocation id
 * appears in the operation log as `invocation_id`.
 */
export class RequestIds {
  readonly invocationId: string;
  private pending?: string;
  private lastId?: string;

  constructor(requested?: string) {
    if (requested !== undefined && !isValidRequestId(requested)) {
      throw usageError(`Invalid --request-id; expected req_ plus ${REQUEST_ID_MIN}-${REQUEST_ID_MAX} letters, digits, _ or -.`);
    }
    this.invocationId = requested ?? newRequestId();
    this.pending = requested;
  }

  /** The id for the next HTTP request. */
  next(): string {
    const id = this.pending ?? newRequestId();
    this.pending = undefined;
    this.lastId = id;
    return id;
  }

  /** The id of the most recent HTTP request, or the invocation id before any request. */
  get last(): string {
    return this.lastId ?? this.invocationId;
  }
}

export class ApiClient {
  readonly requestIds: RequestIds;
  readonly idempotencyKey: string;
  private token?: string;
  private readonly auth?: CredentialRenewal;
  private readonly projectId?: string;
  private readonly transport: Transport;
  private readonly timeoutMs: number;
  private readonly logger: OperationLogger;
  private readonly writeRecovery?: WriteRecovery;
  private readonly requestedKey?: string;
  /** The X-Request-ID each answer from `call` belongs to, for calls that overlap. */
  private readonly answerIds = new WeakMap<TransportResponse, string>();

  constructor(options: ApiClientOptions) {
    this.transport = options.transport;
    this.writeRecovery = options.writeRecovery;
    this.requestedKey = options.idempotencyKey;
    this.token = options.token;
    this.auth = options.auth;
    this.projectId = options.projectId;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.logger = options.logger ?? loggerOf({});
    if (options.idempotencyKey && !isValidIdempotencyKey(options.idempotencyKey)) {
      throw usageError("Invalid --idempotency-key.");
    }
    this.requestIds = options.requestIds ?? new RequestIds(options.requestId);
    this.idempotencyKey = options.idempotencyKey ?? newIdempotencyKey();
  }

  /** A list can replace global detail reads only when the selected project is unambiguous. */
  get singleProjectScope(): boolean {
    const grants = accessClaims(this.token)?.projects;
    return !grants || (Object.keys(grants).length === 1 && !!this.projectId && Object.hasOwn(grants, this.projectId));
  }

  /** The id of the most recent HTTP request; success envelopes report it. */
  get requestId(): string {
    return this.requestIds.last;
  }

  /**
   * The request id of one answer from `call`: the server's X-Request-ID, or
   * the one this client sent, including a retry after credential renewal.
   * While other requests overlap it, `requestId` may name one of them instead.
   */
  requestIdOf(response: TransportResponse): string {
    return this.answerIds.get(response) ?? this.requestId;
  }

  get invocationId(): string {
    return this.requestIds.invocationId;
  }

  /** A fresh X-Request-ID for a request this client does not send itself (SSE). */
  nextRequestId(): string {
    return this.requestIds.next();
  }

  private headers(idempotent: boolean, extra?: Record<string, string>, idempotencyKey?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "x-request-id": this.requestIds.next(),
      ...extra,
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (idempotent) {
      headers["idempotency-key"] = idempotencyKey ?? this.idempotencyKey;
    }
    return headers;
  }

  async call(req: Omit<TransportRequest, "headers"> & {
    headers?: Record<string, string>; idempotent?: boolean; idempotencyKey?: string; recoverySupersede?: string;
    recoveryQuery?: Record<string, string>; retainRecoveryOnRefusal?: boolean; omitResponseBody?: boolean;
    /** Recheck a time-sensitive write immediately before each send, including after credential renewal. */
    beforeSend?: () => void;
  }): Promise<TransportResponse> {
    // Legacy single-project credentials retain their flat defaults during compatibility.
    req = projectRequest(req, accessClaims(this.token)?.projects ? this.projectId : undefined);
    const { idempotent, idempotencyKey, recoverySupersede, recoveryQuery, retainRecoveryOnRefusal, omitResponseBody, beforeSend, ...transportRequest } = req;
    if (idempotencyKey !== undefined && !isValidIdempotencyKey(idempotencyKey)) {
      throw usageError("Invalid per-request idempotency key.");
    }
    const recovery = idempotent === true && idempotencyKey === undefined ? this.writeRecovery : undefined;
    const pending = await recovery?.prepare(recoveryQuery === undefined ? transportRequest : { ...transportRequest, query: recoveryQuery }, this.requestedKey, recoverySupersede);
    const headers = this.headers(idempotent === true, req.headers, pending?.key ?? idempotencyKey);
    const extraType = req.headers?.["content-type"];
    const hideBodies = !this.logger.enabled || privateBodies(req.method, req.path);
    let requestLeak = false;
    const summary = hideBodies
      ? requestSummary(undefined, extraType ?? (req.body === undefined ? undefined : "application/json"))
      : requestSummary(req.body, extraType, () => { requestLeak = true; });
    const keys = queryKeys(req.query);
    const span = this.logger.startHttp({
      op: `${req.method} ${req.path}`,
      method: req.method,
      path: req.path,
      query_keys: keys,
      request_id: headers["x-request-id"],
      invocation_id: this.invocationId,
      content_type: summary.content_type,
      byte_length: summary.byte_length,
      request: summary.request,
    });
    if (requestLeak) {
      this.logger.emitLeakDetected("http_request_log", span.correlationId);
    }
    let response: TransportResponse;
    let renewed = false;
    let sentHeaders = headers;
    const send = async (sent: Record<string, string>) => {
      sentHeaders = sent;
      try {
        beforeSend?.();
        return await this.transport.request({
          ...transportRequest,
          timeout_ms: req.timeout_ms ?? this.timeoutMs,
          headers: sent,
        });
      } catch (err) {
        span.error(err);
        throw withTransportHint(err, req.method, Boolean(pending));
      }
    };
    response = await send(headers);
    if (refusedSession(response, this.token) && this.auth && this.token) {
      const token = await this.auth.renewRejected(this.token, invalidTokenChallenge(response)).catch((err: unknown) => {
        span.error(err);
        throw err;
      });
      if (token && token !== this.token) {
        this.token = token;
        renewed = true;
        response = await send(this.headers(idempotent === true, req.headers, pending?.key ?? idempotencyKey));
      }
    }
    // A definite refusal can release a fresh key, never a prior ambiguous write.
    if (pending && !retainRecoveryOnRefusal && response.status >= 400 && response.status < 500 && response.status !== 408) {
      await recovery!.clear(pending);
    }
    const requestId = response.headers["x-request-id"] ?? sentHeaders["x-request-id"];
    if (response.status >= 400) {
      const normalized = normalizeProblem(response.body, {
        status: response.status,
        request_id: requestId,
        bodyText: errorBodyText(response.rawText, response.body),
      });
      const problem = renewed && invalidTokenChallenge(response) ? sessionEnded(normalized) : withAccessGuidance(normalized);
      const wrapped = responseError(problem, response.headers);
      let errorResponseLeak = false;
      span.error(wrapped, {
        status: response.status,
        request_id: requestId,
        problem: { code: wrapped.problem.code, detail: wrapped.problem.detail, message: wrapped.problem.title },
        ...(hideBodies
          ? { content_type: response.headers["content-type"] }
          : responseSummary(req.binary ? undefined : response.body, req.binary === true, response.headers["content-type"], () => { errorResponseLeak = true; })),
      });
      if (errorResponseLeak) {
        this.logger.emitLeakDetected("http_response_log", span.correlationId);
      }
      throw wrapped;
    }
    if (expectsJsonBody(req, response.status) && (response.body === undefined || typeof response.body === "string")) {
      // A 2xx where the contract names a JSON document must not pass as
      // success with nothing in it: an empty or non-JSON body means the work's
      // outcome is unknown.
      const snippet = typeof response.body === "string" ? bodySnippet(response.body) : undefined;
      const err = unexpectedResponseError(
        snippet
          ? `${req.method} ${req.path} answered HTTP ${response.status} with a body that is not JSON: ${snippet}`
          : `${req.method} ${req.path} answered HTTP ${response.status} with an empty body where a JSON document was expected.`,
        requestId,
        READ_METHODS.has(req.method)
          ? "The answer was empty or not JSON, so nothing can be read from it. Run the same command again; if it keeps happening, report the request_id with screenrig feedback bug."
          : "The server accepted the request but returned nothing usable, so it is unknown whether the change happened. Inspect the resource with its show or list command before retrying, and report the request_id with screenrig feedback bug.",
      );
      span.error(err, { status: response.status, request_id: requestId, content_type: response.headers["content-type"] });
      throw err;
    }
    let responseLeak = false;
    span.response(response.status, {
      request_id: requestId,
      // Never put these bodies in generic logging fields, even before redaction.
      ...(hideBodies || omitResponseBody
        ? { content_type: response.headers["content-type"] }
        : responseSummary(response.body, req.binary === true, response.headers["content-type"], () => { responseLeak = true; })),
    });
    if (responseLeak) {
      this.logger.emitLeakDetected("http_response_log", span.correlationId);
    }
    if (requestId) this.answerIds.set(response, requestId);
    return response;
  }

  async download(req: Omit<TransportRequest, "headers"> & { headers?: Record<string, string> }): Promise<TransportDownloadResponse> {
    // Legacy single-project credentials retain their flat defaults during compatibility.
    req = projectRequest(req, accessClaims(this.token)?.projects ? this.projectId : undefined);
    let headers = this.headers(false, req.headers);
    const keys = queryKeys(req.query);
    const span = this.logger.startHttp({
      op: `${req.method} ${req.path}`,
      method: req.method,
      path: req.path,
      query_keys: keys,
      request_id: headers["x-request-id"],
      invocation_id: this.invocationId,
    });
    let response: TransportDownloadResponse;
    const send = async () => {
      try {
        return await this.transport.download({
          ...req,
          timeout_ms: req.timeout_ms ?? this.timeoutMs,
          headers,
        });
      } catch (err) {
        span.error(err);
        throw withTransportHint(err, req.method, false);
      }
    };
    response = await send();
    let renewed = false;
    if (refusedSession(response, this.token) && this.auth && this.token) {
      const token = await this.auth.renewRejected(this.token, invalidTokenChallenge(response));
      if (token && token !== this.token) {
        this.token = token;
        renewed = true;
        headers = this.headers(false, req.headers);
        response = await send();
      }
    }
    const requestId = response.headers["x-request-id"] ?? headers["x-request-id"];
    const lengthHeader = response.headers["content-length"];
    const parsedLength = lengthHeader !== undefined ? Number(lengthHeader) : undefined;
    const byteLength = parsedLength !== undefined && Number.isFinite(parsedLength) ? parsedLength : undefined;
    if (response.status >= 400) {
      const normalized = normalizeProblem(response.problem, {
        status: response.status,
        request_id: requestId,
        bodyText: errorBodyText(response.rawText, response.problem),
      });
      const problem = renewed && invalidTokenChallenge(response) ? sessionEnded(normalized) : withAccessGuidance(normalized);
      const wrapped = responseError(problem, response.headers);
      span.error(wrapped, {
        status: response.status,
        request_id: requestId,
        content_type: response.headers["content-type"],
        ...(byteLength !== undefined ? { byte_length: byteLength } : {}),
        problem: { code: wrapped.problem.code, detail: wrapped.problem.detail, message: wrapped.problem.title },
      });
      throw wrapped;
    }
    span.response(response.status, {
      request_id: requestId,
      content_type: response.headers["content-type"],
      ...(byteLength !== undefined ? { byte_length: byteLength } : {}),
    });
    return response;
  }

  /**
   * GET a cursor-paged list (screens, media, playlists, applications) whole.
   * Each further page repeats the query with `after` set to the previous
   * page's next_cursor; null or an absent next_cursor ends the list. The answer
   * is the last page's status and headers with every page's items in order and
   * next_cursor null. A first answer that is not a list document comes back
   * unchanged for the caller to judge, as before paging. A later page that is
   * not a list, or a list still offering pages after LIST_MAX_PAGES, is an
   * error: the caller never receives a truncated list. A route whose cursor
   * query parameter or items array has another name (before, cursor; samples,
   * hours) says so in `options`; a first page may already carry its cursor in
   * `query` under that name.
   */
  async listAll(path: string, query?: Record<string, string | undefined>, options?: ListAllOptions): Promise<TransportResponse> {
    const itemsKey = options?.itemsKey ?? "items";
    const cursorParam = options?.cursorParam ?? "after";
    const items: unknown[] = [];
    const cursors = new Set<string>();
    const start = query?.[cursorParam];
    if (start) cursors.add(start);
    let after: string | undefined;
    const readPage = () => this.call({
      method: "GET", path, query: after === undefined ? query : { ...query, [cursorParam]: after },
      ...(options?.queryRepeated ? { queryRepeated: options.queryRepeated } : {}),
    });
    for (let page = 1; ; page += 1) {
      const response = page === 1 && options?.firstPage ? options.firstPage
        : options?.readTiming ? await readWithRetryAfter(options.readTiming, readPage) : await readPage();
      const body = response.body as Record<string, unknown> | undefined;
      const rows = body?.[itemsKey];
      if (!body || !Array.isArray(rows)) {
        if (page === 1) return response;
        throw unexpectedResponseError(
          `GET ${path} answered page ${page} without ${itemsKey === "items" ? "an items" : `a ${itemsKey}`} array, so the list was not read completely.`,
          this.requestId,
          "Run the same command again; if it keeps happening, report the request_id with screenrig feedback bug.",
        );
      }
      items.push(...rows);
      const next = body.next_cursor;
      if (typeof next !== "string" || next === "") {
        return { status: response.status, headers: response.headers, body: { ...body, [itemsKey]: items, next_cursor: null } };
      }
      if (!options?.uncapped && page >= LIST_MAX_PAGES) {
        throw unexpectedResponseError(
          `GET ${path} still offered another page after ${LIST_MAX_PAGES} pages (${items.length} rows), so the list was not read completely.`,
          this.requestId,
          "Narrow the list with a filter where the command has one, or report the request_id with screenrig feedback bug.",
        );
      }
      if (cursors.has(next)) throw unexpectedResponseError(`GET ${path} repeated a list cursor, so the list was not read completely.`, this.requestId);
      cursors.add(next);
      after = next;
    }
  }

  async getOperation(id: string, timeoutMs?: number): Promise<Operation> {
    const response = await this.call({ method: "GET", path: `/api/operations/${id}`, timeout_ms: timeoutMs });
    return response.body as Operation;
  }

  async waitForOperation(
    id: string,
    options: { timeoutMs: number; pollMs: number; sleep: (ms: number) => Promise<void> },
  ): Promise<Operation> {
    return this.logger.withLocal({ op: "operations.wait", message: `wait for ${id}`, operation_id: id }, async (span) => {
      const deadline = Date.now() + options.timeoutMs;
      const remaining = () => {
        const budget = deadline - Date.now();
        if (budget <= 0) {
          const err = timeoutError(`Timed out waiting for operation ${id}`, this.requestId,
            `The operation keeps running on the server; only this wait stopped. Run screenrig operations wait ${id} to keep waiting (add --timeout for longer), or screenrig operations show ${id} to check it once.`);
          err.problem.operation_id = id;
          err.problem.next = { command: `screenrig operations wait ${id}`, argv: ["operations", "wait", id], reason: "Resume waiting for the same operation without starting it again." };
          span.error(err);
          throw err;
        }
        return budget;
      };
      while (true) {
        const operation = await this.getOperation(id, Math.min(this.timeoutMs, remaining()));
        remaining();
        span.progress({ operation_id: operation.id, state: operation.state });
        if (operation.state === "succeeded" || operation.state === "failed" || operation.state === "cancelled") {
          if (operation.state !== "succeeded") {
            const refused = REFUSED_UPLOAD_CODES.has(problemCodeOf(operation.error) ?? "");
            const problem = normalizeProblem(operation.error, {
              status: refused ? 400 : 500,
              request_id: operation.request_id ?? this.requestId,
            });
            if (operation.error === undefined || operation.error === null) {
              problem.detail = `Operation ${operation.id} ended ${operation.state} without an error report.`;
            }
            const upload = refused && (operation.kind === "media.upload" || operation.kind === "application.publish");
            const err = new CliError(
              {
                ...problem,
                operation_id: operation.id,
                request_id: problem.request_id ?? this.requestId,
                code: problem.code === "http_error" ? "operation_failed" : problem.code,
                ...(upload && !problem.hint ? { hint: REFUSED_UPLOAD_HINT } : {}),
              },
              ExitCode.OperationFailed,
            );
            span.error(err, { operation_id: operation.id, state: operation.state });
            throw err;
          }
          span.finish({ operation_id: operation.id, state: operation.state });
          return operation;
        }
        await options.sleep(Math.min(options.pollMs, remaining()));
      }
    });
  }
}

/**
 * What a failed operation reports when the uploaded bytes themselves were
 * refused (they did not match the declaration, are not the declared type, or
 * expired before they could be checked). Such an operation is over: it never
 * finishes later, so waiting and retrying it cannot help. It is a client
 * error (400) whether or not the server sends a status.
 */
const REFUSED_UPLOAD_CODES = new Set(["invalid_request"]);

const REFUSED_UPLOAD_HINT = "This upload is over and nothing was stored, so waiting cannot help. Fix the file if detail says what is wrong with it, then run the upload again.";

/** 2xx answers that must carry a JSON document: not 204/205, not HEAD, not bytes, not an explicit non-JSON read. */
function expectsJsonBody(req: TransportRequest | Omit<TransportRequest, "headers">, status: number): boolean {
  return status >= 200 && status < 300 && status !== 204 && status !== 205
    && req.method !== "HEAD" && req.binary !== true && req.json !== false;
}

export function requireToken(token: string | undefined): string {
  if (!token) {
    throw new CliError(
      makeProblem("unauthenticated", "Credential unavailable", 401, "This installation has no durable agent credential.", {
        next: {
          command: "screenrig agent enroll --email ADDRESS --organization NAME",
          reason: "Enrollment is explicit. Create the first agent, then retry the original command.",
        },
      }),
      ExitCode.Auth,
    );
  }
  return token;
}

import { AsyncLocalStorage } from "node:async_hooks";

/** PEM private key blocks (PKCS#8, RSA, EC, OpenSSH, ML-DSA-87, PGP), complete or truncated. */
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?:\s+BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 -]*PRIVATE KEY(?:\s+BLOCK)?-----|(?:(?:\\r?\\n|\r?\n)[A-Za-z0-9+/= \t:.,-]+|\s+[A-Za-z0-9+/=]{16,})*)/gi;

/** Password embedded in a URL's userinfo (scheme://user:password@host or ://user:password@host). */
const URL_USERINFO_PASSWORD_RE = /(:\/\/[^\s/:@"'<>]*):(?!\*\*\*@)[^\s/@"'<>]+@/g;

/**
 * Single-use tokens ScreenRig delivers in a URL fragment. The whole URL is the
 * credential, so a link that reaches an error detail, an event, or a message
 * must lose its fragment rather than be echoed back.
 */
const URL_FRAGMENT_TOKEN_RE = /#(token|link|provision|fleet|screen|auth)=(?!\*\*\*(?=[\s"'<>&#;,)}\]]|$))[^\s"'<>&#]+/gi;
/** BI embed tickets have a fixed version/screen/revision/HMAC fragment form. */
const BI_EMBED_TICKET_RE = /#t=(v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/gi;

/** Signed-URL signatures in a query string; the rest of the URL stays legible. */
const URL_SIGNATURE_RE = /([?&](?:X-Amz-Signature|X-Goog-Signature|signature|sig)=)(?!\*\*\*(?=[\s"'<>&#;,)}\]]|$))[^&#\s"'<>]+/gi;

/** Explicit Authorization header carrying any scheme (Bearer, Basic, ScreenRig-*). */
const AUTH_HEADER_RE =
  /\b(Authorization\s*[:=]\s*(?:(?:Bearer|Basic|ScreenRig-Agent-Connect|ScreenRig-Session|ScreenRig-Pairing|ScreenRig-Device|ScreenRig-Browser)\s+)?)(?!\*\*\*(?=[\s"'`,;)}\]]|$))(?:"[^"]*"|'[^']*'|[^\s"'`,;)}\]]+)/gi;

/** ScreenRig custom HTTP authorization schemes. */
const SCREENRIG_AUTH_SCHEME_RE =
  /\b(ScreenRig-(?:Agent-Connect|Session|Pairing|Device|Browser))\s+(?!\*\*\*(?=[\s"'`,;)}\]]|$))[^\s"'`,;)}\]]+/gi;

/** HTTP Bearer authorization scheme. */
const BEARER_RE = /\b(Bearer)\s+(?!\*\*\*(?=[\s"'`,;)}\]]|$))[^\s"'`,;)}\]]+/gi;

/** HTTP Basic authorization scheme carrying a Base64 credential (not prose words or user:prefix text). */
const BASIC_RE =
  /\b([Bb][Aa][Ss][Ii][Cc])\s+(?!\*\*\*(?=[\s"'`,;)}\]]|$))(?!(?:[A-Z]?[a-z]+|[A-Z]+)(?![A-Za-z0-9+/=]))(?:[A-Za-z0-9+/]{12,}={0,2}|[A-Za-z0-9+/]{8,}={1,2})(?![A-Za-z0-9+/=:_.-])/g;

/**
 * A JSON escape that writes a control or markup character (\n, \t, \u003c) in
 * JSON held as text. It ends in a letter or digit, so it is no word boundary,
 * yet a credential after it starts there. Patterns that start at a boundary
 * also start after one, capture it as group 1 and write it back.
 */
const JSON_ESCAPE = String.raw`\\(?:[bfnrt]|u[0-9A-Fa-f]{4})`;

function startingAt(boundary: string, rest: string, flags: string): RegExp {
  return new RegExp("(?:(" + JSON_ESCAPE + ")|" + boundary + ")" + rest, flags);
}

const NOT_AFTER_ALNUM = "(?<![A-Za-z0-9])";

/** Retired sr_live_ project/identity tokens. */
const TOKEN_RE = startingAt(NOT_AFTER_ALNUM, "sr_live_[A-Za-z0-9_-]+", "g");

/** Native Player session tokens (srs_ + base64url or dotted JWT). */
const NATIVE_SESSION_RE = startingAt(String.raw`\b`, String.raw`srs_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*`, "g");

/**
 * A Stripe key prefix (sk_live_, sk_test_) a credential is glued to ends in a
 * word byte, so no \b follows it, yet the credential starts there.
 */
const AFTER_STRIPE_KEY_PREFIX = "(?<=(?:\\b|" + JSON_ESCAPE + ")[sr]k_(?:live|test)_)";

/** OAuth sealed refresh envelopes (srr_<version>.<sealed>), also glued to a Stripe key prefix. */
const REFRESH_ENVELOPE_RE = startingAt(
  String.raw`(?:\b|` + AFTER_STRIPE_KEY_PREFIX + ")",
  String.raw`srr_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?`,
  "g",
);

/** Browser device cookie tokens (dtok_<id>.<secret>, optionally environment-prefixed). */
const DEVICE_COOKIE_RE = /(?:\b(?:stage|qa|development)_)?dtok_[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g;

/** Customer webhook signing secrets (whsec_ in any Base64 or Base64url alphabet). */
const WEBHOOK_SECRET_RE = startingAt(NOT_AFTER_ALNUM, "whsec_[A-Za-z0-9+/=_-]+", "g");

/** Enrollment client credentials (cli_) and browser-provisioning exchange tokens (xchg_): length-bounded so ordinary identifiers stay intact. */
const CLIENT_CREDENTIAL_RE = startingAt(String.raw`\b`, "(cli|xchg)_[A-Za-z0-9_-]{43,}", "g");

/**
 * Unmistakable screenRIG issued prefixes (safe to match across underscore boundaries):
 * authorization codes (srac_), device codes (srdc_), dashboard email tokens (srde_),
 * invitations (srin_), live-view frame tokens (srlv_), signup bindings (srsu_),
 * fleet links (srfl_), screen links (srsl_), trigger credentials (srtg_),
 * K/V webhook secrets (srkw_), service client secrets (sr_cs_), SCIM tokens (srscim_),
 * dashboard link tokens (sr_dash_), AgentID claims (agid_), runtime tickets (rtkt_).
 */
const ISSUED_PREFIX_RE = startingAt(
  NOT_AFTER_ALNUM,
  "(srac|srdc|srde|srin|srlv|srsu|srfl|srsl|srtg|srkw|sr_cs|srscim|sr_dash|agid|rtkt)_[A-Za-z0-9_-]+",
  "g",
);

/** Short 3-letter word-bounded screenRIG prefixes: agent connect (sac_), native device (srd_), native pairing (srp_). */
const SHORT_ISSUED_PREFIX_RE = startingAt(String.raw`\b`, "(sac|srd|srp)_[A-Za-z0-9_-]+", "g");

/**
 * Fixed base64url header prefixes of all 7 screenRIG signed JWT types
 * (EdDSA and ES384 for at+jwt, rt+jwt, capture+jwt; HS384 for at+jwt).
 * Matched case-insensitively so truncated or lowercased JWTs are caught too.
 */
const SCREENRIG_JWT_HEADER_PREFIXES = [
  "eyJhbGciOiJFZERTQSIsInR5cCI6ImF0K2p3dCIs",
  "eyJhbGciOiJFZERTQSIsInR5cCI6InJ0K2p3dCIs",
  "eyJhbGciOiJFZERTQSIsInR5cCI6ImNhcHR1cmUrand0",
  "eyJhbGciOiJFUzM4NCIsInR5cCI6ImF0K2p3dCIs",
  "eyJhbGciOiJFUzM4NCIsInR5cCI6InJ0K2p3dCIs",
  "eyJhbGciOiJFUzM4NCIsInR5cCI6ImNhcHR1cmUrand0",
  "eyJhbGciOiJIUzM4NCIsInR5cCI6ImF0K2p3dCIs",
] as const;

const SCREENRIG_JWT_PREFIX_RE = new RegExp(
  `(?:${SCREENRIG_JWT_HEADER_PREFIXES.join("|")})(?:[A-Za-z0-9_-]|\\.(?=[A-Za-z0-9_-]))*`,
  "gi",
);

/** Compact 3-segment JWS/JWTs (eyJ... or eyI...), including after an underscore boundary. */
const JWT_RE = startingAt(NOT_AFTER_ALNUM, String.raw`ey[JI][A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}`, "g");
/** Compact JWE (five segments), including direct encryption's empty encrypted-key segment. */
const JWE_RE = startingAt(NOT_AFTER_ALNUM, String.raw`ey[JI][A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+`, "g");

/** Form-encoded and query-string secret fields; already-redacted placeholders stay intact. */
const FORM_SECRET_RE =
  /(?<![A-Za-z0-9_])(password|passphrase|client_secret|refresh_token|access_token|id_token|code_verifier|device_code|client_assertion|api_key|apikey|credential|private_key|totp_secret|signing_secret|webhook_secret|secret|token)=(?!\*\*\*(?=[\s"'<>&#;,)}\]]|$)|[a-z_]+_\*\*\*(?=[\s"'<>&#;,)}\]]|$))([^\s"'<>&#;,)}\]]+)/gi;
/** Quoted JSON/logfmt assignments are common in exception messages and diagnostics. */
const QUOTED_SECRET_ASSIGNMENT_RE = /(?<![A-Za-z0-9_])(["']?)(access_token|apikey|api[_-]?key|credential)\1(\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}&]+)/gi;

/** JSON-serialized JWK detection and private/symmetric member patterns. */
const JSON_JWK_KTY_RE = /"kty"\s*:/i;
const JSON_JWK_PRIVATE_MEMBER_RE = /("(?:priv|d|k|p|q|dp|dq|qi)"\s*:\s*")(?!\*\*\*")[^"\\]+(")/gi;
const JSON_JWK_OTH_RE = /((?:^|[{,]\s*)"oth"\s*:\s*)\[\s*\{[^\]]*\}\s*\]/gi;
const JSON_RSA_PRIVATE_MEMBER_RE = /((?:^|[{,]\s*)"(?:p|q|dp|dq|qi)"\s*:\s*")(?!\*\*\*")[A-Za-z0-9_-]{20,}(")/gi;
const JSON_PRIV_MEMBER_RE = /("priv"\s*:\s*")(?!\*\*\*")[^"\\]+(")/gi;
const JSON_DK_KEY_MEMBER_RE = /("(?:d|k)"\s*:\s*")(?!\*\*\*")[A-Za-z0-9_-]{22,}(")/g;

const DATA_IMAGE_RE = /data:image\//i;

const JWK_PRIVATE_FIELDS = new Set(["priv", "d", "k", "p", "q", "dp", "dq", "qi", "oth"]);

const SENSITIVE_KEY_RE =
  /(?:^priv$|authorization|access_token|token|password|passphrase|secret|private[_-]?(?:key|jwk)|ciphertext|nonce|cookie|object_key|signed_url|completion_nonce|upload_url|image_bytes|pixels|agentid_claim|claim_code|idempotency|beta_key|device_code|code_verifier|assertion|api[_-]?key)/i;

const ALREADY_REDACTED_RE = /^(?:\*{3}|[a-z_]+_\*{3}|\(redacted\)|<redacted>|\[redacted[^\]]*\])$/i;

export interface RedactResult<T> {
  value: T;
  detected: boolean;
}

export interface LeakDetectedEvent {
  level: "error";
  event_code: "security.leak_detected";
  surface: string;
}

export type LeakReporter = (event: LeakDetectedEvent) => void;

const leakReporterStore = new AsyncLocalStorage<LeakReporter>();
let reportingLeak = false;

/** Run `fn` with a scoped audit reporter invoked whenever an audited surface catches a credential. */
export function withLeakReporter<T>(reporter: LeakReporter, fn: () => T): T {
  return leakReporterStore.run(reporter, fn);
}

/** Emit a non-recursive security.leak_detected audit event without echoing any secret. */
export function reportLeakDetected(surface: string, reporter?: LeakReporter): void {
  if (reportingLeak) return;
  const sink = reporter ?? leakReporterStore.getStore();
  if (!sink) return;
  reportingLeak = true;
  try {
    sink({
      level: "error",
      event_code: "security.leak_detected",
      surface,
    });
  } catch {
    // Audit reporting must never break the command or expose the original input.
  } finally {
    reportingLeak = false;
  }
}

/**
 * Lookup segment of a credential, for internal correlation only. A redacted
 * credential never carries it: the segment identifies the live token, so
 * printing it hands an observer a usable half of the secret.
 */
export function tokenLookupId(token: string): string | undefined {
  const match = /^sr_live_([A-Za-z0-9_-]+)_/.exec(token);
  return match?.[1];
}

/** What a live credential looks like once redacted: the shape, and nothing else. */
export const REDACTED_TOKEN = "sr_live_***";

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

export function isSensitiveValue(value: string): boolean {
  return redactTextDetected(value).detected || DATA_IMAGE_RE.test(value);
}

export function redactTextDetected(value: string): RedactResult<string> {
  let out = value
    .replace(PEM_PRIVATE_KEY_RE, "private_key_***")
    .replace(URL_USERINFO_PASSWORD_RE, "$1:***@")
    .replace(URL_FRAGMENT_TOKEN_RE, (_match, name: string) => `#${name.toLowerCase()}=***`)
    .replace(BI_EMBED_TICKET_RE, "#t=***")
    .replace(URL_SIGNATURE_RE, "$1***")
    .replace(AUTH_HEADER_RE, "$1***")
    .replace(SCREENRIG_AUTH_SCHEME_RE, "$1 ***")
    .replace(BEARER_RE, "$1 ***")
    .replace(BASIC_RE, "$1 ***")
    .replace(TOKEN_RE, "$1" + REDACTED_TOKEN)
    .replace(NATIVE_SESSION_RE, "$1srs_***")
    .replace(REFRESH_ENVELOPE_RE, "$1srr_***")
    .replace(DEVICE_COOKIE_RE, "dtok_***")
    .replace(WEBHOOK_SECRET_RE, "$1whsec_***")
    .replace(CLIENT_CREDENTIAL_RE, "$1$2_***")
    .replace(ISSUED_PREFIX_RE, "$1$2_***")
    .replace(SHORT_ISSUED_PREFIX_RE, "$1$2_***")
    .replace(SCREENRIG_JWT_PREFIX_RE, "jwt_***")
    .replace(JWE_RE, "$1jwt_***")
    .replace(JWT_RE, "$1jwt_***")
    .replace(QUOTED_SECRET_ASSIGNMENT_RE, "$1$2$1$3***")
    .replace(FORM_SECRET_RE, "$1=***");

  if (JSON_JWK_KTY_RE.test(out)) {
    out = out.replace(JSON_JWK_PRIVATE_MEMBER_RE, "$1***$2");
  }
  out = out
    .replace(JSON_JWK_OTH_RE, '$1"***"')
    .replace(JSON_RSA_PRIVATE_MEMBER_RE, "$1***$2")
    .replace(JSON_PRIV_MEMBER_RE, "$1***$2")
    .replace(JSON_DK_KEY_MEMBER_RE, "$1***$2");

  return { value: out, detected: out !== value };
}

export function redactText(value: string): string {
  return redactTextDetected(value).value;
}

/** Redact free text and report an audit event if credential material was caught. */
export function redactTextForSurface(value: string, surface: string, reporter?: LeakReporter): string {
  const result = redactTextDetected(value);
  if (result.detected) {
    reportLeakDetected(surface, reporter);
  }
  return result.value;
}

function redactSensitive(nested: unknown): unknown {
  if (typeof nested === "string" && (tokenLookupId(nested) || nested === REDACTED_TOKEN)) {
    return REDACTED_TOKEN;
  }
  return "***";
}

function isMetadataSummaryObject(value: Record<string, unknown>): boolean {
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([k, v]) =>
        (k === "set" && typeof v === "boolean") ||
        (k === "hint" && typeof v === "string" && !isSensitiveValue(v)),
    )
  );
}

function hasLiveSecretMaterial(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value === "string") {
    return !ALREADY_REDACTED_RE.test(value.trim());
  }
  if (typeof value === "boolean" || typeof value === "number") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return !isMetadataSummaryObject(rec) && Object.keys(rec).length > 0;
  }
  return false;
}

function isJwkObject(value: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(value, "kty");
}

function isJwkPrivateField(isJwk: boolean, key: string, value: unknown): boolean {
  const lower = key.toLowerCase();
  if (isJwk && JWK_PRIVATE_FIELDS.has(lower)) return true;
  if (typeof value === "string" && /^(?:p|q|dp|dq|qi)$/.test(lower)) {
    return /^[A-Za-z0-9_-]{20,}$/.test(value);
  }
  return lower === "oth" && Array.isArray(value) && value.length > 0 && value.every((item) => !!item && typeof item === "object");
}

export function redactValueDetected(value: unknown): RedactResult<unknown> {
  if (typeof value === "string") {
    return redactTextDetected(value);
  }
  if (Array.isArray(value)) {
    let detected = false;
    const out = value.map((item) => {
      const result = redactValueDetected(item);
      if (result.detected) detected = true;
      return result.value;
    });
    return { value: out, detected };
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const isJwk = isJwkObject(record);
    const out: Record<string, unknown> = {};
    let detected = false;
    for (const [key, nested] of Object.entries(record)) {
      if (isSensitiveKey(key) || isJwkPrivateField(isJwk, key, nested)) {
        if (hasLiveSecretMaterial(nested)) detected = true;
        out[key] = redactSensitive(nested);
        continue;
      }
      const result = redactValueDetected(nested);
      if (result.detected) detected = true;
      out[key] = result.value;
    }
    return { value: out, detected };
  }
  return { value, detected: false };
}

export function redactValue(value: unknown): unknown {
  return redactValueDetected(value).value;
}

/** Redact a structured value and report an audit event if credential material was caught. */
export function redactValueForSurface(value: unknown, surface: string, reporter?: LeakReporter): unknown {
  const result = redactValueDetected(value);
  if (result.detected) {
    reportLeakDetected(surface, reporter);
  }
  return result.value;
}

export function redactEventDetected(value: unknown): RedactResult<unknown> {
  if (typeof value === "string") {
    return redactTextDetected(value);
  }
  if (Array.isArray(value)) {
    let detected = false;
    const out = value.map((item) => {
      const result = redactEventDetected(item);
      if (result.detected) detected = true;
      return result.value;
    });
    return { value: out, detected };
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const isJwk = isJwkObject(record);
    const out: Record<string, unknown> = {};
    let detected = false;
    for (const [key, nested] of Object.entries(record)) {
      if (isSensitiveKey(key) || isJwkPrivateField(isJwk, key, nested)) {
        if (hasLiveSecretMaterial(nested)) detected = true;
        continue;
      }
      if (typeof nested === "string" && isSensitiveValue(nested)) {
        detected = true;
        continue;
      }
      const result = redactEventDetected(nested);
      if (result.detected) detected = true;
      out[key] = result.value;
    }
    return { value: out, detected };
  }
  return { value, detected: false };
}

/** Omit sensitive keys and credential-shaped values; redact remaining strings. */
export function redactEvent(
  value: unknown,
  options?: { surface?: string; onLeak?: LeakReporter },
): unknown {
  const result = redactEventDetected(value);
  if (result.detected) {
    reportLeakDetected(options?.surface ?? "event", options?.onLeak);
  }
  return result.value;
}

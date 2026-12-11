import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSensitiveKey,
  isSensitiveValue,
  redactEvent,
  redactEventDetected,
  redactText,
  redactTextDetected,
  redactTextForSurface,
  redactValue,
  redactValueDetected,
  withLeakReporter,
  type LeakDetectedEvent,
} from "./redact.js";

test("redacts credentials and passes email addresses through", () => {
  const token = "sr_live_identifier_secret";
  assert.equal(redactText(`Bearer ${token} for owner@example.com`), "Bearer *** for owner@example.com");
  assert.deepEqual(
    redactValue({ token, nested: [`email owner@example.com`] }),
    {
      token: "sr_live_***",
      nested: ["email owner@example.com"],
    },
  );
  const jwt = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.signature_tokidAAAAAAAAAAAAAAAA_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  assert.equal(redactText(`owner@example.com signed in with ${jwt}`), "owner@example.com signed in with jwt_***");
});

test("a redacted credential keeps no lookup segment of the live token", () => {
  const token = "sr_live_identifier_secret";
  assert.equal(redactText(`token ${token}`), "token sr_live_***");
  assert.doesNotMatch(redactText(`token ${token}`), /identifier/);
  assert.doesNotMatch(JSON.stringify(redactValue({ token })), /identifier/);
  assert.doesNotMatch(JSON.stringify(redactValue({ note: `use ${token}` })), /identifier/);
});

test("redacts temporary agent connection authority and envelope material", () => {
  const temporary = `sac_${"A".repeat(43)}`;
  assert.equal(redactText(`ScreenRig-Agent-Connect ${temporary}`), "ScreenRig-Agent-Connect ***");
  assert.equal(isSensitiveValue(temporary), true);
  assert.equal(isSensitiveKey("credential_envelope_ciphertext"), true);
  assert.equal(isSensitiveKey("private_jwk"), true);
  assert.equal(isSensitiveKey("nonce"), true);
});

test("redacts a fragment-delivered single-use link wherever text carries one", () => {
  const token = "D".repeat(43);
  const invitation = new URL("https://screenrig.ai/dashboard/invite");
  invitation.hash = `token=${token}`;
  assert.equal(redactText(invitation.href).includes(token), false, "invitation authority must not survive redaction");
  assert.equal(isSensitiveValue(invitation.href), true);
  assert.equal(
    redactText(`open https://screenrig.ai/dashboard/#link=${token} now`),
    "open https://screenrig.ai/dashboard/#link=*** now",
  );
  assert.equal(
    redactText(`https://play.screenrig.ai/player/s/pub#provision=${token}`),
    "https://play.screenrig.ai/player/s/pub#provision=***",
  );
  // The origin stays legible so the operator can tell which link failed.
  assert.doesNotMatch(redactText(`#link=${token}`), /DDD/);
  assert.equal(isSensitiveValue(`https://screenrig.ai/dashboard/#link=${token}`), true);
  assert.equal(isSensitiveValue(`https://play.screenrig.ai/player/s/pub#provision=${token}`), true);
  assert.equal(isSensitiveValue("https://screenrig.ai/dashboard/"), false);
});

test("sensitive keys match embedded names, not only exact tokens", () => {
  for (const key of [
    "token",
    "extra_token",
    "access_token",
    "authorization",
    "password",
    "secret",
    "cookie",
    "session_cookie",
    "object_key",
    "signed_url",
    "completion_nonce",
    "upload_url",
    "image_bytes",
    "pixels",
    "private_key",
    "privateKey",
    "private_jwk",
    "device_code",
    "assertion",
    "nonce",
  ]) {
    assert.equal(isSensitiveKey(key), true, key);
  }
  assert.equal(isSensitiveKey("capture_id"), false);
  assert.equal(isSensitiveKey("code"), false);
  assert.equal(isSensitiveKey("primitive_id"), false);
});

test("user content and anonymous identifiers are not sensitive keys", () => {
  for (const key of ["prompt", "client_id", "email", "private", "private_note", "visibility_private"]) {
    assert.equal(isSensitiveKey(key), false, key);
  }
  const request = {
    prompt: "A lobby at dusk for owner@example.com",
    client_id: "screenrig-cli",
    email: "owner@example.com",
    token: "sr_live_identifier_secret",
  };
  assert.deepEqual(redactValue(request), {
    prompt: "A lobby at dusk for owner@example.com",
    client_id: "screenrig-cli",
    email: "owner@example.com",
    token: "sr_live_***",
  });
  assert.deepEqual(redactEvent({ message: "shot_1", details: request }), {
    message: "shot_1",
    details: { prompt: request.prompt, client_id: request.client_id, email: request.email },
  });
});

test("URL query values pass through; signatures and embedded passwords do not", () => {
  assert.equal(
    redactText("GET https://example.test/fonts.ttf?family=Inter&token_count=3 failed"),
    "GET https://example.test/fonts.ttf?family=Inter&token_count=3 failed",
  );
  assert.equal(
    redactText("GET https://storage.example.invalid/get?id=7&X-Amz-Signature=abc123&expires=60"),
    "GET https://storage.example.invalid/get?id=7&X-Amz-Signature=***&expires=60",
  );
  assert.equal(redactText("https://storage.example.invalid/get?signature=abc#frag"), "https://storage.example.invalid/get?signature=***#frag");
  assert.equal(redactText("https://user:hunter2@example.test/renderer.js"), "https://user:***@example.test/renderer.js");
  assert.equal(redactText("https://user@example.test:8443/a"), "https://user@example.test:8443/a");
});

test("sensitive values match embedded credentials, not only at the start", () => {
  assert.equal(isSensitiveValue("sr_live_identifier_secret"), true);
  assert.equal(isSensitiveValue("use sr_live_identifier_secret now"), true);
  assert.equal(isSensitiveValue("Authorization: Bearer secret-material"), true);
  assert.equal(isSensitiveValue("preview data:image/webp;base64,AAAA"), true);
  assert.equal(isSensitiveValue("https://example.invalid/get?X-Amz-Signature=abc"), true);
  assert.equal(isSensitiveValue("https://example.invalid/get?signature=abc"), true);
  assert.equal(isSensitiveValue("shot_1"), false);
  assert.equal(isSensitiveValue("cta.pressed"), false);
});

test("redactValue replaces extra secret keys", () => {
  assert.deepEqual(
    redactValue({
      object_key: "projects/acc/objects/obj",
      upload_url: "https://example.invalid/put",
      pixels: "data:image/webp;base64,AAAA",
      capture_id: "shot_1",
    }),
    {
      object_key: "***",
      upload_url: "***",
      pixels: "***",
      capture_id: "shot_1",
    },
  );
});

test("redactEvent omits tokens, pixels, authorization, and object keys", () => {
  const redacted = redactEvent({
    type: "screen.screenshot_ready",
    message: "shot_1",
    details: {
      capture_id: "shot_1",
      token: "sr_live_identifier_secret",
      extra_token: "sr_live_identifier_secret",
      authorization: "Bearer secret-material",
      pixels: "data:image/webp;base64,AAAA",
      object_key: "projects/acc/objects/obj",
      upload_url: "https://example.invalid/put?X-Amz-Signature=abc",
      completion_nonce: "nonce-value",
      signed_url: "https://example.invalid/get?signature=abc",
      note: "use sr_live_identifier_secret",
      code: "cta.pressed",
    },
  }) as { message: string; details: Record<string, unknown> };
  assert.equal(redacted.message, "shot_1");
  assert.deepEqual(redacted.details, { capture_id: "shot_1", code: "cta.pressed" });
});

test("enrollment client credentials are redacted by shape and idempotency keys by key", () => {
  for (const key of ["idempotency_key", "idempotency-key", "beta_key"]) assert.equal(isSensitiveKey(key), true, key);
  const client = `cli_${"Z".repeat(43)}`;
  const exchange = `xchg_${"Y".repeat(43)}`;
  assert.equal(redactText(`enrolling ${client} and ${exchange}`), "enrolling cli_*** and xchg_***");
  assert.equal(isSensitiveValue(client), true);
  assert.equal(isSensitiveValue(exchange), true);
  assert.equal(isSensitiveValue("cli_version"), false);
  assert.doesNotMatch(JSON.stringify(redactValue({ client_id: client, idempotency_key: "retry-key-value" })), /ZZZZ|retry-key-value/);
  // A plain client id is not a credential.
  assert.deepEqual(redactValue({ client_id: "screenrig-cli" }), { client_id: "screenrig-cli" });
});

test("redacts every screenRIG issued prefix and opaque credential shape", () => {
  const u43 = "A".repeat(43);
  const issuedPrefixes = [
    "srac_",
    "srdc_",
    "srde_",
    "srin_",
    "srlv_",
    "srsu_",
    "srfl_",
    "srsl_",
    "srtg_",
    "srkw_",
    "sr_cs_",
    "srscim_",
    "sr_dash_",
    "sac_",
    "agid_",
    "srp_",
  ];
  for (const prefix of issuedPrefixes) {
    const token = `${prefix}${u43}`;
    const result = redactTextDetected(`leaked ${token} here`);
    assert.equal(result.detected, true, prefix);
    assert.equal(result.value, `leaked ${prefix}*** here`, prefix);
    assert.equal(isSensitiveValue(token), true, prefix);
    assert.equal(redactTextDetected(result.value).detected, false, `idempotent ${prefix}`);
  }

  // Standard Webhooks whsec_ supports both Base64 (+/=) and Base64url characters.
  const whsecStd = `whsec_AbCdEf+/0123456789AbCdEf+/0123456789==`;
  assert.equal(redactText(`sig ${whsecStd}`), "sig whsec_***");
  assert.equal(isSensitiveValue(whsecStd), true);

  // Opaque shapes: srs_, srd_, srr_ (plain and dotted), rtkt_, dtok_ (plain, dotted, env-prefixed), sr_live_ (full and truncated).
  const opaqueCases: Array<[string, string]> = [
    [`srs_${u43}`, "srs_***"],
    [`srs_eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.sig1234567890abcdef`, "srs_***"],
    [`srd_${"B".repeat(22)}_${u43}`, "srd_***"],
    [`srr_1.${u43}`, "srr_***"],
    [`srr_${u43}`, "srr_***"],
    [`rtkt_${"a1b2c3d4".repeat(8)}`, "rtkt_***"],
    [`dtok_${"C".repeat(16)}.${u43}`, "dtok_***"],
    [`stage_dtok_${"C".repeat(16)}.${u43}`, "dtok_***"],
    [`qa_dtok_${"C".repeat(16)}.${u43}`, "dtok_***"],
    [`development_dtok_${"C".repeat(16)}.${u43}`, "dtok_***"],
    [`sr_live_truncatedlookup`, "sr_live_***"],
  ];
  for (const [sample, expected] of opaqueCases) {
    const result = redactTextDetected(`value=${sample} end`);
    assert.equal(result.detected, true, sample);
    assert.equal(result.value, `value=${expected} end`, sample);
    assert.equal(isSensitiveValue(sample), true, sample);
    assert.equal(redactTextDetected(result.value).detected, false, `idempotent ${sample}`);
  }

  // Length-bounded cli_ and xchg_ leave ordinary identifiers alone.
  for (const benign of ["cli_version", "cli_run", "xchg_short", "the sr_dash_ prefix"]) {
    assert.equal(redactTextDetected(benign).detected, false, benign);
    assert.equal(redactText(benign), benign);
  }
});

test("redacts JWTs across underscore boundaries, eyI headers, and all 7 screenRIG JWT header prefixes even when truncated or lowercased", () => {
  const b64 = (obj: Record<string, string>) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const sig = "S".repeat(32);

  // Underscore-prefixed JWT and eyI... header ({"1":...} encodes to eyIx...)
  const prefixedJwt = `custom_${b64({ alg: "EdDSA" })}.${b64({ sub: "a" })}.${sig}`;
  assert.equal(redactText(prefixedJwt), "custom_jwt_***");
  const eyIJwt = `${Buffer.from('{" 1":"a"}').toString("base64url")}.${b64({ sub: "a" })}.${sig}`;
  assert.ok(eyIJwt.startsWith("eyI"));
  assert.equal(redactText(`tok ${eyIJwt}`), "tok jwt_***");

  // All 7 screenRIG JWT algorithms/types: full, truncated (no dots), and lowercased.
  const combos: Array<[string, string]> = [
    ["EdDSA", "at+jwt"],
    ["EdDSA", "rt+jwt"],
    ["EdDSA", "capture+jwt"],
    ["ES384", "at+jwt"],
    ["ES384", "rt+jwt"],
    ["ES384", "capture+jwt"],
    ["HS384", "at+jwt"],
  ];
  for (const [alg, typ] of combos) {
    const header = b64({ alg, typ, kid: "k1" });
    const full = `${header}.${b64({ sub: "agt_1" })}.${sig}`;
    const truncated = header.slice(0, 44);
    const lowercased = truncated.toLowerCase();
    for (const variant of [full, truncated, lowercased]) {
      const result = redactTextDetected(`seen ${variant} here`);
      assert.equal(result.detected, true, `${alg}/${typ} ${variant}`);
      assert.equal(result.value, "seen jwt_*** here", `${alg}/${typ} ${variant}`);
      assert.equal(isSensitiveValue(variant), true, `${alg}/${typ} ${variant}`);
    }
  }
});

test("redacts Basic auth, form-encoded secrets, PEM private keys with hyphens, URL userinfo, and URL fragments", () => {
  const basicLong = Buffer.from("scl_demo:secret-value-12345").toString("base64");
  const basicMed = Buffer.from("user:pass").toString("base64");
  const basicShort = Buffer.from("u:p").toString("base64");
  assert.equal(redactText(`Basic ${basicLong}`), "Basic ***");
  assert.equal(redactText(`Basic ${basicMed}`), "Basic ***");
  assert.equal(redactText(`Authorization: Basic ${basicShort}`), "Authorization: Basic ***");
  // Ordinary prose with Basic must not be clobbered.
  for (const prose of ["Basic plan", "Basic authentication", "Basic Authentication", "Basic Configuration"]) {
    assert.equal(redactTextDetected(prose).detected, false, prose);
    assert.equal(redactText(prose), prose);
  }

  // Form-encoded secrets
  const form = "grant_type=refresh_token&password=hunter2&client_secret=cs123&refresh_token=rt456&access_token=at789&code_verifier=cv000&device_code=dc111";
  assert.equal(
    redactText(form),
    "grant_type=refresh_token&password=***&client_secret=***&refresh_token=***&access_token=***&code_verifier=***&device_code=***",
  );
  assert.equal(redactTextDetected(redactText(form)).detected, false);

  // PEM private key blocks including ML-DSA-87 (hyphens) and PGP PRIVATE KEY BLOCK, complete and truncated.
  const begin = "-----" + "BEGIN ";
  const end = "-----" + "END ";
  const mldsaPem = `${begin}ML-DSA-87 PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n${end}ML-DSA-87 PRIVATE KEY-----`;
  const pgpPem = `${begin}PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\n\nlQOYBGLtestbody\n${end}PGP PRIVATE KEY BLOCK-----`;
  const truncatedPgpPem = `${begin}PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\n\nlQOYBGLtestbodySecretCanary1234`;
  const lowercasePgpPem = `${begin.toLowerCase()}pgp private key block-----\nlQOYBGLlowerPgpCanary\n${end.toLowerCase()}pgp private key block-----`;
  const truncatedPem = `${begin}EC PRIVATE KEY-----\nMHcCAQEEIB1234567890ABCDEF`;
  const lowercasePem = "-----begin rsa private key-----\nlowercasecanary\n-----end rsa private key-----";
  assert.equal(redactText(`key:\n${mldsaPem}\ndone`), "key:\nprivate_key_***\ndone");
  assert.equal(redactText(`pgp:\n${pgpPem}\ndone`), "pgp:\nprivate_key_***\ndone");
  assert.equal(redactText(`cut ${truncatedPgpPem}`), "cut private_key_***");
  assert.equal(redactText(truncatedPgpPem).includes("SecretCanary1234"), false);
  assert.equal(redactText(lowercasePgpPem), "private_key_***");
  assert.equal(redactText(lowercasePgpPem).includes("lowerPgpCanary"), false);
  assert.equal(redactText(`cut ${truncatedPem}`), "cut private_key_***");
  assert.equal(redactTextDetected("private_key_***").detected, false);
  assert.equal(redactText(lowercasePem), "private_key_***");
  assert.equal(redactText(lowercasePem).includes("lowercasecanary"), false);

  // Scheme-less URL userinfo and all URL fragments (including #auth=)
  assert.equal(redactText("://admin:hunter2@db.example.invalid/app"), "://admin:***@db.example.invalid/app");
  for (const frag of ["fleet", "link", "screen", "token", "provision", "auth"]) {
    const url = `https://play.screenrig.ai/player/#${frag}=SecretFrag1234`;
    const redacted = redactText(url);
    assert.equal(redacted, `https://play.screenrig.ai/player/#${frag}=***`);
    assert.equal(isSensitiveValue(url), true, frag);
    assert.equal(redactTextDetected(redacted).detected, false, `idempotent #${frag}=`);
  }
  assert.equal(redactText("https://screenrig.ai/dashboard/#AUTH=UpperAuthSecret99"), "https://screenrig.ai/dashboard/#auth=***");
});

test("redacts JWK private fields in objects and JSON text without clobbering ordinary d/k fields", () => {
  const ecJwk = { kty: "EC", crv: "P-384", x: "pubX", y: "pubY", d: "privDValue" };
  const akpJwk = { kty: "AKP", alg: "ML-DSA-87", pub: "pubKey", priv: "privAkpValue" };
  const octJwk = { kty: "oct", k: "symKeyValue" };
  const rsaJwk = {
    kty: "RSA", n: "modN", e: "AQAB",
    d: "rsaD", p: "rsaP", q: "rsaQ", dp: "rsaDP", dq: "rsaDQ", qi: "rsaQI",
    oth: [{ r: "r1", d: "d1", t: "t1" }],
  };

  assert.deepEqual(redactValue(ecJwk), { kty: "EC", crv: "P-384", x: "pubX", y: "pubY", d: "***" });
  assert.deepEqual(redactValue(akpJwk), { kty: "AKP", alg: "ML-DSA-87", pub: "pubKey", priv: "***" });
  assert.deepEqual(redactValue(octJwk), { kty: "oct", k: "***" });
  assert.deepEqual(redactValue(rsaJwk), {
    kty: "RSA", n: "modN", e: "AQAB",
    d: "***", p: "***", q: "***", dp: "***", dq: "***", qi: "***", oth: "***",
  });
  assert.equal(redactValueDetected(ecJwk).detected, true);
  assert.equal(redactValueDetected(redactValue(ecJwk)).detected, false);

  // redactEvent omits private JWK fields while preserving public fields.
  assert.deepEqual(redactEvent(ecJwk), { kty: "EC", crv: "P-384", x: "pubX", y: "pubY" });
  assert.deepEqual(redactEvent(akpJwk), { kty: "AKP", alg: "ML-DSA-87", pub: "pubKey" });

  // Non-JWK objects containing d or k (SVG paths, coordinates, pagination keys) are NOT clobbered.
  const nonJwk = { x: 10, y: 20, d: "M0 0 L10 10", k: "page_2", p: 1, q: "search" };
  assert.deepEqual(redactValue(nonJwk), nonJwk);
  assert.equal(redactValueDetected(nonJwk).detected, false);
  assert.deepEqual(redactEvent(nonJwk), nonJwk);

  // JSON strings containing JWK private fields are redacted in redactText.
  const ecJson = JSON.stringify(ecJwk);
  const redactedEcJson = redactText(ecJson);
  assert.equal(redactedEcJson.includes("privDValue"), false);
  assert.equal(redactedEcJson.includes('"d":"***"'), true);
  assert.equal(redactTextDetected(redactedEcJson).detected, false);

  const rsaJson = JSON.stringify(rsaJwk);
  const redactedRsaJson = redactText(rsaJson);
  for (const secret of ["rsaD", "rsaP", "rsaQ", "rsaDP", "rsaDQ", "rsaQI", "r1", "d1"]) {
    assert.equal(redactedRsaJson.includes(secret), false, secret);
  }
  assert.equal(redactedRsaJson.includes('"n":"modN"'), true);

  // Truncated JSON without kty still redacts "priv" and 22+ base64url "d"/"k", leaving short non-JWK JSON alone.
  const longBase64 = "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A";
  assert.equal(redactText(`..."priv":"secretAkp"`), '..."priv":"***"');
  assert.equal(redactText(`..."d":"${longBase64}"`), '..."d":"***"');
  assert.equal(redactText(`..."k":"${longBase64}"`), '..."k":"***"');
  assert.equal(redactText(JSON.stringify(nonJwk)), JSON.stringify(nonJwk));
});

test("leak detection emits non-recursive security.leak_detected audit events without echoing secrets", () => {
  const seen: LeakDetectedEvent[] = [];
  const secret = `sr_cs_${"K".repeat(43)}`;
  const redacted = withLeakReporter((event) => {
    seen.push(event);
    // Re-entering redaction inside the reporter must never recurse infinitely.
    redactTextForSurface(`nested ${secret}`, "nested_surface");
  }, () => redactTextForSurface(`oops ${secret}`, "unit_test"));
  assert.equal(redacted, "oops sr_cs_***");
  assert.deepEqual(seen, [{ level: "error", event_code: "security.leak_detected", surface: "unit_test" }]);

  // redactEvent supports an explicit onLeak callback and returns detected status cleanly.
  const eventLeaks: LeakDetectedEvent[] = [];
  const cleaned = redactEvent({ note: `token ${secret}`, ok: "yes" }, { surface: "sse_event", onLeak: (e) => eventLeaks.push(e) });
  assert.deepEqual(cleaned, { ok: "yes" });
  assert.deepEqual(eventLeaks, [{ level: "error", event_code: "security.leak_detected", surface: "sse_event" }]);
  assert.equal(redactEventDetected({ ok: "yes" }).detected, false);
});

test("a credential after a JSON escape in JSON held as text is redacted and the escape kept", () => {
  const u43 = "A1b2C3d4".repeat(6).slice(0, 43);
  const jwt = `eyJ${"A".repeat(20)}.eyJ${"B".repeat(20)}.${"C".repeat(43)}`;
  const cases: Array<[string, string]> = [
    [`agid_${u43}`, "agid_***"],
    [`rtkt_${u43}`, "rtkt_***"],
    [`srs_${u43}${u43}`, "srs_***"],
    [`srr_1.${u43}`, "srr_***"],
    [`sac_${u43}`, "sac_***"],
    [`srd_${u43}`, "srd_***"],
    [`srp_${u43}`, "srp_***"],
    [`cli_${u43}`, "cli_***"],
    [`xchg_${u43}`, "xchg_***"],
    [`whsec_${u43}`, "whsec_***"],
    [`sr_live_${u43}`, "sr_live_***"],
    [jwt, "jwt_***"],
  ];
  for (const escape of ["\\n", "\\t", "\\r", "\\b", "\\f", "\\u003c", "\\u0026"]) {
    for (const [credential, masked] of cases) {
      const text = `{"msg":"line${escape}${credential}"}`;
      assert.equal(redactText(text), `{"msg":"line${escape}${masked}"}`, text);
      assert.equal(isSensitiveValue(text), true, text);
    }
  }
  // An escaped backslash then n is matched as backend matches it: the credential goes, the text before it stays.
  assert.equal(redactText(`x\\\\nagid_${u43}`), "x\\\\nagid_***");
  // A word glued to a prefix is still an ordinary identifier.
  for (const benign of ["myagid_x", `myagid_${u43}`, "foo_srs_abc", "u0026srs_x", "a1u0026srs_x"]) {
    assert.equal(redactText(benign), benign);
  }
});

test("digits and a colon or Basic before a credential do not leave its tail", () => {
  const u64 = "A1b2C3d4".repeat(8);
  assert.equal(redactText(`sess:123:srs_${u64}`), "sess:123:srs_***");
  const jwt = `eyJ${"A".repeat(20)}.payload_with_underscore.${"C".repeat(20)}_sig`;
  assert.equal(redactText(`Authorization-ish text Basic ${jwt}`), "Authorization-ish text Basic jwt_***");
});

test("redactText masks a dotted credential glued to a provider key prefix", () => {
  const secret = "Zq9Xk2LmN8pRt5Vw3Yb7Cd1Fg4Hj6Ks0QaUe8Io2Pl7";
  const payload = "eyJzdWIiOiJwYXlsb2FkLXBhcnQtb25lIn0";
  const signature = "c2lnbmF0dXJlLXBhcnQtdHdv";
  const credentials = [
    "srr_1." + secret,
    "dtok_AbCdEfGhIjKlMnOp." + secret,
    "stage_dtok_AbCdEfGhIjKlMnOp." + secret,
    "eyJhbGciOiJFUzM4NCIs." + payload + "." + signature,
  ];
  const windows = [secret.slice(0, 8), secret.slice(-8), payload.slice(-8), signature.slice(0, 8)];
  for (const third of ["", "sk-", "sk_live_", "sk_test_", "xoxb-", "xapp-"]) {
    for (const credential of credentials) {
      for (const head of ["", " ", '{"k":"', "token=", String.raw`\n`]) {
        const text = head + third + credential + " end";
        const got = redactText(text);
        for (const window of windows) {
          assert.ok(!(text.includes(window) && got.includes(window)), `redactText(${JSON.stringify(text)}) = ${JSON.stringify(got)} keeps ${window}`);
        }
      }
    }
  }
  assert.equal(redactText("foo_srr_1." + secret), "foo_srr_1." + secret);
});


test("redacts BI embed tickets, five-part JWEs, standalone RSA JWK members, and quoted assignments", () => {
  const mac = "M".repeat(24);
  const biTicket = `https://bi-screenrig.example/v/biv_test#t=v12.scr_123.rev_9.${mac}`;
  assert.equal(redactText(biTicket), "https://bi-screenrig.example/v/biv_test#t=***");
  assert.equal(isSensitiveValue(biTicket), true);
  assert.equal(redactText("https://example.test/#t=ordinary"), "https://example.test/#t=ordinary");

  const jwe = `eyJ${"A".repeat(20)}.${"K".repeat(22)}.${"I".repeat(16)}.${"C".repeat(24)}.${"T".repeat(20)}`;
  const directJwe = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..AA.Qg.AA";
  const directEmptyCiphertextJwe = `eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..${"I".repeat(16)}..${"T".repeat(22)}`;
  const eyIJwe = `${Buffer.from('{" alg":"dir","enc":"A256GCM"}').toString("base64url")}..${"I".repeat(16)}.${"C".repeat(20)}.${"T".repeat(22)}`;
  assert.ok(eyIJwe.startsWith("eyI"));
  for (const value of [jwe, directJwe, directEmptyCiphertextJwe, eyIJwe]) {
    const redacted = redactText(`compact ${value} end`);
    assert.equal(redacted, "compact jwt_*** end", value);
    assert.equal(isSensitiveValue(value), true, value);
    assert.equal(redactText(`custom_${value}`), "custom_jwt_***", value);
    assert.equal(redactText(`{"msg":"line\\n${value}"}`), '{"msg":"line\\njwt_***"}', value);
  }

  const rsaText = `{"p":"${"P".repeat(24)}","q":"${"Q".repeat(24)}","oth":[{"r":"${"R".repeat(24)}"}]}`;
  const rsaRedacted = redactText(rsaText);
  for (const marker of ["P".repeat(24), "Q".repeat(24), "R".repeat(24)]) assert.equal(rsaRedacted.includes(marker), false);
  assert.equal(redactText(`prefix "p":"${"A".repeat(20)}"`), `prefix "p":"${"A".repeat(20)}"`);
  assert.equal(redactText(`{"oth":"${"O".repeat(24)}"}`), `{"oth":"${"O".repeat(24)}"}`);
  assert.equal(redactText(`noncredential="KEEP_CANARY_1234567890"`), `noncredential="KEEP_CANARY_1234567890"`);
  const structured = redactValueDetected({ p: "P".repeat(24), q: "Q".repeat(24), oth: [{ r: "R".repeat(24) }] });
  assert.equal(structured.detected, true);
  assert.deepEqual(structured.value, { p: "***", q: "***", oth: "***" });

  for (const raw of [
    `"access_token": "ACCESS_TOKEN_CANARY_1234567890"`,
    `apikey="APIKEY_CANARY_1234567890"`,
    `'credential': 'CREDENTIAL_CANARY_1234567890'`,
    `credential=CREDENTIAL_CANARY_1234567890`,
    `"access_token":"ESCAPED_CANARY_1234567890\\\"TAIL"`,
  ]) {
    const redacted = redactText(raw);
    assert.equal(redacted.includes("CANARY_"), false, raw);
    assert.equal(isSensitiveValue(raw), true, raw);
  }
});

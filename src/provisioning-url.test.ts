import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { validateProvisioningUrls } from "./provisioning-url.js";

const screen = {
  content_access_generation: 1,
  created_at: "2026-08-15T17:00:00Z",
  id: "scr_test",
  public_id: "public-test",
  label: "Test",
  manifest_revision: 1,
  online: false,
  revision: 1,
  state: "pairing_pending" as const,
  updated_at: "2026-08-15T17:00:00Z",
};

test("validates /s/ and /player/s/ provisioning URLs on production, custom test origins and localhost", () => {
  for (const origin of ["https://play.screenrig.ai", "https://play.example.test", "http://play.screenrig.localhost:8088", "http://play.screenrig.localhost:18880"]) {
    assert.deepEqual(validateProvisioningUrls({
      screen,
      public_url: `${origin}/s/public-test`,
      provisioning_url: `${origin}/s/public-test#provision=${"A".repeat(43)}`,
      expires_at: "2026-08-15T17:10:00Z",
    }), {
      publicUrl: `${origin}/s/public-test`,
      provisioningUrl: `${origin}/s/public-test#provision=${"A".repeat(43)}`,
    });
    assert.deepEqual(validateProvisioningUrls({
      screen,
      public_url: `${origin}/player/s/public-test`,
      provisioning_url: `${origin}/player/s/public-test#provision=${"A".repeat(43)}`,
      expires_at: "2026-08-15T17:10:00Z",
    }), {
      publicUrl: `${origin}/player/s/public-test`,
      provisioningUrl: `${origin}/player/s/public-test#provision=${"A".repeat(43)}`,
    });
  }
});

test("withholds token leakage outside the exact fragment and mismatched targets", () => {
  for (const provisioning_url of [
    `https://play.screenrig.ai/player/s/other#provision=${"A".repeat(43)}`,
    `https://evil.invalid/s/public-test#provision=${"A".repeat(43)}`,
    `https://play.screenrig.ai/player/s/public-test?provision=${"A".repeat(43)}`,
  ]) {
    const checked = validateProvisioningUrls({
      screen,
      public_url: "https://play.screenrig.ai/player/s/public-test",
      provisioning_url,
      expires_at: "2026-08-15T17:10:00Z",
    });
    assert.ok("withheld" in checked && checked.withheld.length > 0, provisioning_url);
    assert.doesNotMatch(JSON.stringify(checked), /AAAA/);
  }
});

test("browser opener is argv-only and never enables a shell", async () => {
  const source = await readFile(new URL("../src/open-url.ts", import.meta.url), "utf8");
  assert.match(source, /shell:\s*false/);
  assert.doesNotMatch(source, /\bexec(?:File|Sync)?\s*\(/);
});

test("an opener counts as opened only when it exits 0 or keeps running, and never without a desktop", async () => {
  const { hasDesktop, spawnDetached } = await import("./open-url.js");
  assert.equal(hasDesktop("linux", {}), false);
  assert.equal(hasDesktop("linux", { WAYLAND_DISPLAY: "wayland-1" }), true);
  assert.equal(hasDesktop("darwin", {}), true);
  assert.equal(await spawnDetached(process.execPath, ["-e", "process.exit(3)"]), false);
  assert.equal(await spawnDetached(process.execPath, ["-e", "process.exit(0)"]), true);
  assert.equal(await spawnDetached("/nonexistent/opener", []), false);
  assert.equal(await spawnDetached(process.execPath, ["-e", "setTimeout(() => {}, 500)"], 50), true);
});

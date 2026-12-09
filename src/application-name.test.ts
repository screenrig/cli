import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeApplicationName } from "./application-name.js";

test("application name is trimmed and keeps Unicode as sent", () => {
  assert.equal(normalizeApplicationName(" Lobby board "), "Lobby board");
  assert.equal(normalizeApplicationName(" "), "");
  for (const name of ["Harbour Lane engineering — Fleet and usage lab", "Café", "東京 🖥️", "L'été (1) * — 100%", "😀".repeat(120)]) {
    assert.equal(normalizeApplicationName(name), name);
  }
});

test("application name rejects invalid Unicode, controls and over-limit scalar counts locally", () => {
  for (const name of ["😀".repeat(121), "a".repeat(121), "bad\ud800name", "bad\udfffname", "bad\nname", "bad\0name", "bad\u0085name", "bad\u007fname"]) {
    assert.throws(() => normalizeApplicationName(name), /120 Unicode characters/);
  }
});

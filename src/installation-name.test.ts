import assert from "node:assert/strict";
import { test } from "node:test";
import { installationName } from "./installation-name.js";

test("a new installation uses the client and only the first DNS label", () => {
  for (const [source, client] of [
    ["claude/screenrig", "Claude Code"], ["codex/marketplace", "Codex"], ["grok", "Grok"],
    ["hermes/catalog", "Hermes"], ["npm", "CLI"], [undefined, "CLI"], ["unknown", "CLI"],
  ] as const) {
    assert.equal(installationName({}, source, () => "Office-2.example.org"), `${client} · Office-2`);
  }
});

test("privacy and cloud settings avoid reading the hostname", () => {
  let reads = 0;
  const read = () => { reads++; return "office"; };
  assert.equal(installationName({ SCREENRIG_NO_HOSTNAME: "1" }, "codex", read), undefined);
  assert.equal(installationName({ CODESPACES: "true" }, "codex", read), "Codex · Cloud");
  assert.equal(installationName({ CLOUD_SHELL: "true" }, "npm", read), "CLI · Cloud");
  assert.equal(reads, 0);
});

test("unusable machine labels leave naming to the server", () => {
  for (const host of ["", "localhost.localdomain", "192.168.1.1", "ip-10-1-2-3", "sandbox", "f2c9f0102c89",
    "work-846dcbb66d-p79z4", "bad hostname", "screenrig-agent", "desk\n", "a".repeat(64)]) {
    assert.equal(installationName({}, "codex", () => host), undefined, host);
  }
  assert.equal(installationName({}, "codex", () => { throw Error("unknown"); }), undefined);
});

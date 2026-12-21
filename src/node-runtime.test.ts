import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { nodeRuntimeSupported } from "./node-runtime.js";

test("only patched Node release lines can execute the CLI", () => {
  for (const version of ["20.19.0", "22.11.0", "22.23.5", "23.9.0", "24.22.3", "24.23.0", "25.9.0", "26.13.1", "26.14.0", "26.15.0-rc.1", "invalid"]) {
    assert.equal(nodeRuntimeSupported(version), false, version);
  }
  for (const version of ["22.24.0", "22.25.0", "24.24.0", "24.25.0", "26.15.0", "26.16.0", "27.0.0"]) {
    assert.equal(nodeRuntimeSupported(version), true, version);
  }
});

test("an affected runtime stops before CLI command execution", () => {
  const entry = new URL("./bin.js", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `Object.defineProperty(process.versions, "node", {value: "24.23.0"}); await import(${JSON.stringify(entry)});`],
    { encoding: "utf8" });
  assert.equal(result.status, 69, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires Node.js 22\.24\.0\+, 24\.24\.0\+, or 26\.15\.0\+/);
});

#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isProductVersion, isReleaseVersion, npmVersion, resolvePackVersion } from "./calver.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

// Windows command shims cannot be spawned without a shell. Invoke npm's JS
// entry point with this Node runtime so paths and arguments need no shell quoting.
const npm = process.platform === "win32" ? process.execPath : "npm";
const npmArgs = process.platform === "win32"
  ? [process.env.npm_execpath || path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
  : [];

function run(args, options = {}) {
  const result = spawnSync(npm, [...npmArgs, ...args], { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")}: ${result.stderr?.trim() || result.stdout?.trim() || `exit ${result.status}`}`);
  }
  return result;
}

function successfulEnvelope(args, cwd, environment) {
  const result = run(["exec", "--loglevel=error", "--offline", "--yes=false", "--", "screenrig", "--json", ...args], {
    cwd,
    env: environment,
  });
  if (result.stderr) throw new Error(`${args.join(" ")}: stderr must stay empty`);
  const envelope = JSON.parse(result.stdout);
  if (envelope.ok !== true) throw new Error(`${args.join(" ")}: installed CLI returned a failure envelope`);
  return envelope;
}

// Never repack here. Exercise the exact artifact that the next job will use.
const [mode, input, value, ...extra] = process.argv.slice(2);
const registry = mode === "--spec";
const expectedVersion = registry ? /^screenrig@(.+)$/.exec(input)?.[1]
  : mode === "--archive" ? value : resolvePackVersion({ cwd: root });
if (extra.length || (registry
  ? !isReleaseVersion(expectedVersion) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)
  : mode !== undefined && (mode !== "--archive" || !input || !isProductVersion(value)))) {
  throw new Error("usage: check-npm-install.mjs [--archive FILE CALVER | --spec screenrig@CALVER SHA512-SRI]");
}
const versionOnNpm = npmVersion(expectedVersion);
const spec = registry ? `screenrig@${versionOnNpm}` : path.resolve(input || path.join(root, "screenrig-cli.tgz"));

const temporary = await mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "screenrig-npm-install."));
try {
  const cache = path.join(temporary, "npm-cache");
  const consumer = path.join(temporary, "consumer");
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, "package.json"),
    `${JSON.stringify({ name: "screenrig-clean-install-smoke", version: "0.0.0", private: true }, null, 2)}\n`,
  );

  const environment = { ...process.env, NPM_CONFIG_CACHE: cache };
  delete environment.SCREENRIG_VERSION;
  const options = { cwd: consumer, env: environment };
  await writeFile(path.join(consumer, ".npmrc"), "audit=false\nfund=false\nignore-scripts=true\n", "utf8");
  run(["install", "--ignore-scripts", "--no-fund", "--no-audit", ...(registry
    ? ["--registry=https://registry.npmjs.org/", "--prefer-online"] : ["--offline"]), spec], options);
  const lock = JSON.parse(await readFile(path.join(consumer, "package-lock.json"), "utf8"));
  const entry = lock.packages?.["node_modules/screenrig"];
  if (!entry || entry.version !== versionOnNpm || Object.keys(lock.packages).length !== 2) {
    throw new Error("clean install must contain only the exact bundled screenrig package");
  }
  if (registry) {
    if (entry.integrity !== value || entry.resolved !== `https://registry.npmjs.org/screenrig/-/screenrig-${versionOnNpm}.tgz`) {
      throw new Error("installed registry archive differs from the approved release");
    }
    // Verify registry signatures and provenance using npm's trust roots.
    const audit = run(["audit", "signatures", "--registry=https://registry.npmjs.org/"], options);
    process.stdout.write(audit.stdout);
  }

  const version = successfulEnvelope(["version"], consumer, environment);
  if (version.data?.version !== expectedVersion) {
    throw new Error(`installed CLI returned version ${version.data?.version}; expected ${expectedVersion}`);
  }
  successfulEnvelope(["help", "playlist", "validate"], consumer, environment);
  const playlistFile = path.join(temporary, "playlist.json");
  await writeFile(playlistFile, JSON.stringify({ name: "Offline validation", pages: [{ id: "page", canvas: { width: 1920, height: 1080, background: "#000000FF" }, transition: { type: "crossfade", duration_ms: 200 }, advance: { mode: "application", max_ms: 60000 }, primitives: [{ id: "app", primitive: "application", release_id: "rel_EXAMPLE", controller: true, rect: { x: 0, y: 0, width: 1920, height: 1080 }, layer: 0, content_fit: "fill" }] }] }));
  successfulEnvelope(["playlist", "validate", playlistFile], consumer, environment);
} finally {
  await rm(temporary, { recursive: true, force: true });
}

process.stdout.write(`clean npm install smoke passed for screenrig@${versionOnNpm} (CLI ${expectedVersion})\n`);

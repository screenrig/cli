import { constants, rmSync } from "node:fs";
import { access, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The CLI syncs what it saves, and tests save thousands of small files at once.
// On a disk they queue for its journal, which took most of a run, so test
// directories live in memory where the system has a place for that.
const MEMORY = "/dev/shm";
let base: Promise<string> | undefined;
const made: string[] = [];

async function testBase(): Promise<string> {
  try {
    await access(MEMORY, constants.W_OK);
    return MEMORY;
  } catch {
    const local = path.join(ROOT, ".tmp");
    await mkdir(local, { recursive: true });
    return local;
  }
}

/** A directory for one test, removed when the test file's process ends. */
export async function testTemp(prefix: string): Promise<string> {
  if (base === undefined) {
    base = testBase();
    process.once("exit", () => {
      for (const directory of made) rmSync(directory, { recursive: true, force: true });
    });
  }
  const directory = await mkdtemp(path.join(await base, `screenrig-cli-${prefix}`));
  made.push(directory);
  return directory;
}

// Unix socket paths top out near 107 bytes, which a checkout under a long
// worktree path (autodev items) exceeds. A socket goes in a short directory
// under the OS temp dir instead of `.tmp/`; the caller removes it.
export async function testSocketDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

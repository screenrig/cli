import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export async function testTemp(prefix: string): Promise<string> {
  const base = path.join(ROOT, ".tmp");
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

// Unix socket paths top out near 107 bytes, which a checkout under a long
// worktree path (autodev items) exceeds. A socket goes in a short directory
// under the OS temp dir instead of `.tmp/`; the caller removes it.
export async function testSocketDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

#!/usr/bin/env node
// A namespace import: a runtime too old for the CLI must still reach the message below.
import * as nodeModule from "node:module";
import { NODE_RUNTIME_REQUIREMENT, nodeRuntimeSupported } from "./node-runtime.js";

// Let Node drain stdout/stderr before terminating. Forced process.exit can
// truncate large JSON envelopes when output is piped to another process.
if (!nodeRuntimeSupported(process.versions.node)) {
  process.stderr.write(`ScreenRig requires ${NODE_RUNTIME_REQUIREMENT}; upgrade the active node runtime, then retry.\n`);
  process.exitCode = 69;
} else {
  // Keep compiled code on disk between invocations (Node's cache directory
  // under the OS temporary directory). The CLI loads after this, so a static
  // import of it would be compiled before the cache is on.
  nodeModule.enableCompileCache?.();
  const { run } = await import("./main.js");
  process.exitCode = await run();
}

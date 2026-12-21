import type { NormalizedProblem } from "./envelope.js";
import { CliError } from "./problems.js";
import type { CliRuntime } from "./runtime.js";

/** One fixed-window disclosure from the API's comma-separated RateLimit header. */
export function rateLimitWindow(member: string) {
  const match = /^\s*"([a-z0-9-]+)";r=(\d+);t=(\d+)\s*$/.exec(member);
  if (!match) return undefined;
  const remaining = Number(match[2]), seconds = Number(match[3]);
  if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  return { scope: match[1]!, remaining, seconds };
}

/** Only a uniquely exhausted policy identifies a local limit. Never retain response headers. */
export class RateLimitError extends CliError {
  readonly scope?: string;
  constructor(problem: NormalizedProblem, header: string | undefined) {
    super(problem);
    const windows = header?.split(",").map(rateLimitWindow);
    if (!windows || windows.some(window => !window)) return;
    const exhausted = windows.filter(window => window?.remaining === 0);
    if (exhausted.length === 1) this.scope = exhausted[0]?.scope;
  }
}

export interface ReadTiming {
  runtime?: Pick<CliRuntime, "now" | "sleep">;
  timeoutMs?: number;
}

/** Retry a safe read once, only on an explicit short hold that fits the caller's wait. */
export async function readWithRetryAfter<T>(timing: ReadTiming, read: () => Promise<T>): Promise<T> {
  const { runtime, timeoutMs } = timing;
  const deadline = runtime && timeoutMs ? runtime.now().getTime() + timeoutMs : Infinity;
  try {
    return await read();
  } catch (error) {
    const seconds = error instanceof CliError && error.problem.status === 429 ? error.problem.retry_after_seconds : undefined;
    if (!runtime || seconds === undefined || !Number.isSafeInteger(seconds) || seconds < 0 || seconds > 60
      || runtime.now().getTime() + seconds * 1000 >= deadline) throw error;
    await runtime.sleep(seconds * 1000);
    if (runtime.now().getTime() >= deadline) throw error;
    return read();
  }
}

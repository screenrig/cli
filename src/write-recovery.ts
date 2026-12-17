import { assertProjectCredential, projectConfigFor, withProjectConfig } from "./project-state.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { assertSignIn, defaultConfigDir, type ConfigFs, readConfigFile, sameCredential, withConfigLock, writeConfigAtomic, type ResolvedConfig, type ScreenRigConfig } from "./config.js";
import { accessClaims } from "./oauth.js";
import { isValidIdempotencyKey, newIdempotencyKey } from "./ids.js";
import { configError, usageError } from "./problems.js";
import type { CliRuntime } from "./runtime.js";
import type { TransportRequest } from "./transport/types.js";

interface PendingWrite { fingerprint: string; key: string; reused: boolean }
type Ledger = NonNullable<ScreenRigConfig["pending_writes"]>;
// Server replay records last 24 hours. Stop earlier rather than silently
// replaying a mutation after the server may have forgotten its key.
const SAFE_REPLAY_MS = 23 * 60 * 60 * 1000;
const commandGroups = ["kv", "context", "feedback", "support", "operations", "app", "playlist", "media", "screen", "project", "invitations", "dashboard", "webhooks", "notifications", "alerts", "source", "connection"];
const commandActions = ["copy", "move", "create", "update", "delete", "upload", "set", "put", "assign", "pair", "unpair", "clear", "toast", "screenshot", "reload", "restart", "cancel", "submit", "set-timezone", "archive", "unarchive", "rotate-public-id", "tag", "bug", "feature", "rename", "revoke", "reset-sign-in", "rotate-secret", "test", "schedule", "takeover", "ack", "snooze", "mute", "unmute", "refresh", "promote", "restore", "version", "connect"];
function safeCommand(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parts = value.split(" ");
  return parts.length === 2 && commandGroups.includes(parts[0]!) && commandActions.includes(parts[1]!) ? value : null;
}

function ledger(config: ScreenRigConfig): Ledger {
  const value = config.pending_writes === undefined ? {} : config.pending_writes;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.entries(value).some(([hash, entry]) => !/^[a-f0-9]{64}$/.test(hash) ||
        !entry || typeof entry.idempotency_key !== "string" || !isValidIdempotencyKey(entry.idempotency_key) ||
        typeof entry.created_at !== "string" || !Number.isFinite(Date.parse(entry.created_at)))) {
    throw configError("Pending write recovery state is invalid; no request was sent.");
  }
  return value;
}

// Service configs are often mounted read-only. Keep their recovery files
// separate so a logout or a secret rotation cannot lose an unresolved write.
function recoveryStore(resolved: ResolvedConfig, fs: ConfigFs) {
  const client = resolved.serviceClientId;
  const file = client
    ? path.join(defaultConfigDir(fs), "service-writes", createHash("sha256")
      .update(JSON.stringify([path.resolve(resolved.configPath), resolved.apiUrl, client])).digest("hex") + ".json")
    : resolved.configPath;
  return {
    file,
    async read(): Promise<ScreenRigConfig | undefined> {
      const current = await readConfigFile(resolved.configPath, fs);
      if (!client && !current?.service_client) return current;
      assertSignIn(current, resolved.signInKey);
      if (!client || client !== current?.service_client?.client_id) throw configError("The saved service client changed.");
      const saved = await readConfigFile(file, fs);
      return { api_url: resolved.apiUrl, pending_writes: saved?.pending_writes };
    },
  };
}

/** Per-invocation coordinator. Only hashes, keys, timestamps and command names reach disk. */
export class WriteRecovery {
  private readonly touched = new Map<string, PendingWrite>();
  constructor(private readonly resolved: ResolvedConfig, private readonly runtime: CliRuntime, private readonly command?: string,
    private readonly originalToken = resolved.token) {}

  private async update<T>(work: (config: ScreenRigConfig, pending: Ledger) => T): Promise<T> {
    const fs = { ...this.runtime.fs, settings: this.runtime.settings, homedir: this.runtime.homedir };
    const store = recoveryStore(this.resolved, fs);
    return withConfigLock(store.file, fs,
      { sleep: this.runtime.sleep, now: () => this.runtime.now().getTime() }, async () => {
        const stored = await store.read();
        const config = stored ? this.resolved.identityWriteScope
          ? { ...stored, token: stored.identity_token, pending_writes: stored.identity_writes }
          : projectConfigFor(stored, this.resolved) : undefined;
        if (!config) {
          throw configError("Agent credential changed during write recovery; retry with the current installation.");
        }
        // Project creation is an identity write and refreshes its own subset
        // before finishing. That rotation must not strand its recovery key.
        if (this.resolved.serviceClientId) {
          const publicReset = this.command === "dashboard reset-sign-in" && !this.resolved.token;
          if (!publicReset && this.resolved.serviceClientId !== accessClaims(this.resolved.token)?.clientId) throw configError("The saved service client changed.");
        } else if (this.command === "project create") {
          if (!sameCredential(config.token ?? config.identity_token, this.resolved.token, "identity")) {
            throw configError("The sign-in changed during project creation. Retry with the current sign-in.");
          }
        } else assertProjectCredential(config, this.resolved);
        const pending = ledger(config);
        const result = work(config, pending);
        const { pending_writes: _old, ...rest } = config;
        if (this.resolved.identityWriteScope) {
          const { identity_writes: _old, ...global } = stored!;
          await writeConfigAtomic(store.file, { ...global, ...(Object.keys(pending).length ? { identity_writes: pending } : {}) }, fs);
        } else {
          await writeConfigAtomic(store.file,
            withProjectConfig(stored!, this.resolved, { ...rest, ...(Object.keys(pending).length ? { pending_writes: pending } : {}) }), fs);
        }
        return result;
      });
  }

  /**
   * `supersede` names a write whose request is derived from a fresh read (for
   * example a tag edit guarded by the revision just read). Its fingerprint
   * includes that derived guard, so a rerun after an ambiguous failure reads a
   * new revision and fingerprints differently. The earlier entry is then
   * obsolete: its guard names a revision that is no longer current, so its
   * replay could only fail. Entries sharing the same `supersede` hash with a
   * different fingerprint are dropped instead of lingering as orphans.
   */
  async prepare(request: Omit<TransportRequest, "headers"> & { headers?: Record<string, string> }, requestedKey?: string, supersede?: string): Promise<PendingWrite> {
    const headers = Object.entries(request.headers ?? {})
      .filter(([name]) => !["x-request-id", "idempotency-key"].includes(name.toLowerCase()))
      .map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => a!.localeCompare(b!));
    const body = request.body === undefined ? undefined : request.body instanceof Uint8Array
      ? request.body : typeof request.body === "string" ? request.body : JSON.stringify(request.body);
    const fingerprintFor = (credential: string | undefined) => {
      const hash = createHash("sha256").update(JSON.stringify([
        this.resolved.apiUrl, credential, request.method, request.path,
        Object.entries(request.query ?? {}).sort(), headers, body === undefined ? "absent" : "present",
      ]));
      if (body !== undefined) hash.update(body);
      return hash.digest("hex");
    };
    // The project ledger isolates targets. Renewing access within that
    // project must not give a lost write a second idempotency key.
    const claims = accessClaims(this.resolved.token);
    const holder = claims?.sid ? `grant:${claims.sid}` : claims?.clientId ? `client:${claims.clientId}` : this.resolved.token;
    const fingerprint = fingerprintFor(holder);
    const legacyFingerprint = fingerprintFor(this.originalToken);
    const scope = supersede === undefined ? undefined : createHash("sha256")
      .update(JSON.stringify([this.resolved.apiUrl, holder, "supersede", supersede])).digest("hex");
    const pending = await this.update((_config, entries) => {
      if (scope) {
        for (const [other, entry] of Object.entries(entries)) {
          if (other !== fingerprint && other !== legacyFingerprint && entry.supersede === scope) delete entries[other];
        }
      }
      // Recover creations saved by a released CLI before grant-bound keys.
      const existing = entries[fingerprint] ?? entries[legacyFingerprint];
      const reuse = existing && (!requestedKey || requestedKey === existing.idempotency_key);
      if (reuse && this.runtime.now().getTime() - Date.parse(existing.created_at) >= SAFE_REPLAY_MS) {
        throw usageError("This unresolved write is older than the safe replay window. Run screenrig recovery list and inspect the resource before using screenrig recovery reconcile ID or explicitly supplying a new --idempotency-key for a reconciled write.");
      }
      if (!existing && Object.keys(entries).length >= 256) {
        throw configError("Too many unresolved writes. Run screenrig recovery list, inspect the remote outcome, then use screenrig recovery reconcile ID before starting another mutation.");
      }
      const key = reuse ? existing.idempotency_key : requestedKey ?? newIdempotencyKey();
      if (legacyFingerprint !== fingerprint) delete entries[legacyFingerprint];
      entries[fingerprint] = reuse ? existing : { idempotency_key: key, created_at: this.runtime.now().toISOString(),
        ...(safeCommand(this.command) ? { command: safeCommand(this.command)! } : {}),
        ...(scope ? { supersede: scope } : {}) };
      return { fingerprint, key, reused: Boolean(reuse) };
    });
    this.touched.set(fingerprint, pending);
    return pending;
  }

  async clear(pending: PendingWrite): Promise<void> {
    if (!pending.reused) await this.update((_config, entries) => {
      if (entries[pending.fingerprint]?.idempotency_key === pending.key) delete entries[pending.fingerprint];
    });
    this.touched.delete(pending.fingerprint);
  }

  get hasPending(): boolean { return this.touched.size > 0; }

  async finish(): Promise<void> {
    if (!this.touched.size) return;
    await this.update((_config, entries) => {
      for (const pending of this.touched.values()) {
        if (entries[pending.fingerprint]?.idempotency_key === pending.key) delete entries[pending.fingerprint];
      }
    });
    this.touched.clear();
  }
}


/** Public recovery identifiers bind one saved generation without exposing its key. */
function recoveryId(fingerprint: string, entry: Ledger[string]): string {
  return "wr_" + createHash("sha256").update(JSON.stringify([fingerprint, entry.idempotency_key, entry.created_at])).digest("hex");
}

export interface RecoveryEntry {
  scope?: "identity";
  id: string;
  command: string | null;
  created_at: string;
  replay_expires_at: string;
  replay_status: "within_window" | "expired";
}

function describeEntry(fingerprint: string, entry: Ledger[string], now: number): RecoveryEntry {
  const expiry = Date.parse(entry.created_at) + SAFE_REPLAY_MS;
  return {
    id: recoveryId(fingerprint, entry),
    command: safeCommand(entry.command),
    created_at: entry.created_at,
    replay_expires_at: new Date(expiry).toISOString(),
    replay_status: now >= expiry ? "expired" : "within_window",
  };
}

/** Local-only management; never replays or undoes a remote mutation. */
export async function manageWriteRecovery(
  resolved: ResolvedConfig, runtime: CliRuntime, action: "list" | "show" | "reconcile", id?: string,
): Promise<RecoveryEntry[]> {
  if (action !== "list" && (!id || !/^wr_[a-f0-9]{64}$/.test(id))) {
    throw usageError("Use a recovery ID returned by screenrig recovery list.");
  }
  const fs = { ...runtime.fs, settings: runtime.settings, homedir: runtime.homedir };
  // A service client has one project. Its writes always use its own file,
  // even when the caller repeats the --project-id used on the original write.
  if (resolved.serviceClientId) resolved = { ...resolved, projectId: undefined };
  const store = recoveryStore(resolved, fs);
  return withConfigLock(store.file, fs,
    { sleep: runtime.sleep, now: () => runtime.now().getTime() }, async () => {
      const stored = await store.read();
      const config = stored ? projectConfigFor(stored, resolved) : undefined;
      const pending = ledger(config ?? { api_url: resolved.apiUrl });
      const globalPending = ledger({ api_url: resolved.apiUrl, pending_writes: stored?.identity_writes });
      const entries = Object.entries(pending).map(([fingerprint, entry]) => describeEntry(fingerprint, entry, runtime.now().getTime()));
      entries.push(...Object.entries(globalPending).map(([fingerprint, entry]) => ({ ...describeEntry(fingerprint, entry, runtime.now().getTime()), scope: "identity" as const })));
      entries.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      if (action === "list") return entries;
      const entry = entries.find(entry => entry.id === id);
      if (!entry) throw usageError("Recovery entry is no longer pending. Run screenrig recovery list for current IDs; nothing was changed.");
      if (action === "reconcile") {
        const globalFingerprint = Object.keys(globalPending).find(hash => recoveryId(hash, globalPending[hash]!) === id);
        if (globalFingerprint) {
          delete globalPending[globalFingerprint];
          const { identity_writes: _old, ...rest } = stored!;
          await writeConfigAtomic(store.file, { ...rest, ...(Object.keys(globalPending).length ? { identity_writes: globalPending } : {}) }, fs);
          return [entry];
        }
        const fingerprint = Object.keys(pending).find(hash => recoveryId(hash, pending[hash]!) === id)!;
        delete pending[fingerprint];
        const { pending_writes: _old, ...rest } = config!;
        await writeConfigAtomic(store.file,
          withProjectConfig(stored!, resolved, { ...rest, ...(Object.keys(pending).length ? { pending_writes: pending } : {}) }), fs);
      }
      return [entry];
    });
}

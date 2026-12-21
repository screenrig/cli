import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import type { AgentCapability } from "./adapters/protocol.js";
import { accessClaims, type StoredServiceClient } from "./oauth.js";
import { isResourceID } from "./generated/resource-ids.js";
    import path from "node:path";
    import type { OperationLogger } from "./log/types.js";
    import { configError } from "./problems.js";
    import type { HostSettings } from "./host-settings.js";

    /** Captured at first enrollment so a retry survives a change of machine or plugin. */
    export interface EnrollmentInstallation {
      name?: string;
      install_source?: string;
      platform: string;
      version: string;
    }

    export interface ScreenRigConfig {
      api_url: string;
      token?: string;
      /** Project IDs carried by the current access token, not directory memberships. */
      token_projects?: string[];
      /** Global identity; never used as an implicit project credential. */
      identity_token?: string;
      /** Identity-scoped creates made without a current project. */
      identity_writes?: ScreenRigConfig["pending_writes"];
      /** Credentials and retry state scoped by verified project ID. */
      projects?: Record<string, StoredProjectState>;
      organization_id?: string;
      organization_name?: string;
      /** Path to an already-listening AF_UNIX socket for NDJSON operation logs. */
      log_socket?: string;
      project_id?: string;
      project_name?: string;
      agent_id?: string;
      last_agent?: {
        id: string;
        name: string;
        agent_type: string;
        capabilities: AgentCapability[];
        state: "revoked";
        revoked_at?: string;
      };
      enrollment?: {
        client_id: string;
        idempotency_key: string;
        installation?: EnrollmentInstallation;
        /** Exact trimmed contact address retained only until enrollment verifies. */
        email?: string;
        /**
         * AgentID claim code bound to this enrollment's idempotency key so a
         * resume redeems the identical claim. Never printed in errors or JSON.
         */
        agentid_claim?: string;
        /** Project name bound to this enrollment's idempotency key by an earlier CLI; read when resuming, no longer set. */
        project_name?: string;
        organization?: string;
        /** Data region of the organization this enrollment creates, chosen once like the organization. */
        data_region?: "us" | "ca" | "eu" | "apac";
        /**
         * Enrollment purpose chosen once. A resumed enrollment reuses it so the
         * same idempotency key cannot change intent into a conflicting request.
         */
        intent?: "advertising" | "signage";
        /**
         * Website setup code (upper-case XXXX-XXXX) chosen once. A resumed
         * enrollment sends it again so the same idempotency key carries the
         * identical request body.
         */
        setup_code?: string;
        /**
         * The credential format this enrollment asked for, fixed with its
         * idempotency key. A pending enrollment without it starts again under
         * a new key.
         */
        credential_format?: "oauth";
      };
      screen_provision?: {
        idempotency_key: string;
        label?: string;
        folder_id?: string;
      };
      browser_setup?: {
        idempotency_key: string;
        code: string;
      };
      /** Pending ordinary writes: hashes, keys, timestamps and command names; never payloads. */
      pending_writes?: Record<string, { idempotency_key: string; created_at: string; command?: string; supersede?: string }>;
      /**
       * The OAuth grant: the rotating refresh token of this installation's
       * session. One current access token lives in `token`; `token_projects` records its subset.
       */
      oauth?: OAuthGrantState;
      /** A device login waiting for approval. The device code is a secret: it is sent only to the token endpoint. */
      login?: PendingLogin;
      /** Set by logout, so the next command names screenrig login. */
      signed_out_at?: string;
      /** A service client this config signs in as; set by screenrig login --client-id. */
      service_client?: StoredServiceClient;
      updated_at?: string;
    }

    export interface OAuthGrantState {
      /** The authorization server that issued the grant; checked apart from the API origin. */
      issuer: string;
      client_id: string;
      refresh_token: string;
      /** Unix seconds when the refresh family ends at the latest. */
      refresh_expires_at?: number;
      /** Whether the grant carries identity access (project list and create). */
      identity?: boolean;
      /** A refresh in flight: all retries of that rotation reuse its request_id. */
      refresh_request?: { request_id: string; from: string; started_at: string; projects?: string[] };
    }

    export interface PendingLogin {
      /** The resume handle. It holds no secret. */
      id: string;
      issuer: string;
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
      expires_at: string;
      interval: number;
      access: "read" | "propose" | "manage";
      project_id?: string;
      /** The login adds a project to this installation's existing grant. */
      extends_grant?: boolean;
    }

    export type StoredProjectState = Pick<ScreenRigConfig,
      "token" | "project_name" | "organization_id" | "organization_name" |
      "screen_provision" | "browser_setup" | "pending_writes">;

    export const DEFAULT_API_URL = "https://api.screenrig.ai";
    export const LOCAL_DEV_API_URL = "http://api.screenrig.localhost:18880";

    export interface DirLockFs {
      mkdir: typeof mkdir;
      open: typeof open;
      rename: typeof rename;
      rm: typeof rm;
      stat: typeof stat;
    }

    export interface ConfigFs extends DirLockFs {
      chmod: typeof chmod;
      homedir: () => string;
      settings: HostSettings;
      logger?: OperationLogger;
    }

    const DEFAULT_CONFIG_NAME = "config.json";
    const LOCAL_DEV_CONFIG_NAME = "config.local-dev.json";

    export function defaultConfigDir(fsLike: Pick<ConfigFs, "homedir" | "settings">): string {
      const xdg = fsLike.settings.XDG_CONFIG_HOME;
      if (xdg && xdg.length > 0) {
        return path.join(xdg, "screenrig");
      }
      if (process.platform === "win32") {
        const appdata = fsLike.settings.APPDATA;
        if (appdata && appdata.length > 0) {
          return path.join(appdata, "screenrig");
        }
      }
      return path.join(fsLike.homedir(), ".config", "screenrig");
    }

    export async function defaultConfigPath(
      fsLike: Pick<ConfigFs, "homedir" | "settings" | "stat">,
    ): Promise<string> {
      const fromEnv = fsLike.settings.SCREENRIG_CONFIG;
      if (fromEnv && fromEnv.length > 0) {
        return fromEnv;
      }
      return path.join(defaultConfigDir(fsLike), DEFAULT_CONFIG_NAME);
    }

    // Node synthesizes 0666 or 0444 on Windows. These bits say nothing about the file's ACL.
    export function isWorldOrGroupReadable(mode: number, platform = process.platform): boolean {
      return platform !== "win32" && (mode & 0o077) !== 0;
    }

    async function fsyncDir(dir: string, fsLike: ConfigFs): Promise<void> {
      const handle = await fsLike.open(dir, "r");
      try {
        await handle.sync();
      } catch {
        // Directory fsync is best-effort on filesystems that reject it.
      } finally {
        await handle.close();
      }
    }

    export async function readConfigFile(
      configPath: string,
      fsLike: ConfigFs,
      options: { repair?: boolean } = {},
    ): Promise<ScreenRigConfig | undefined> {
      return withConfigLog(fsLike, "config.read", configPath, async () => {
      let info;
      try {
        info = await fsLike.stat(configPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return undefined;
        }
        throw err;
      }
      if (isWorldOrGroupReadable(info.mode)) {
        if (!options.repair) {
          throw configError(
            `Refusing to read group/world-readable config at ${configPath}`,
            {
              command: `screenrig doctor --repair-config --config ${configPath}`,
              reason: "Repair permissions to user-only (0600) before reading the token file.",
            },
          );
        }
        await fsLike.chmod(configPath, 0o600);
      }
      const handle = await fsLike.open(configPath, "r");
      try {
        const raw = await handle.readFile("utf8");
        const parsed = JSON.parse(raw) as ScreenRigConfig;
        if (!parsed || typeof parsed !== "object") {
          throw configError("Config file is not a JSON object.");
        }
        return parsed;
      } catch (err) {
        if (err instanceof SyntaxError) {
          throw configError(`Config file is not valid JSON: ${configPath}`);
        }
        throw err;
      } finally {
        await handle.close();
      }
      });
    }

    /**
     * Keep `log_socket` across rewrites that build a fresh object. Spread
     * `current` first when the rest of the file should survive; use this when
     * the write is intentionally sparse (enrollment pending, disconnect).
     */
    export function preserveLogSocket(
      current: ScreenRigConfig | undefined,
      next: ScreenRigConfig,
    ): ScreenRigConfig {
      const fromNext = typeof next.log_socket === "string" ? next.log_socket.trim() : "";
      const fromCurrent = typeof current?.log_socket === "string" ? current.log_socket.trim() : "";
      const logSocket = fromNext || fromCurrent;
      if (logSocket) {
        return { ...next, log_socket: logSocket };
      }
      if ("log_socket" in next) {
        const { log_socket: _omit, ...rest } = next;
        return rest;
      }
      return next;
    }

    async function withConfigLog<T>(
      fsLike: Pick<ConfigFs, "logger">,
      op: string,
      configPath: string,
      work: () => Promise<T>,
    ): Promise<T> {
      const logger = fsLike.logger;
      if (!logger?.enabled) {
        return work();
      }
      return logger.withLocal({ op, message: op, config_path: configPath }, async (span) => {
        try {
          const result = await work();
          span.finish({ outcome: "ok", config_path: configPath });
          return result;
        } catch (err) {
          span.error(err, { config_path: configPath });
          throw err;
        }
      });
    }

    export async function writeConfigAtomic(
      configPath: string,
      config: ScreenRigConfig,
      fsLike: ConfigFs,
    ): Promise<void> {
      return withConfigLog(fsLike, "config.write", configPath, async () => {
      const dir = path.dirname(configPath);
      await fsLike.mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await fsLike.chmod(dir, 0o700);
      } catch {
        // chmod after mkdir is best-effort when umask already produced 0700.
      }
      const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
      const body = `${JSON.stringify(config, null, 2)}\n`;
      try {
        const handle = await fsLike.open(tmp, "w", 0o600);
        try {
          await handle.writeFile(body, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fsLike.chmod(tmp, 0o600);
        await fsLike.rename(tmp, configPath);
        await fsLike.chmod(configPath, 0o600);
        // Windows cannot open a directory for fsync. The file was synced before rename.
        if (process.platform !== "win32") await fsyncDir(dir, fsLike);
      } catch (err) {
        await fsLike.rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
      });
    }

    export interface ConfigLockOptions {
      sleep: (ms: number) => Promise<void>;
      now: () => number;
      retryMs?: number;
      staleMs?: number;
      maxWaitMs?: number;
      /** Whether the lock owner's process still runs. */
      isAlive?: (pid: number) => boolean;
    }

    interface LockOwner {
      pid: number;
      nonce: string;
      acquired_at: number;
    }

    const LOCK_OWNER_FILE = "owner.json";

    function processAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    }

    async function readLockOwner(lockPath: string, fsLike: DirLockFs): Promise<LockOwner | undefined> {
      let handle;
      try {
        handle = await fsLike.open(path.join(lockPath, LOCK_OWNER_FILE), "r");
      } catch {
        return undefined;
      }
      try {
        const owner = JSON.parse(await handle.readFile("utf8")) as Partial<LockOwner>;
        return typeof owner.pid === "number" && typeof owner.nonce === "string" && typeof owner.acquired_at === "number"
          ? { pid: owner.pid, nonce: owner.nonce, acquired_at: owner.acquired_at } : undefined;
      } catch {
        return undefined;
      } finally {
        await handle.close();
      }
    }

    async function writeLockOwner(lockPath: string, owner: LockOwner, fsLike: DirLockFs): Promise<void> {
      const handle = await fsLike.open(path.join(lockPath, LOCK_OWNER_FILE), "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(owner), "utf8");
      } finally {
        await handle.close();
      }
    }

    /**
     * Reclaim a dead or stale directory lock under a side `.reclaim` lock,
     * re-verifying inside the side lock so two racers cannot evict a freshly
     * acquired live lock.
     */
    export async function reclaimDirectoryLock(
      lockPath: string,
      fsLike: DirLockFs,
      options: {
        now: () => number;
        staleMs: number;
        isAlive: (pid: number) => boolean;
        verify: () => Promise<boolean>;
      },
    ): Promise<boolean> {
      const reclaimLockPath = `${lockPath}.reclaim`;
      const reclaimNonce = randomBytes(16).toString("hex");
      let acquiredReclaim = false;
      try {
        await fsLike.mkdir(reclaimLockPath, { mode: 0o700 });
        acquiredReclaim = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        const reclaimOwner = await readLockOwner(reclaimLockPath, fsLike);
        if (reclaimOwner) {
          if (!options.isAlive(reclaimOwner.pid)) {
            const abandonedReclaim = `${reclaimLockPath}.stale.${randomBytes(8).toString("hex")}`;
            await fsLike.rename(reclaimLockPath, abandonedReclaim).catch(() => undefined);
            await fsLike.rm(abandonedReclaim, { recursive: true, force: true }).catch(() => undefined);
          }
        } else {
          const reclaimInfo = await fsLike.stat(reclaimLockPath).catch(() => undefined);
          if (reclaimInfo && options.now() - reclaimInfo.mtimeMs > options.staleMs) {
            const abandonedReclaim = `${reclaimLockPath}.stale.${randomBytes(8).toString("hex")}`;
            await fsLike.rename(reclaimLockPath, abandonedReclaim).catch(() => undefined);
            await fsLike.rm(abandonedReclaim, { recursive: true, force: true }).catch(() => undefined);
          }
        }
        return false;
      }

      try {
        try {
          await writeLockOwner(reclaimLockPath, { pid: process.pid, nonce: reclaimNonce, acquired_at: options.now() }, fsLike);
        } catch (writeErr) {
          if ((writeErr as NodeJS.ErrnoException).code === "ENOENT") {
            return false;
          }
          throw writeErr;
        }
        if (!(await options.verify())) {
          return false;
        }
        const abandoned = `${lockPath}.stale.${randomBytes(8).toString("hex")}`;
        try {
          await fsLike.rename(lockPath, abandoned);
          await fsLike.rm(abandoned, { recursive: true, force: true });
          return true;
        } catch (reclaimError) {
          const code = (reclaimError as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "EEXIST" && code !== "ENOTEMPTY") {
            throw reclaimError;
          }
          return false;
        }
      } finally {
        if (acquiredReclaim) {
          const current = await readLockOwner(reclaimLockPath, fsLike);
          if (!current || current.nonce === reclaimNonce) {
            await fsLike.rm(reclaimLockPath, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }
    }

    /**
     * Serialize explicit enrollment across CLI processes. The lock lives beside
     * the durable config, never in a replaceable plugin/cache directory.
     */
    export async function withConfigLock<T>(
      configPath: string,
      fsLike: ConfigFs,
      options: ConfigLockOptions,
      callback: () => Promise<T>,
    ): Promise<T> {
      return withConfigLog(fsLike, "config.lock", configPath, async () => {
        const dir = path.dirname(configPath);
        const lockPath = `${configPath}.lock`;
        await fsLike.mkdir(dir, { recursive: true, mode: 0o700 });
        await fsLike.chmod(dir, 0o700).catch(() => undefined);
        return withDirectoryLock(lockPath, fsLike, options,
          () => configError(`Timed out waiting for the credential lock at ${lockPath}.`), callback);
      });
    }

    /** The caller owns the parent directory and its permissions. */
    export async function withDirectoryLock<T>(
      lockPath: string,
      fsLike: DirLockFs,
      options: ConfigLockOptions,
      busy: () => Error,
      callback: () => Promise<T>,
    ): Promise<T> {
      const retryMs = options.retryMs ?? 50;
      const staleMs = options.staleMs ?? 180_000;
      // A delayed replay may need two minute-long OAuth attempts plus I/O.
      const maxWaitMs = options.maxWaitMs ?? 180_000;
      const started = options.now();

      const isAlive = options.isAlive ?? processAlive;
      const nonce = randomBytes(16).toString("hex");

      while (true) {
        try {
          await fsLike.mkdir(lockPath, { mode: 0o700 });
          await writeLockOwner(lockPath, { pid: process.pid, nonce, acquired_at: options.now() }, fsLike);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
            throw err;
          }
          const owner = await readLockOwner(lockPath, fsLike);
          if (owner) {
            if (!isAlive(owner.pid)) {
              const expectedNonce = owner.nonce;
              const reclaimed = await reclaimDirectoryLock(lockPath, fsLike, {
                now: options.now,
                staleMs,
                isAlive,
                verify: async () => {
                  const current = await readLockOwner(lockPath, fsLike);
                  return current !== undefined && current.nonce === expectedNonce && !isAlive(current.pid);
                },
              });
              if (reclaimed) {
                continue;
              }
            }
            // Never displace a live process: it may still rotate and save the
            // shared refresh token. A timeout belongs to the waiter alone.
          } else {
            // A lock without an owner file comes from an older CLI, or is a
            // moment from getting one: its age alone decides.
            try {
              const info = await fsLike.stat(lockPath);
              if (options.now() - info.mtimeMs > staleMs) {
                const reclaimed = await reclaimDirectoryLock(lockPath, fsLike, {
                  now: options.now,
                  staleMs,
                  isAlive,
                  verify: async () => {
                    if (await readLockOwner(lockPath, fsLike)) {
                      return false;
                    }
                    const current = await fsLike.stat(lockPath).catch(() => undefined);
                    return current !== undefined
                      && current.mtimeMs === info.mtimeMs
                      && current.ino === info.ino
                      && (info.birthtimeMs === undefined || current.birthtimeMs === info.birthtimeMs)
                      && options.now() - current.mtimeMs > staleMs;
                  },
                });
                if (reclaimed) {
                  continue;
                }
              }
            } catch (statError) {
              if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
                throw statError;
              }
              continue;
            }
          }
          if (options.now() - started >= maxWaitMs) {
            throw busy();
          }
          await options.sleep(retryMs);
        }
      }

      try {
        return await callback();
      } finally {
        // Release only this holder's lock: one reclaimed by another process is theirs now.
        const owner = await readLockOwner(lockPath, fsLike);
        if (owner?.nonce === nonce) {
          await fsLike.rm(lockPath, { recursive: true, force: true });
        }
      }
    }

    export interface ResolvedConfig {
      apiUrl: string;
      /** The sign-in this invocation resolved, stable across access-token rotations. */
      signInKey?: string;
      serviceClientId?: string;
      token?: string;
      projectId?: string;
      projectName?: string;
      organizationId?: string;
      organizationName?: string;
      identityToken?: string;
      /** Invocation-only scope; never persisted as project authority. */
      identityWriteScope?: boolean;
      agentId?: string;
      enrollment?: ScreenRigConfig["enrollment"];
      login?: PendingLogin;
      lastAgent?: ScreenRigConfig["last_agent"];
      /** Logout or an ended session left no credential: the next step is screenrig login. */
      signedOut?: boolean;
      /** The config holds only a project or identity token from before sign-in: the next step is screenrig login. */
      retiredCredential?: boolean;
      configPath: string;
      logSocket?: string;
      source: {
        apiUrl: "flag" | "setting" | "config" | "local-dev" | "default";
        token: "config" | "none";
      };
    }

    export async function validateLogSocketPath(
      value: unknown,
      fsLike: Pick<ConfigFs, "stat">,
    ): Promise<string | undefined> {
      if (value === undefined || value === null) {
        return undefined;
      }
      if (typeof value !== "string") {
        throw configError("log_socket must be a string path to an already-listening Unix socket.");
      }
      const socketPath = value.trim();
      if (socketPath.length === 0) {
        return undefined;
      }
      try {
        const info = await fsLike.stat(socketPath);
        if (info.isDirectory()) {
          throw configError(`log_socket is a directory: ${socketPath}. Set it to a Unix socket path whose consumer is already listening.`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return socketPath;
        }
        throw err;
      }
      return socketPath;
    }

    function holdsCredential(file: ScreenRigConfig): boolean {
      return Boolean(file.service_client || file.token || file.identity_token || file.oauth?.refresh_token || file.login?.device_code
        || Object.values(file.projects ?? {}).some((project) => project?.token));
    }

    /** A project or identity token from before sign-in. The API refuses it, so it is never sent. */
    export function isRetiredCredential(token: string | undefined): boolean {
      return typeof token === "string" && token.startsWith("sr_live_");
    }

    function holdsRetiredCredential(file: ScreenRigConfig): boolean {
      return [file.token, file.identity_token, ...Object.values(file.projects ?? {}).map((project) => project?.token)].some(isRetiredCredential);
    }

    function parsedOrigin(value: string): URL {
      try {
        return new URL(value);
      } catch {
        throw configError(`API URL ${JSON.stringify(value)} is not a valid URL.`);
      }
    }

    /** Plain http is allowed only to this machine: localhost, *.localhost and loopback addresses. */
    function loopbackHost(hostname: string): boolean {
      return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
    }

    /**
     * A stored credential is bound to the API origin it was issued for. It is
     * never sent to another origin chosen by --api-url or SCREENRIG_API_URL,
     * and never over plain http beyond this machine.
     */
    export function assertCredentialOrigin(file: ScreenRigConfig | undefined, apiUrl: string, issuedFor: string): void {
      const target = parsedOrigin(apiUrl);
      if (target.protocol !== "https:" && !(target.protocol === "http:" && loopbackHost(target.hostname))) {
        throw configError(`API URL ${target.origin} is not HTTPS. ScreenRig sends credentials only over HTTPS, or plain http to localhost.`, {
          command: "screenrig doctor",
          reason: "Shows the configured API origin. Use an https:// API URL.",
        });
      }
      if (!file || !holdsCredential(file)) return;
      const issued = parsedOrigin(issuedFor);
      // The grant's issuer is bound on its own: an api_url edit never redirects a refresh token.
      for (const issuer of [file.oauth?.issuer, file.login?.issuer]) {
        if (issuer !== undefined && parsedOrigin(issuer).origin !== target.origin) {
          throw configError(`This config holds a sign-in issued by ${parsedOrigin(issuer).origin}; it is never sent to ${target.origin}. Nothing was sent.`, {
            command: "screenrig --config PATH ...",
            reason: `Use a separate --config for ${target.origin}.`,
          });
        }
      }
      if (issued.origin !== target.origin) {
        throw configError(`This config holds a credential issued for ${issued.origin}; it is never sent to ${target.origin}. Nothing was sent.`, {
          command: "screenrig --config PATH ...",
          reason: `Drop --api-url and SCREENRIG_API_URL to use ${issued.origin}, or use a separate --config for ${target.origin}.`,
        });
      }
    }

    export async function resolveConfig(options: {
      flags: Record<string, string | boolean>;
      fs: ConfigFs;
      repair?: boolean;
    }): Promise<ResolvedConfig> {
      const configPath =
        (typeof options.flags.config === "string" && options.flags.config) ||
        (await defaultConfigPath(options.fs));
      const file = await readConfigFile(configPath, options.fs, { repair: options.repair });
      const flagApi = typeof options.flags["api-url"] === "string" ? options.flags["api-url"] : undefined;
      const envApi = options.fs.settings.SCREENRIG_API_URL;

      const localDevProfile = path.basename(configPath) === LOCAL_DEV_CONFIG_NAME;
      let apiUrl = localDevProfile ? LOCAL_DEV_API_URL : DEFAULT_API_URL;
      let apiSource: ResolvedConfig["source"]["apiUrl"] = localDevProfile ? "local-dev" : "default";
      const storedApiUrl = file?.api_url?.replace(/\/+$/, "");
      if (storedApiUrl && (!localDevProfile || storedApiUrl !== DEFAULT_API_URL)) {
        apiUrl = storedApiUrl;
        apiSource = "config";
      }
      if (envApi) {
        apiUrl = envApi;
        apiSource = "setting";
      }
      if (flagApi) {
        apiUrl = flagApi;
        apiSource = "flag";
      }

      // A config without api_url was written for the default origin, so its credential is bound there.
      assertCredentialOrigin(file, apiUrl, localDevProfile && (storedApiUrl === undefined || storedApiUrl === DEFAULT_API_URL)
        ? LOCAL_DEV_API_URL : storedApiUrl ?? DEFAULT_API_URL);

      let token: string | undefined;
      let tokenSource: ResolvedConfig["source"]["token"] = "none";
      const selectedId = typeof options.flags["project-id"] === "string" ? options.flags["project-id"] : file?.project_id;
      if (options.flags["project-id"] !== undefined && !isResourceID(selectedId, "project")) throw configError("--project-id must be a project ID from project list.");
      const selected = selectedId && selectedId !== file?.project_id ? file?.projects?.[selectedId] : file;

      const usable = (value: string | undefined) => isRetiredCredential(value) ? undefined : value;
      const selectedToken = usable(file?.token);
      const identityToken = usable(file?.identity_token);
      if (selectedToken || identityToken) {
        token = selectedToken ?? identityToken;
        tokenSource = "config";
      }
      const logSocket = await validateLogSocketPath(file?.log_socket, options.fs);
      return {
        signInKey: signInKey(file),
        serviceClientId: file?.service_client?.client_id,
        apiUrl: apiUrl.replace(/\/+$/, ""),
        token,
        projectId: selectedId,
        projectName: selected?.project_name,
        organizationId: selected?.organization_id,
        organizationName: selected?.organization_name,
        identityToken,
        agentId: file?.agent_id,
        enrollment: file?.enrollment,
        login: file?.login,
        lastAgent: file?.last_agent,
        ...(file?.signed_out_at ? { signedOut: true } : {}),
        ...(file && !file.oauth && holdsRetiredCredential(file) ? { retiredCredential: true } : {}),
        configPath,
        logSocket,
        source: { apiUrl: apiSource, token: tokenSource },
      };
    }

    /** Only a local race guard. The issuer remains responsible for authentication. */
    export function signInKey(file: ScreenRigConfig | undefined): string {
      const token = file?.token ?? file?.identity_token;
      const grant = file?.oauth;
      const holder = grant
        ? [grant.issuer, grant.client_id, accessClaims(token)?.sid ?? accessClaims(grant.refresh_token)?.sid ?? grant.refresh_token]
        : file?.service_client ?? token;
      return createHash("sha256").update(JSON.stringify([file?.api_url, holder])).digest("hex");
    }

    export function assertSignIn(file: ScreenRigConfig | undefined, key: string | undefined): void {
      if (key !== undefined && key !== signInKey(file)) {
        throw configError("The stored sign-in changed during this command. Check screenrig agent status before continuing.");
      }
    }

    /**
     * Whether two stored credentials are the same authority. An access token
     * is its grant (sid) and, for a project credential, its project, so a
     * refresh by another process is not a change of credential; any other
     * value is its exact self.
     */
    export function sameCredential(a: string | undefined, b: string | undefined, kind: "project" | "identity" = "project"): boolean {
      if (a === b) return true;
      const left = accessClaims(a);
      const right = accessClaims(b);
      // A grant's tokens share its sid; a service client's share its client_id.
      const holder = (claims: typeof left) => claims?.sid ?? (claims?.clientId ? `client:${claims.clientId}` : undefined);
      if (!left || !right || !holder(left) || holder(left) !== holder(right)) return false;
      return kind === "identity" || (left.projects || right.projects ? JSON.stringify(Object.keys(left.projects ?? {}).sort()) === JSON.stringify(Object.keys(right.projects ?? {}).sort()) : left.prj === right.prj);
    }

    /** Whether this installation holds a credential at all. */
    export function hasToken(token: string | undefined): boolean {
      return typeof token === "string" && token.length > 0;
    }

    /**
     * Presence of a credential, for stdout. Every part of a live token is
     * secret, including the lookup segment, so no shape, prefix, or suffix of
     * the stored value is reported here.
     */
    export function describeTokenPresence(token: string | undefined): string {
      return hasToken(token) ? "present" : "(none)";
    }

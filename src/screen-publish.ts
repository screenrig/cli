import { isResourceID, type ResourceIDKind } from "./generated/resource-ids.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { requireCapability } from "./project-capabilities.js";
import { isWorldOrGroupReadable, reclaimDirectoryLock } from "./config.js";
import { ApiClient } from "./client.js";
import { cardUid, validatePlaylistCards } from "./cards.js";
import { rateLimitWindow, readWithRetryAfter } from "./rate-limits.js";
import { newIdempotencyKey } from "./ids.js";
import { quotedRevision } from "./if-match.js";
import { isAdSlotPage } from "./playlist-authoring.js";
import { flatPrimitives } from "./playlist-write-validation.js";
import { CliError, makeProblem, timeoutError, usageError } from "./problems.js";
import { manifestUpgradeOf } from "./screen-manifest-upgrade.js";
import { pendingReviewOf, reviewNoteHeaders } from "./reviews.js";
import { playlistWarningItems, type PlaylistWarningItem } from "./playlist-warnings.js";
import type { Review } from "./adapters/protocol.js";
import type { CliRuntime } from "./runtime.js";

type Resource = { id: string; revision: number; playlist_id?: string };
/** A review this publish opened: identity only, never the proposed content. */
export interface PublishReview { id: string; kind: string; state: string; url: string }
interface Journal {
  version: 1; created_at: number; fingerprint: string; create_key: string; assign_key: string; playlist?: Resource; assigned?: boolean;
  /** Saved-card params snapshot at authoring; dynamic data has its own revision. */
  cards?: Pick<Resource, "id" | "revision">[];
  /** The assignment became a review: nothing is on glass until a person approves it. */
  proposed?: boolean; reviews?: PublishReview[];
  /** What the server said about the playlist this publish created (a page the Player web app cannot frame), kept so a rerun reports it again. */
  warnings?: PlaylistWarningItem[];
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function publishCards(document: any) {
  const saved = new Set<string>(), inline = new Set<string>();
  for (const page of document.pages ?? []) for (const { primitive: item } of flatPrimitives(page.primitives)) {
    if (item.primitive !== "card" || typeof item.card !== "string") continue;
    if (/^(?:(?:stage|qa|development)_)?crd_/.test(item.card)) saved.add(cardUid(item.card));
    else inline.add(item.card);
  }
  return { saved, inline };
}

async function savedCardRevisions(
  ids: ReadonlySet<string>, projectId: string, singleProject: boolean, read: (path: string) => Promise<unknown>,
): Promise<Pick<Resource, "id" | "revision">[]> {
  // Cards have no ids filter. For a larger set, try one page of project
  // summaries, never a walk through the project's unrelated saved cards.
  const revisions = new Map<string, number | undefined>();
  if (ids.size >= 8 && singleProject) {
    const page = await read("/api/cards") as { items?: (Resource & { project_id: string })[] };
    const items = page?.items;
    if (Array.isArray(items)) for (const item of items) {
      if (!ids.has(item?.id)) continue;
      const valid = !revisions.has(item.id) && item.project_id === projectId && Number.isSafeInteger(item.revision) && item.revision >= 1;
      revisions.set(item.id, valid ? item.revision : undefined);
    }
  }
  // The remaining cards are read at once; the list keeps id order.
  return Promise.all([...ids].sort().map(async (id) => {
    let revision = revisions.get(id);
    if (revision === undefined) {
      const card = await read(`/api/cards/${id}`) as Resource | undefined;
      if (card?.id !== id || !Number.isSafeInteger(card.revision) || card.revision < 1) throw usageError("Server response has invalid card identity or revision.");
      revision = card.revision;
    }
    return { id, revision };
  }));
}
function resource(value: unknown, kind: ResourceIDKind): Resource {
  const item = value as Resource;
  if (!item || typeof item.id !== "string" || !isResourceID(item.id, kind) || !Number.isSafeInteger(item.revision) || item.revision < 1) throw usageError("Server response has invalid resource identity or revision.");
  return item;
}
/** A stale --expect-rev is a precondition failure (412, exit 6), like every other revision check. */
function staleRevision(detail: string, revision: number): never {
  throw new CliError(makeProblem("revision_conflict", "Publish needs reconciliation", 412, detail, { current_revision: revision }));
}
function conflict(detail: string, revision?: number): never {
  throw new CliError(makeProblem("resource_conflict", "Publish needs reconciliation", 409, detail, { current_revision: revision }));
}

type PlaybackReason = "not_waited" | "screen_offline" | "playlist_not_effective" | "playback_failed" | "playback_pending";
export interface PlaybackResult {
  /** The Player acknowledged this playlist revision as the one on glass. */
  playing: boolean;
  reason?: PlaybackReason;
  online: boolean;
  /** Manifest upgrade state from the screen read model. */
  state?: string;
  code?: string;
  missing_page_count?: number;
  effective_playlist_id?: string;
  waited_ms: number;
}

/**
 * Where playback stands for one freshly assigned playlist. It is playing once
 * the Player acknowledges the desired manifest and that manifest is this
 * playlist. Offline screens, another effective playlist (takeover or schedule)
 * and a failed upgrade cannot change within a short wait, so they end it.
 */
function playbackOf(screen: any, playlist: Resource): Omit<PlaybackResult, "waited_ms"> & { final: boolean } {
  const upgrade = manifestUpgradeOf(screen);
  const online = screen?.online === true;
  const effective = typeof screen?.effective_playlist?.id === "string" ? screen.effective_playlist.id as string : undefined;
  const detail = {
    online,
    ...(upgrade ? { state: upgrade.state } : {}),
    ...(typeof upgrade?.code === "string" ? { code: upgrade.code } : {}),
    ...(typeof upgrade?.missing_page_count === "number" ? { missing_page_count: upgrade.missing_page_count } : {}),
    ...(effective ? { effective_playlist_id: effective } : {}),
  };
  const active = upgrade?.active_playlist;
  if (upgrade?.desired_revision && upgrade.active_revision === upgrade.desired_revision
    && active?.id === playlist.id && active.revision >= playlist.revision) return { playing: true, final: true, ...detail };
  if (effective && effective !== playlist.id) return { playing: false, final: true, reason: "playlist_not_effective", ...detail };
  if (!online) return { playing: false, final: true, reason: "screen_offline", ...detail };
  if (upgrade?.state === "failed") return { playing: false, final: true, reason: "playback_failed", ...detail };
  return { playing: false, final: false, reason: "playback_pending", ...detail };
}

async function awaitPlayback(options: {
  client: ApiClient; runtime: CliRuntime; screenId: string; playlist: Resource; screen: unknown;
  wait: { timeoutMs: number; pollMs: number }; progress?: (stage: string, state?: string) => void;
}): Promise<PlaybackResult> {
  const started = options.runtime.now().getTime();
  const poll = () => options.client.call({ method: "GET", path: `/api/screens/${options.screenId}` });
  let screen = options.screen;
  let reported: string | undefined | null = null;
  for (;;) {
    const { final, ...playback } = playbackOf(screen, options.playlist);
    const waited_ms = options.runtime.now().getTime() - started;
    if (!playback.playing && playback.state !== reported) options.progress?.("assigned", reported = playback.state);
    if (final || waited_ms + options.wait.pollMs > options.wait.timeoutMs) return { ...playback, waited_ms };
    await options.runtime.sleep(options.wait.pollMs);
    // The last scheduled poll can fall on the deadline. Only a hold that still fits may extend it.
    const remaining = started + options.wait.timeoutMs - options.runtime.now().getTime();
    screen = (await (remaining > 0
      ? readWithRetryAfter({ runtime: options.runtime, timeoutMs: remaining }, poll)
      : poll())).body;
  }
}

/** Multi-request publishing is resumable, not atomic. The journal holds no playlist content; its warnings name only the pages the server flagged. */
export async function publishScreen(options: {
  client: ApiClient; runtime: CliRuntime; configPath: string; apiUrl: string;
  screenId: string; revision?: string; document: any; requestedKey?: string; timeoutMs?: number;
  /** Screenrig-Review-Note for the person who reviews a proposed publish. */
  note?: string;
  /** Wait for the Player to show the playlist; omit to return after assignment. */
  wait?: { timeoutMs: number; pollMs: number };
  progress?: (stage: string, state?: string) => void;
}) {
  const { client, screenId, document } = options;
  const expected = options.revision === undefined ? undefined : Number(options.revision.replaceAll('"', ''));
  const project = (await client.call({ method: "GET", path: "/api/project" })).body as { id?: string } | undefined;
  if (typeof project?.id !== "string" || project.id.length === 0) throw usageError("Project identity is missing.");
  // Only a signage/publish-capable project may place adslot pages.
  const pages = document.pages;
  if (Array.isArray(pages) && pages.some(isAdSlotPage)) {
    await requireCapability(client, "signage.publish", "screen publish with adslot pages", {
      command: "screenrig project capabilities",
      reason: "Read the project's effective capabilities before publishing an ad-bearing playlist; an advertising-only project cannot publish playlists.",
    });
  }
  const { saved, inline } = publishCards(document);
  const fingerprint = digest(JSON.stringify([options.apiUrl, project.id, screenId, expected, document, options.requestedKey ?? ""]));
  const directory = path.join(path.dirname(options.configPath), "publishes");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const journalPath = path.join(directory, `${fingerprint}.json`);
  // A dead local process can be recovered without expiring an active publisher's lock.
  const lockPath = `${journalPath}.lock`;
  const lockNonce = randomUUID();
  const lockFs = { mkdir, open, rename, rm, stat };
  const isPidAlive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (probe) { return (probe as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  let acquiredLock = false;
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      acquiredLock = true;
      await writeFile(path.join(lockPath, "nonce"), lockNonce, { mode: 0o600 });
      await writeFile(path.join(lockPath, "pid"), String(process.pid), { mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let dead = false;
      let expectedPidText = "";
      let expectedNonce: string | undefined;
      let expectedStat: Awaited<ReturnType<typeof stat>> | undefined;
      try {
        expectedStat = await stat(lockPath);
        expectedPidText = await readFile(path.join(lockPath, "pid"), "utf8");
        expectedNonce = await readFile(path.join(lockPath, "nonce"), "utf8").catch(() => undefined);
        const pid = Number(expectedPidText);
        if (Number.isSafeInteger(pid) && pid > 0) {
          dead = !isPidAlive(pid);
        }
      } catch { /* An initializing or incomplete lock is never stolen. */ }
      if (!dead || attempt > 0) throw usageError(`Publish is already running or has an incomplete lock at ${lockPath}. Confirm no publisher is running before removing an incomplete lock.`);
      const reclaimed = await reclaimDirectoryLock(lockPath, lockFs, {
        now: () => options.runtime.now().getTime(),
        staleMs: 180_000,
        isAlive: isPidAlive,
        verify: async () => {
          const currentStat = await stat(lockPath).catch(() => undefined);
          if (!currentStat || !expectedStat) return false;
          if (currentStat.ino !== expectedStat.ino || currentStat.mtimeMs !== expectedStat.mtimeMs) return false;
          const currentPidText = await readFile(path.join(lockPath, "pid"), "utf8").catch(() => undefined);
          if (currentPidText !== expectedPidText) return false;
          const currentNonce = await readFile(path.join(lockPath, "nonce"), "utf8").catch(() => undefined);
          if (expectedNonce !== undefined && currentNonce !== expectedNonce) return false;
          const pid = Number(currentPidText);
          return Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid);
        },
      });
      if (!reclaimed) throw usageError("Publish lock changed; retry the same command.");
    }
  }
  let state: Journal | undefined;
  let currentCards: Journal["cards"];
  const projectId = project.id;
  let publishAfter = 0;
  const read = async (path: string) => {
    const { headers, body } = await readWithRetryAfter(options, () => client.call({ method: "GET", path }));
    // After the saved-card reads, validation still fetches one schema per
    // distinct inline type before create, assign and verify. Reads run at
    // once, so the latest deadline any of them reports holds; one already
    // past delays nothing.
    for (const member of headers.ratelimit?.split(",") ?? []) {
      const window = rateLimitWindow(member);
      if (window && (window.scope === "api-request-org-minute" || window.scope === "api-request-org")
        && window.remaining < inline.size + 3 && window.seconds <= 60) {
        publishAfter = Math.max(publishAfter, options.runtime.now().getTime() + window.seconds * 1000);
      }
    }
    return body;
  };
  const readCards = async () => currentCards ??= await savedCardRevisions(saved, projectId, client.singleProjectScope, read);
  const readScreen = async () => resource(await read(`/api/screens/${screenId}`), "screen");
  const save = async () => {
    const temporary = `${journalPath}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(state) + "\n"); await file.sync(); } finally { await file.close(); }
    await rename(temporary, journalPath);
  };
  try {
    try {
      const info = await stat(journalPath);
      if (isWorldOrGroupReadable(info.mode)) throw usageError("Publish journal must be private.");
      state = JSON.parse(await readFile(journalPath, "utf8"));
      if (state?.version !== 1 || state.fingerprint !== fingerprint || !Number.isFinite(state.created_at) || !state.create_key || !state.assign_key) throw usageError("Publish journal is invalid.");
      if (state.playlist) resource(state.playlist, "playlist");
      if (state.warnings !== undefined && (!Array.isArray(state.warnings) || state.warnings.some((item) => typeof item?.code !== "string" || typeof item.message !== "string"))) throw usageError("Publish journal is invalid.");
      if (state.reviews !== undefined && (!Array.isArray(state.reviews) || state.reviews.some((review) => typeof review?.id !== "string" || typeof review.url !== "string"))) throw usageError("Publish journal is invalid.");
      if (state.cards !== undefined && (!Array.isArray(state.cards) || state.cards.some((card) => typeof card?.id !== "string" || !Number.isSafeInteger(card.revision) || card.revision < 1))) throw usageError("Publish journal is invalid.");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const noteHeaders = reviewNoteHeaders(options.note);
    const pendingResult = (reviews: PublishReview[]) => {
      options.progress?.("pending_review");
      return { playlist_id: state!.playlist!.id, playlist_revision: state!.playlist!.revision, screen_id: screenId,
        stage: "pending_review" as const, assignment_verified: false, playback_verified: false, reviews, journal: journalPath,
        ...(state!.warnings?.length ? { warnings: state!.warnings } : {}) };
    };
    if (state?.proposed && state.playlist) {
      // A proposed publish changes nothing until a person approves it. An
      // approved assignment shows on the screen, so verify it like any other;
      // a proposal still waiting answers the same; a declined, withdrawn or
      // replaced one is history, so start a fresh proposal.
      const current = resource((await client.call({ method: "GET", path: `/api/screens/${screenId}` })).body, "screen");
      if (current.id === screenId && current.playlist_id === state.playlist.id) {
        state.assigned = true;
        state.proposed = undefined;
        await save();
      } else {
        const reviews: PublishReview[] = [];
        for (const review of state.reviews ?? []) {
          const latest = (await client.call({ method: "GET", path: `/api/reviews/${encodeURIComponent(review.id)}` })).body as Partial<Review> | undefined;
          reviews.push({ ...review, state: typeof latest?.state === "string" ? latest.state : review.state });
        }
        const waiting = reviews.some((review) => review.state === "pending")
          && reviews.every((review) => review.state === "pending" || review.state === "approved");
        if (waiting) {
          state.reviews = reviews;
          await save();
          return pendingResult(reviews);
        }
        await rm(journalPath, { force: true });
        state = undefined;
      }
    }
    const resumed = state !== undefined;
    let alreadyPublished = false;
    if (state?.assigned && state.playlist) {
      // Reuse a finished publish only while its assignment and saved-card
      // params are current. Older journals have no card snapshot, so a card
      // placement needs fresh authoring. Incomplete writes still resume below.
      const current = resource((await client.call({ method: "GET", path: `/api/screens/${screenId}` })).body, "screen");
      if (current.id === screenId && current.playlist_id === state.playlist.id
        && JSON.stringify(state.cards ?? []) === JSON.stringify(await readCards())) alreadyPublished = true;
      else {
        await rm(journalPath, { force: true });
        state = undefined;
      }
    }
    if (resumed && state && !state.assigned && state.playlist) {
      // Resuming an assignment: it may have landed before its answer was lost, and
      // an assignment whose expected revision is now stale is never replayed.
      const current = resource((await client.call({ method: "GET", path: `/api/screens/${screenId}` })).body, "screen");
      if (current.id === screenId && current.playlist_id === state.playlist.id) {
        // The earlier assignment reached the server before its answer was lost.
        state.assigned = true;
        await save();
      } else if (expected !== undefined && current.revision !== expected) {
        staleRevision("Screen changed since this publish created its playlist. Inspect it and reconcile before assigning.", current.revision);
      }
    }
    if (!state) {
      const checkTarget = async () => {
        const screen = await readScreen();
        if (screen.id !== screenId) throw usageError("Screen response identity did not match.");
        if (expected !== undefined && screen.revision !== expected) staleRevision("Screen changed before publishing. Inspect it and retry with its intended revision.", screen.revision);
      };
      await checkTarget();
      const cards = await readCards();
      const delay = publishAfter - options.runtime.now().getTime();
      if ((cards.length || inline.size) && delay > 0) {
        if (options.timeoutMs && delay >= options.timeoutMs) throw timeoutError("Waiting for the request limit to reset before publishing would exceed --timeout.");
        await options.runtime.sleep(delay);
        if (expected !== undefined) await checkTarget();
      }
      state = { version: 1, created_at: options.runtime.now().getTime(), fingerprint, create_key: newIdempotencyKey(), assign_key: newIdempotencyKey(), cards };
      await save();
    }
    const proposal = (response: { status: number; body: unknown }) => {
      const pending = pendingReviewOf(response);
      if (!pending) return undefined;
      const { id, kind, state: reviewState, url } = pending.review;
      state!.reviews = [...(state!.reviews ?? []).filter((review) => review.id !== id), { id, kind, state: reviewState, url }];
      return pending;
    };
    if (!state.assigned && options.runtime.now().getTime() - state.created_at >= 24 * 60 * 60 * 1000) {
      throw usageError("The publish replay window has expired. Inspect the project and screen before reconciling; this command will not repeat an ambiguous write after server idempotency expiry.");
    }
    if (!state.playlist) {
      await validatePlaylistCards(client, document);
      const response = await client.call({ method: "POST", path: "/api/playlists", body: document, headers: noteHeaders, idempotent: true, idempotencyKey: state.create_key });
      // Under Propose access the new playlist waits for approval; the assignment
      // that follows waits on it, so both become reviews.
      const pending = proposal(response);
      state.playlist = resource(pending ? pending.playlist : response.body, "playlist");
      // Persist identity only, never the returned playlist or resolved media.
      state.playlist = { id: state.playlist.id, revision: state.playlist.revision };
      const warnings = playlistWarningItems((pending ?? (response.body as { warnings?: unknown } | undefined))?.warnings);
      if (warnings.length) state.warnings = warnings;
      await save();
    }
    if (!state.assigned) {
      const response = await client.call({ method: "PATCH", path: `/api/screens/${screenId}`, body: { playlist_id: state.playlist.id }, headers: { ...noteHeaders, ...(options.revision ? { "if-match": quotedRevision(options.revision) } : {}) }, idempotent: true, idempotencyKey: state.assign_key });
      if (proposal(response)) {
        state.proposed = true;
        await save();
        return pendingResult(state.reviews!);
      }
      state.assigned = true;
      await save();
    }
    const screen = await readScreen();
    if (screen.id !== screenId || screen.playlist_id !== state.playlist.id) conflict("The screen no longer has this playlist assigned. Inspect it before making another change.", screen.revision);
    const playback: PlaybackResult = options.wait
      ? await awaitPlayback({ client, runtime: options.runtime, screenId, playlist: state.playlist, screen, wait: options.wait, progress: options.progress })
      : { playing: false, reason: "not_waited", online: (screen as { online?: unknown }).online === true, waited_ms: 0 };
    if (playback.playing) options.progress?.("playing", playback.state);
    return { playlist_id: state.playlist.id, playlist_revision: state.playlist.revision, screen_id: screenId, screen_revision: screen.revision,
      stage: (playback.playing ? "playing" : "assigned") as "playing" | "assigned", assignment_verified: true, playback_verified: playback.playing, playback, journal: journalPath,
      ...(alreadyPublished ? { already_published: true } : {}), ...(state.warnings?.length ? { warnings: state.warnings } : {}) };
  } catch (error) {
    if (error instanceof CliError) {
      error.problem.errors.push({ stage: state?.assigned ? "verify" : state?.playlist ? "assign" : "create", playlist_id: state?.playlist?.id, journal: journalPath });
      // Preserve the selected destination without copying credentials or URL parameters.
      const api = new URL(options.apiUrl);
      api.username = ""; api.password = ""; api.search = ""; api.hash = "";
      const context = ["--config", options.configPath, "--api-url", api.toString().replace(/\/+$/, "")];
      if (!error.problem.next) error.problem.next = {
        command: `screenrig screen show ${screenId}`,
        argv: ["screen", "show", screenId, ...context],
        reason: "Inspect the target using argv to preserve the selected configuration and API. After a transport failure, repeat the identical publish command to resume; revision conflicts require reconciliation. The journal records any playlist already created.",
      };
      if (error.problem.code === "revision_conflict" && state?.playlist && !state.assigned) {
        error.problem.next = {
          command: `screenrig screen show ${screenId}`,
          argv: ["screen", "show", screenId, ...context],
          reason: "Inspect the current screen and reconcile concurrent changes before assigning the playlist already created. Do not rerun publish with a new revision: that starts a new publish and can create another playlist.",
          after_inspection: {
            command: `screenrig screen assign ${screenId} --playlist-id ${state.playlist.id} --expect-rev <REVIEWED_REVISION>`,
            argv: ["screen", "assign", screenId, "--playlist-id", state.playlist.id, "--expect-rev", "<REVIEWED_REVISION>", ...context],
            reason: "Only if this assignment is still intended, replace <REVIEWED_REVISION> with the revision from the inspected screen. Use argv to preserve the configuration and API. The conflict response revision is not approval to overwrite concurrent changes.",
          },
        };
      }
    }
    throw error;
  } finally {
    if (acquiredLock) {
      const currentNonce = await readFile(path.join(lockPath, "nonce"), "utf8").catch(() => undefined);
      if (!currentNonce || currentNonce === lockNonce) {
        await rm(lockPath, { recursive: true, force: true });
      }
    }
  }
}

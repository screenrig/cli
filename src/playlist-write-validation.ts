import { BACKGROUND_ID_MAX, BACKGROUND_ID_PATTERN } from "./backgrounds.js";
import { RESOURCE_ID_PATTERNS } from "./generated/resource-ids.js";
import { iframeSnippetSource } from "./iframe-snippet.js";
import { CliError, usageError } from "./problems.js";
import { SCREEN_TAG_PATTERN } from "./screen-fleet.js";
import { hasScreenToken, screenTemplateRefusal, screenTokenStandIn } from "./screen-tokens.js";

interface JsonRecord { [key: string]: unknown }

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The playlist wire's closed primitive kinds. */
const WIRE_PRIMITIVES = ["image", "video", "iframe", "application", "stream", "card", "container"] as const;

/** The reserved data key of the page video's now-playing record, which the Player keeps itself and no stored document holds. */
export const PAGE_VIDEO_DATA_KEY = "{page.video}";

/** A container's items (cards and images), as written; empty for any other primitive. */
export function containerItems(primitive: unknown): JsonRecord[] {
  if (!isRecord(primitive) || primitive.primitive !== "container" || !Array.isArray(primitive.items)) return [];
  return primitive.items.filter(isRecord);
}

/**
 * A page's primitives with each container's items after it, and where each sits
 * (`primitives[1]`, `primitives[1].items[0]`): what a walk that collects media,
 * card data keys or card params reads. An item is a card or image body without rect or layer.
 */
export function flatPrimitives(primitives: unknown): Array<{ primitive: JsonRecord; at: string }> {
  if (!Array.isArray(primitives)) return [];
  const out: Array<{ primitive: JsonRecord; at: string }> = [];
  for (const [index, value] of primitives.entries()) {
    if (!isRecord(value)) continue;
    out.push({ primitive: value, at: `primitives[${index}]` });
    if (value.primitive !== "container" || !Array.isArray(value.items)) continue;
    for (const [itemIndex, item] of value.items.entries()) {
      if (isRecord(item)) out.push({ primitive: item, at: `primitives[${index}].items[${itemIndex}]` });
    }
  }
  return out;
}

const PLAYLIST_TRANSITION_TYPES = [
  "crossfade",
  "swipe-left",
  "swipe-right",
  "swipe-up",
  "swipe-down",
  "dip",
  "wipe-left",
  "wipe-right",
  "wipe-up",
  "wipe-down",
  "slide-left",
  "slide-right",
  "slide-up",
  "slide-down",
  "stinger",
] as const;

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MEDIA_ID_PATTERN = RESOURCE_ID_PATTERNS.media;
const COLOR_PATTERN = /^#[0-9A-F]{8}$/;
const CIVIL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

function record(value: unknown, name: string): JsonRecord {
  if (!isRecord(value)) throw usageError(`${name} must be an object.`);
  return value;
}

function exact(owner: JsonRecord, allowed: readonly string[], name: string): void {
  const extras = Object.keys(owner).filter((key) => !allowed.includes(key));
  if (extras.length > 0) throw usageError(`${name} contains unsupported fields: ${extras.join(", ")}.`);
}

function string(owner: JsonRecord, key: string, name: string, max: number, pattern?: RegExp): string {
  const value = owner[key];
  if (typeof value !== "string" || value.length < 1 || value.length > max || (pattern && !pattern.test(value))) {
    throw usageError(`${name}.${key} is invalid.`);
  }
  return value;
}

function number(owner: JsonRecord, key: string, name: string, options: { min?: number; max?: number; integer?: boolean } = {}): number {
  const value = owner[key];
  if (
    typeof value !== "number" || !Number.isFinite(value) ||
    (options.integer && !Number.isSafeInteger(value)) ||
    (options.min !== undefined && value < options.min) ||
    (options.max !== undefined && value > options.max)
  ) throw usageError(`${name}.${key} is invalid.`);
  return value;
}

function optionalBoolean(owner: JsonRecord, key: string, name: string): boolean | undefined {
  const value = owner[key];
  if (value !== undefined && typeof value !== "boolean") throw usageError(`${name}.${key} must be boolean.`);
  return value as boolean | undefined;
}

function validateBackground(value: unknown, name: string): void {
  if (typeof value === "string") {
    if (!COLOR_PATTERN.test(value)) throw usageError(`${name} must be an uppercase #RRGGBBAA color, a linear gradient or a catalog image.`);
    return;
  }
  const background = record(value, name);
  if (background.type === "image") {
    exact(background, ["type", "background_id", "color"], name);
    string(background, "background_id", name, BACKGROUND_ID_MAX, BACKGROUND_ID_PATTERN);
    if (background.color !== undefined) string(background, "color", name, 9, COLOR_PATTERN);
    return;
  }
  exact(background, ["type", "stops"], name);
  if (background.type !== "linear" || !Array.isArray(background.stops) || background.stops.length < 2 || background.stops.length > 8) {
    throw usageError(`${name} must be a linear gradient with 2 to 8 stops.`);
  }
  let previous = -1;
  for (const [index, value] of background.stops.entries()) {
    const stopName = `${name}.stops[${index}]`;
    const stop = record(value, stopName);
    exact(stop, ["at", "color"], stopName);
    const at = number(stop, "at", stopName, { min: 0, max: 1 });
    string(stop, "color", stopName, 9, COLOR_PATTERN);
    if (at <= previous) throw usageError(`${name} stops must be strictly increasing.`);
    previous = at;
  }
  const stops = background.stops as JsonRecord[];
  if (stops[0]?.at !== 0 || stops.at(-1)?.at !== 1) throw usageError(`${name} must start at 0 and end at 1.`);
}

function validateCanvas(value: unknown, name: string): void {
  const canvas = record(value, name);
  exact(canvas, ["width", "height", "viewport_fit", "background"], name);
  number(canvas, "width", name, { min: Number.MIN_VALUE });
  number(canvas, "height", name, { min: Number.MIN_VALUE });
  if (canvas.viewport_fit !== undefined && !["contain", "cover", "fill"].includes(String(canvas.viewport_fit))) {
    throw usageError(`${name}.viewport_fit must be contain, cover, or fill.`);
  }
  validateBackground(canvas.background, `${name}.background`);
}

/** A member path relative to the page transition, using authoring field names. */
export interface TransitionIssue {
  path: string[];
  message: string;
}

/** The media a stinger transition shows as its logo (`media:med_...`), undefined for any other transition. */
export function stingerLogo(transition: unknown): string | undefined {
  const stinger = isRecord(transition) && transition.type === "stinger" && isRecord(transition.stinger) ? transition.stinger : undefined;
  const logo = stinger?.logo;
  return typeof logo === "string" ? /^media:(med_[A-Za-z0-9_-]{1,120})$/.exec(logo)?.[1] : undefined;
}

/** Shared by playlist file and bundle validation; does not add defaults or mutate input. */
export function playlistTransitionIssue(value: unknown): TransitionIssue | undefined {
  const fail = (path: string[], message: string): TransitionIssue => ({ path, message });
  const isColor = (value: unknown): value is string => typeof value === "string" && value.length === 7 && /^#[0-9A-Fa-f]{6}$/.test(value);
  if (!isRecord(value)) return fail([], "must be an object");
  const extra = Object.keys(value).find((key) => !["type", "duration_ms", "ease", "color", "stinger"].includes(key));
  if (extra !== undefined) return fail([extra], "is not allowed");
  const type = value.type;
  if (typeof type !== "string" || !(PLAYLIST_TRANSITION_TYPES as readonly string[]).includes(type)) {
    return fail(["type"], "must be a known page transition type");
  }
  const duration = value.duration_ms;
  if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 0 || duration > 60_000) {
    return fail(["duration_ms"], "must be an integer from 0 through 60000");
  }
  if (Object.hasOwn(value, "ease") && (type === "stinger" || typeof value.ease !== "string" || !["linear", "in", "out", "in-out"].includes(value.ease))) {
    return fail(["ease"], "must be linear, in, out, or in-out and is forbidden on stinger");
  }
  if (Object.hasOwn(value, "color") && (type !== "dip" || !isColor(value.color))) {
    return fail(["color"], "must be #RRGGBB and is allowed only on dip");
  }
  if (type !== "stinger") {
    return Object.hasOwn(value, "stinger") ? fail(["stinger"], "is allowed only on stinger") : undefined;
  }
  if (duration < 2000 || duration > 6000) return fail(["duration_ms"], "must be from 2000 through 6000 for stinger");
  const stinger = value.stinger;
  if (!isRecord(stinger)) return fail(["stinger"], "must be an object for stinger");
  const extraStinger = Object.keys(stinger).find((key) => !["theme", "look", "title", "subtitle", "logo", "accent", "hang_ms"].includes(key));
  if (extraStinger !== undefined) return fail(["stinger", extraStinger], "is not allowed");
  if (Object.hasOwn(stinger, "theme") && (typeof stinger.theme !== "string" || !["neomustard", "cyanotype", "propaganda", "signal", "avant-garde", "bloom", "primetime"].includes(stinger.theme))) {
    return fail(["stinger", "theme"], "must name one of the seven stinger themes");
  }
  if (Object.hasOwn(stinger, "look") && (typeof stinger.look !== "string" || !["theme", "wipe", "alert"].includes(stinger.look))) {
    return fail(["stinger", "look"], "must be theme, wipe or alert");
  }
  for (const [key, limit] of [["title", 40], ["subtitle", 60]] as const) {
    if (Object.hasOwn(stinger, key) && (typeof stinger[key] !== "string" || Array.from(stinger[key]).length > limit)) {
      return fail(["stinger", key], `must be a string of at most ${limit} characters`);
    }
  }
  if (Object.hasOwn(stinger, "accent") && !isColor(stinger.accent)) return fail(["stinger", "accent"], "must be #RRGGBB");
  // The server resolves a logo through the card media check, which accepts only media:med_<id>.
  if (Object.hasOwn(stinger, "logo") && stingerLogo(value) === undefined) {
    return fail(["stinger", "logo"], "must be media:med_<id> naming a ready image in this project");
  }
  if (Object.hasOwn(stinger, "hang_ms")) {
    const hang = stinger.hang_ms;
    if (typeof hang !== "number" || !Number.isInteger(hang) || hang < 0 || hang > 6000 || hang * 5 > duration * 3) {
      return fail(["stinger", "hang_ms"], "must be an integer from 0 through 6000 and at most 60% of duration_ms");
    }
  }
  return undefined;
}

function validateTransition(value: unknown, name: string): void {
  const issue = playlistTransitionIssue(value);
  if (issue) throw usageError(`${[name, ...issue.path].join(".")} ${issue.message}.`);
}

function validCivil(value: string): boolean {
  const match = CIVIL_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute;
}

const SCREEN_WEATHER_KEY = "{screen.weather}";

/** Screen rules nest at most this deep, a not counting as a level, and hold at most this many rules (the server's audience limits). */
const SCREEN_RULE_DEPTH_MAX = 3;
const SCREEN_RULE_COUNT_MAX = 500;

/**
 * The first rule a page's visibility.screens breaks, with its path below
 * screens, or undefined: a screen rule over tags and screen ids (all, any, not,
 * tag, screen_id), at most 3 deep and 500 rules. A folder and the empty all
 * (every screen) are refused, as the server refuses them.
 */
export function pageScreensIssue(value: unknown): TransitionIssue | undefined {
  let count = 0;
  const walk = (rule: unknown, path: string[], depth: number): TransitionIssue | undefined => {
    if (++count > SCREEN_RULE_COUNT_MAX) return { path: [], message: `must have at most ${SCREEN_RULE_COUNT_MAX} rules` };
    const entries = rule !== null && typeof rule === "object" && !Array.isArray(rule) ? Object.entries(rule) : [];
    if (entries.length !== 1) return { path, message: "must be an object with exactly one of all, any, not, tag or screen_id" };
    const [key, member] = entries[0]!;
    if (key === "all" || key === "any" || key === "not") {
      if (depth > SCREEN_RULE_DEPTH_MAX) return { path, message: `nests deeper than ${SCREEN_RULE_DEPTH_MAX} levels` };
      if (key === "not") return walk(member, [...path, key], depth + 1);
      if (!Array.isArray(member)) return { path: [...path, key], message: "must be an array of rules" };
      if (member.length === 0) return depth === 1 && key === "all" ? { path, message: "selects every screen; leave it out" } : { path: [...path, key], message: "must list at least one rule" };
      for (const [index, child] of member.entries()) {
        const issue = walk(child, [...path, key, String(index)], depth + 1);
        if (issue) return issue;
      }
      return undefined;
    }
    if (key === "tag") return typeof member === "string" && SCREEN_TAG_PATTERN.test(member) ? undefined : { path: [...path, key], message: "must be 1 to 32 letters or digits" };
    if (key === "screen_id") {
      const id = typeof member === "string" ? member.trim() : "";
      return id && Buffer.byteLength(id, "utf8") <= 200 && !/\p{Cc}/u.test(id) ? undefined : { path: [...path, key], message: "must be a screen ID" };
    }
    if (key === "folder") return { path, message: "cannot name a folder; select screens by tag or screen_id" };
    return { path: [...path, key], message: "is not allowed; use all, any, not, tag or screen_id" };
  };
  return walk(value, [], 1);
}


function validateVisibility(value: unknown, name: string): void {
  const visibility = record(value, name);
  exact(visibility, ["enabled", "from", "until", "windows", "data", "screens"], name);
  if (typeof visibility.enabled !== "boolean") throw usageError(`${name}.enabled must be boolean.`);
  if (visibility.screens !== undefined) {
    const issue = pageScreensIssue(visibility.screens);
    if (issue) throw usageError(`${[`${name}.screens`, ...issue.path].join(".")} ${issue.message}.`);
  }
  if (visibility.data !== undefined) {
    const dataName = `${name}.data`;
    const data = record(visibility.data, dataName);
    exact(data, ["key", "path", "equals"], dataName);
    // Each screen fills its weather key or its own field tokens in a data key; the Player keeps the page video's record itself.
    if (data.key !== SCREEN_WEATHER_KEY && data.key !== PAGE_VIDEO_DATA_KEY) {
      const key = string(data, "key", dataName, 256).replace(/\{screen\.field\.[a-z0-9_]{1,32}\}/g, "x");
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(key) || key.startsWith("feed:")) throw usageError(`${dataName}.key must name card data, not a feed.`);
    }
    if (data.path !== undefined && (typeof data.path !== "string" || Buffer.byteLength(data.path, "utf8") > 256 ||
      (data.path !== "" && !data.path.startsWith("/")) || /~(?:[^01]|$)/.test(data.path) || data.path.split("/").length > 17)) {
      throw usageError(`${dataName}.path must be an RFC 6901 pointer of at most 256 bytes and 16 segments.`);
    }
    if (Object.hasOwn(data, "equals")) {
      const expected = data.equals;
      if (expected !== null && typeof expected !== "string" && typeof expected !== "boolean" &&
        !(typeof expected === "number" && Number.isFinite(expected))) {
        throw usageError(`${dataName}.equals must be a JSON scalar.`);
      }
      if (typeof expected === "string" && Buffer.byteLength(expected, "utf8") > 1024) {
        throw usageError(`${dataName}.equals must be at most 1024 bytes.`);
      }
    }
  }
  for (const key of ["from", "until"] as const) {
    if (visibility[key] !== undefined && (typeof visibility[key] !== "string" || !validCivil(visibility[key] as string))) {
      throw usageError(`${name}.${key} must be a valid civil YYYY-MM-DDTHH:MM value.`);
    }
  }
  if (typeof visibility.from === "string" && typeof visibility.until === "string" && visibility.from >= visibility.until) {
    throw usageError(`${name}.until must be later than from.`);
  }
  if (visibility.windows !== undefined) {
    if (!Array.isArray(visibility.windows) || visibility.windows.length < 1 || visibility.windows.length > 16) {
      throw usageError(`${name}.windows must contain 1 to 16 windows.`);
    }
    for (const [index, value] of visibility.windows.entries()) {
      const windowName = `${name}.windows[${index}]`;
      const window = record(value, windowName);
      exact(window, ["days", "start", "end"], windowName);
      if (!Array.isArray(window.days) || window.days.length < 1 || window.days.length > 7 ||
        new Set(window.days).size !== window.days.length || window.days.some((day) => typeof day !== "string" || !DAYS.has(day))) {
        throw usageError(`${windowName}.days must contain unique civil weekdays.`);
      }
      const hasStart = window.start !== undefined;
      const hasEnd = window.end !== undefined;
      if (hasStart !== hasEnd || (hasStart && (typeof window.start !== "string" || typeof window.end !== "string" ||
        !TIME_PATTERN.test(window.start) || !TIME_PATTERN.test(window.end)))) {
        throw usageError(`${windowName}.start and end must both be valid HH:MM values or both be absent.`);
      }
    }
  }
  if (visibility.enabled === true && visibility.from === undefined && visibility.until === undefined && visibility.windows === undefined && visibility.data === undefined && visibility.screens === undefined) {
    throw usageError(`${name} with enabled true must bound visibility.`);
  }
}

function validateRect(value: unknown, name: string): void {
  const rect = record(value, name);
  exact(rect, ["x", "y", "width", "height"], name);
  number(rect, "x", name);
  number(rect, "y", name);
  number(rect, "width", name, { min: Number.MIN_VALUE });
  number(rect, "height", name, { min: Number.MIN_VALUE });
}

function validateEnter(value: unknown, name: string): void {
  const enter = record(value, name);
  exact(enter, ["type", "stagger"], name);
  if (!["fade-up", "fade-down", "fade-left", "fade-right", "fade-in", "zoom-in", "zoom-out"].includes(String(enter.type))) {
    throw usageError(`${name}.type is invalid.`);
  }
  if (enter.stagger !== undefined) number(enter, "stagger", name, { integer: true, min: 0, max: 8 });
}

function validateMotion(value: unknown, name: string, primitive: string): void {
  const motion = record(value, name);
  if (motion.type === "spin") {
    exact(motion, ["type", "direction", "speed"], name);
    if (primitive === "application" || primitive === "iframe") {
      throw usageError(`${name} spin is not allowed for application and iframe primitives.`);
    }
    if (!["cw", "ccw"].includes(String(motion.direction))) throw usageError(`${name}.direction is invalid.`);
    if (!["slow", "medium", "fast"].includes(String(motion.speed))) throw usageError(`${name}.speed is invalid.`);
    return;
  }
  if (motion.type === "path") {
    exact(motion, ["type", "points", "rate", "loop"], name);
    if (!Array.isArray(motion.points) || motion.points.length < 1 || motion.points.length > 64) {
      throw usageError(`${name}.points must contain 1 to 64 waypoints.`);
    }
    for (const [index, pointValue] of motion.points.entries()) {
      const pointName = `${name}.points[${index}]`;
      const point = record(pointValue, pointName);
      exact(point, ["x", "y"], pointName);
      number(point, "x", pointName);
      number(point, "y", pointName);
    }
    const rate = motion.rate;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 10_000) {
      throw usageError(`${name}.rate is invalid.`);
    }
    if (motion.loop !== undefined && !["loop", "ping-pong", "once"].includes(String(motion.loop))) {
      throw usageError(`${name}.loop is invalid.`);
    }
    return;
  }
  if (motion.type === "drift") {
    exact(motion, ["type", "zoom", "direction", "speed"], name);
    if (primitive === "application" || primitive === "iframe") {
      throw usageError(`${name} drift is not allowed for application and iframe primitives.`);
    }
    if (!["in", "out"].includes(String(motion.zoom))) throw usageError(`${name}.zoom is invalid.`);
    if (!["left", "right", "up", "down", "none"].includes(String(motion.direction))) throw usageError(`${name}.direction is invalid.`);
    if (!["slow", "medium", "fast"].includes(String(motion.speed))) throw usageError(`${name}.speed is invalid.`);
    return;
  }
  throw usageError(`${name}.type is invalid.`);
}

/** The address of an iframe's src or fallback_src; both take the same forms. */
function validateIframeAddress(value: JsonRecord, key: "src" | "fallback_src", name: string): void {
  const address = string(value, key, name, 4096);
  // A sign shows what its owner points it at: http or https, any host including
  // the screen's LAN, with user:pass@ credentials for a page behind a login. The
  // server also reads a pasted <iframe ...> embed code for the address.
  let source: string;
  try { source = iframeSnippetSource(address) ?? address; } catch (error) {
    if (error instanceof CliError) throw error;
    throw usageError(`${name}.${key} must be an http or https URL.`);
  }
  // Screen tokens stand in the path, query or fragment and are stored as written (braces kept); the
  // address is checked with a letter in each token's place. A token elsewhere is refused.
  const templated = hasScreenToken(source);
  if (templated) {
    const refusal = screenTemplateRefusal(source);
    if (refusal !== undefined) throw usageError(`${name}.${key} ${refusal}.`);
  }
  let parsed: URL;
  try { parsed = new URL(templated ? screenTokenStandIn(source) : source); } catch {
    throw usageError(`${name}.${key} must be an http or https URL.`);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
    throw usageError(`${name}.${key} must be an http or https URL.`);
  }
}

function validateIframe(value: JsonRecord, name: string): void {
  exact(value, ["type", "src", "title", "reload_s", "fallback_src", "navigation_allowlist"], name);
  validateIframeAddress(value, "src", name);
  string(value, "title", name, 200);
  if (value.fallback_src !== undefined) validateIframeAddress(value, "fallback_src", name);
  if (value.navigation_allowlist !== undefined) {
    // Absent means no restriction and [] is refused; the server owns the entry grammar (CSP host-sources).
    const list = value.navigation_allowlist;
    if (!Array.isArray(list) || list.length < 1 || list.length > 64) {
      throw usageError(`${name}.navigation_allowlist must be 1 to 64 strings.`);
    }
    for (const [index, entry] of list.entries()) {
      if (typeof entry !== "string" || entry.length < 1 || entry.length > 2048) {
        throw usageError(`${name}.navigation_allowlist[${index}] must be a string of 1 to 2048 characters.`);
      }
    }
  }
  if (value.reload_s !== undefined) {
    // 0 is no reload; the schema bounds the range and cannot state the gap below 60.
    const seconds = number(value, "reload_s", name, { integer: true, min: 0, max: 86_400 });
    if (seconds > 0 && seconds < 60) throw usageError(`${name}.reload_s must be 0 (no reload) or 60 to 86400 seconds.`);
  }
}

function validateSelector(
  value: unknown,
  name: string,
  primitive: "image" | "video",
  mediaPrimitives: ReadonlyMap<string, BundleMediaPrimitive>,
  referenced: Set<string>,
): { count: number; oneAtATime: boolean } {
  const selector = record(value, name);
  let ids: string[];
  if (selector.by === "id") {
    exact(selector, ["by", "media_id", "one_at_a_time"], name);
    ids = [string(selector, "media_id", name, 256, MEDIA_ID_PATTERN)];
    if (selector.one_at_a_time !== undefined && selector.one_at_a_time !== false) throw usageError(`${name}.one_at_a_time must be false for by:id.`);
  } else if (selector.by === "ids") {
    exact(selector, ["by", "media_ids", "one_at_a_time", "renditions"], name);
    if (!Array.isArray(selector.media_ids) || selector.media_ids.length < 1 || selector.media_ids.length > 1024 ||
      new Set(selector.media_ids).size !== selector.media_ids.length ||
      selector.media_ids.some((id) => typeof id !== "string" || !MEDIA_ID_PATTERN.test(id))) {
      throw usageError(`${name}.media_ids must contain 1 to 1024 unique media ids.`);
    }
    optionalBoolean(selector, "one_at_a_time", name);
    ids = selector.media_ids as string[];
    if (selector.renditions !== undefined && (selector.renditions !== true || primitive !== "video" || ids.length !== 2 || selector.one_at_a_time !== true)) {
      throw usageError(`${name}.renditions requires an H.264 and HEVC video pair with one_at_a_time true.`);
    }
  } else {
    throw usageError(`${name} must be snapshotted to by:id or by:ids.`);
  }
  for (const id of ids) {
    const actual = mediaPrimitives.get(id);
    if (!actual) throw usageError(`${name} references media missing from the bundle: ${id}.`);
    if (actual !== primitive) throw usageError(`${name} references ${actual} media from an ${primitive} primitive: ${id}.`);
    referenced.add(id);
  }
  return { count: ids.length, oneAtATime: selector.one_at_a_time === true };
}

function validateAdvance(value: unknown, name: string): "duration" | "application" | "media_end" | "audio_end" {
  const advance = record(value, name);
  if (advance.mode === "duration") {
    exact(advance, ["mode", "after_ms", "until"], name);
    number(advance, "after_ms", name, { integer: true, min: 1000, max: 86_400_000 });
    // The page lasts until its one YouTube video ends; the server checks the page holds exactly one.
    if (advance.until !== undefined && advance.until !== "video_end") throw usageError(`${name}.until must be video_end.`);
    return "duration";
  }
  if (advance.mode === "application") {
    exact(advance, ["mode", "max_ms"], name);
    number(advance, "max_ms", name, { integer: true, min: 1000, max: 86_400_000 });
    return "application";
  }
  if (advance.mode === "media_end") {
    exact(advance, ["mode", "max_ms"], name);
    if (advance.max_ms !== undefined) number(advance, "max_ms", name, { integer: true, min: 1000, max: 86_400_000 });
    return "media_end";
  }
  if (advance.mode === "audio_end") {
    // The page ends when the track its audio_cue names ends. max_ms is an optional
    // client hint; the server resolves the authoritative deadline from the track.
    exact(advance, ["mode", "max_ms"], name);
    if (advance.max_ms !== undefined) number(advance, "max_ms", name, { integer: true, min: 1000, max: 86_400_000 });
    return "audio_end";
  }
  throw usageError(`${name}.mode is invalid.`);
}

export type BundleMediaPrimitive = "image" | "video" | "audio";

/** A playlist soundtrack holds 1 to this many tracks. */
const MAX_AUDIO_TRACKS = 128;

/** Validate the optional soundtrack and return its track ids for page cues. */
function validateAudio(
  value: unknown,
  mediaPrimitives: ReadonlyMap<string, BundleMediaPrimitive>,
  referenced: Set<string>,
): Set<string> {
  const name = "playlist.audio";
  const audio = record(value, name);
  exact(audio, ["tracks", "loop", "volume", "cued"], name);
  if (!Array.isArray(audio.tracks)) throw usageError(`${name}.tracks must be an array of 1 to ${MAX_AUDIO_TRACKS} tracks.`);
  if (audio.tracks.length < 1 || audio.tracks.length > MAX_AUDIO_TRACKS) {
    throw usageError(`${name}.tracks must contain 1 to ${MAX_AUDIO_TRACKS} tracks; this playlist has ${audio.tracks.length}.`);
  }
  optionalBoolean(audio, "loop", name);
  optionalBoolean(audio, "cued", name);
  if (audio.volume !== undefined) number(audio, "volume", name, { min: 0, max: 1 });
  const trackIds = new Set<string>();
  for (const [index, trackValue] of audio.tracks.entries()) {
    const trackName = `${name}.tracks[${index}]`;
    const track = record(trackValue, trackName);
    exact(track, ["id", "media_id"], trackName);
    const id = string(track, "id", trackName, 64, ID_PATTERN);
    if (trackIds.has(id)) throw usageError(`Playlist audio track id is duplicated: ${id}.`);
    trackIds.add(id);
    const mediaId = string(track, "media_id", trackName, 256, MEDIA_ID_PATTERN);
    const actual = mediaPrimitives.get(mediaId);
    if (!actual) throw usageError(`${trackName} references media missing from the bundle: ${mediaId}.`);
    if (actual !== "audio") throw usageError(`${trackName} references ${actual} media; soundtrack tracks must be audio: ${mediaId}.`);
    referenced.add(mediaId);
  }
  return trackIds;
}

function validateAudioCue(value: unknown, name: string, trackIds: ReadonlySet<string> | undefined): void {
  const cue = record(value, name);
  exact(cue, ["track", "restart"], name);
  const track = string(cue, "track", name, 64, ID_PATTERN);
  optionalBoolean(cue, "restart", name);
  if (!trackIds) throw usageError(`${name} requires a playlist audio soundtrack.`);
  if (!trackIds.has(track)) throw usageError(`${name}.track must name a track id in audio.tracks.`);
}

export function validatePlaylistWrite(
  value: unknown,
  mediaPrimitives: ReadonlyMap<string, BundleMediaPrimitive>,
): Set<string> {
  const playlist = record(value, "playlist.json");
  exact(playlist, ["name", "format", "audio", "pages"], "playlist.json");
  string(playlist, "name", "playlist.json", 120);
  if (!Array.isArray(playlist.pages) || playlist.pages.length < 1 || playlist.pages.length > 100) {
    throw usageError("playlist.json.pages must contain 1 to 100 pages.");
  }
  const pageIds = new Set<string>();
  const referenced = new Set<string>();
  const trackIds = playlist.audio === undefined ? undefined : validateAudio(playlist.audio, mediaPrimitives, referenced);
  let unscheduled = 0;
  for (const [pageIndex, pageValue] of playlist.pages.entries()) {
    const pageName = `playlist.pages[${pageIndex}]`;
    const page = record(pageValue, pageName);
    exact(page, ["id", "canvas", "transition", "advance", "visibility", "audio_cue", "primitives"], pageName);
    const pageId = string(page, "id", pageName, 64, ID_PATTERN);
    if (pageIds.has(pageId)) throw usageError(`Playlist page id is duplicated: ${pageId}.`);
    pageIds.add(pageId);
    validateCanvas(page.canvas, `${pageName}.canvas`);
    validateTransition(page.transition, `${pageName}.transition`);
    const logo = stingerLogo(page.transition);
    if (logo !== undefined) {
      const actual = mediaPrimitives.get(logo);
      if (!actual) throw usageError(`${pageName}.transition.stinger.logo references media missing from the bundle: ${logo}.`);
      if (actual !== "image") throw usageError(`${pageName}.transition.stinger.logo must refer to an image: ${logo}.`);
      referenced.add(logo);
    }
    const advance = validateAdvance(page.advance, `${pageName}.advance`);
    if (page.visibility === undefined) unscheduled += 1;
    else validateVisibility(page.visibility, `${pageName}.visibility`);
    if (page.audio_cue !== undefined) validateAudioCue(page.audio_cue, `${pageName}.audio_cue`, trackIds);
    else if (advance === "audio_end") throw usageError(`${pageName}.advance audio_end requires an audio_cue on the same page.`);
    if (!Array.isArray(page.primitives) || page.primitives.length < 1 || page.primitives.length > 24) {
      throw usageError(`${pageName}.primitives must contain 1 to 24 primitives.`);
    }
    const primitiveIds = new Set<string>();
    const mediaPrimitivesOnPage: Array<{
      primitive: "image" | "video";
      value: JsonRecord;
      selector: { count: number; oneAtATime: boolean };
    }> = [];
    let iframeCount = 0;
    for (const [primitiveIndex, primitiveValue] of page.primitives.entries()) {
      const primitiveName = `${pageName}.primitives[${primitiveIndex}]`;
      const primitive = record(primitiveValue, primitiveName);
      const primitiveId = string(primitive, "id", primitiveName, 64, ID_PATTERN);
      if (primitiveIds.has(primitiveId)) throw usageError(`${pageName} primitive id is duplicated: ${primitiveId}.`);
      primitiveIds.add(primitiveId);
      if (primitive.displays !== undefined && playlist.format === undefined) throw usageError(`${primitiveName}.displays needs a wall format.`);
      if (primitive.rect !== undefined || primitive.displays === undefined) validateRect(primitive.rect, `${primitiveName}.rect`);
      number(primitive, "layer", primitiveName, { integer: true, min: 0, max: 1024 });
      if (primitive.enter !== undefined) validateEnter(primitive.enter, `${primitiveName}.enter`);
      if (primitive.primitive === "application") throw usageError("Playlist bundles do not support application primitives.");
      if (primitive.primitive === "container") throw usageError("Playlist bundles do not support container primitives.");
      if (primitive.primitive === "iframe") {
        exact(primitive, ["id", "primitive", "src", "title", "reload_s", "fallback_src", "navigation_allowlist", "rect", "displays", "layer", "content_fit", "enter", "motion"], primitiveName);
        validateIframe({
          type: "iframe",
          src: primitive.src,
          title: primitive.title,
          ...(primitive.reload_s !== undefined ? { reload_s: primitive.reload_s } : {}),
          ...(primitive.fallback_src !== undefined ? { fallback_src: primitive.fallback_src } : {}),
          ...(primitive.navigation_allowlist !== undefined ? { navigation_allowlist: primitive.navigation_allowlist } : {}),
        }, primitiveName);
        if (primitive.content_fit !== "fill") throw usageError(`${primitiveName}.content_fit must be fill for an iframe.`);
        if (primitive.motion !== undefined) validateMotion(primitive.motion, `${primitiveName}.motion`, "iframe");
        iframeCount += 1;
        continue;
      }
      if (primitive.primitive !== "image" && primitive.primitive !== "video") throw usageError(`${primitiveName}.primitive is unsupported.`);
      if (!["contain", "cover", "fill"].includes(String(primitive.content_fit))) throw usageError(`${primitiveName}.content_fit is invalid.`);
      const category = primitive.primitive;
      exact(
        primitive,
        category === "image"
          ? ["id", "primitive", "selector", "alt", "dwell_ms", "rect", "displays", "layer", "content_fit", "enter", "motion"]
          : ["id", "primitive", "selector", "muted", "loop", "rect", "displays", "layer", "content_fit", "enter", "motion"],
        primitiveName,
      );
      if (primitive.motion !== undefined) validateMotion(primitive.motion, `${primitiveName}.motion`, category);
      const selector = validateSelector(primitive.selector, `${primitiveName}.selector`, category, mediaPrimitives, referenced);
      if (category === "image") {
        if (primitive.alt !== undefined && (typeof primitive.alt !== "string" || primitive.alt.length > 300)) throw usageError(`${primitiveName}.alt is invalid.`);
        // No page takes a dwell: the page's advance times it, and an image never drives the advance.
        if (primitive.dwell_ms !== undefined) throw usageError(`${primitiveName}.dwell_ms is not accepted: an image takes its page's timing, and a media_end page advances on its video.`);
      } else {
        optionalBoolean(primitive, "muted", primitiveName);
        optionalBoolean(primitive, "loop", primitiveName);
      }
      mediaPrimitivesOnPage.push({ primitive: category, value: primitive, selector });
    }
    if (iframeCount > 2) throw usageError(`${pageName}.primitives must contain at most 2 iframe primitives.`);
    // A page with sound pauses the soundtrack, so it cannot also cue it (the server's rule and message).
    if (page.audio_cue !== undefined && mediaPrimitivesOnPage.some((media) => media.primitive === "video" && media.value.muted === false)) {
      throw usageError(`${pageName}.audio_cue: a page with sound cannot cue the soundtrack.`);
    }
    if (advance === "application") throw usageError(`${pageName} application advance is unsupported because bundles exclude applications.`);
    // A media_end page advances when its one video (its whole selector sequence) ends and takes any number of images, which
    // never drive the advance. Every other page, and every image, needs one_at_a_time for a selector of several files.
    const videos = mediaPrimitivesOnPage.filter((media) => media.primitive === "video");
    if (advance === "media_end") {
      if (iframeCount > 0) throw usageError(`${pageName} media_end forbids iframe primitives.`);
      if (videos.length !== 1) throw usageError(`${pageName} media_end needs exactly one video primitive; images never drive advance.`);
      if (videos[0]!.value.loop === true) throw usageError(`${pageName} media_end video must not loop.`);
    }
    for (const media of mediaPrimitivesOnPage) {
      if (advance === "media_end" && media.primitive === "video") continue;
      if (media.selector.count > 1 && !media.selector.oneAtATime) throw usageError(`${pageName} multi-item selectors require one_at_a_time true.`);
    }
  }
  if (unscheduled === 0) throw usageError("Every playlist must keep at least one page with no visibility field.");
  return referenced;
}

function pageLabel(page: JsonRecord, index: number): string {
  return typeof page.id === "string" && page.id.length > 0 ? `Page ${page.id}` : `pages[${index}]`;
}

const PRIMITIVE_NEXT = {
  command: "screenrig media upload --help",
  reason: "A finished still is an image you upload with media upload; live text comes from built-in cards.",
};

/**
 * Wire-shape checks every page gets before a write: primitives are the closed
 * wire kinds (a finished still is media, live text is a built-in card), and an
 * image or video names its media in `selector`.
 */
export function assertWirePages(pages: unknown[]): void {
  for (const [index, page] of pages.entries()) {
    if (!page || typeof page !== "object" || Array.isArray(page)) continue;
    const owner = page as JsonRecord;
    if (!Array.isArray(owner.primitives)) continue;
    const label = pageLabel(owner, index);
    for (const [primitiveIndex, primitive] of owner.primitives.entries()) {
      if (!primitive || typeof primitive !== "object" || Array.isArray(primitive)) continue;
      const wire = primitive as JsonRecord;
      const category = wire.primitive;
      if (typeof category !== "string" || !(WIRE_PRIMITIVES as readonly string[]).includes(category)) {
        throw usageError(`${label} primitives[${primitiveIndex}].primitive must be ${WIRE_PRIMITIVES.join("|")}. Upload a finished still with media upload, or use a built-in card for live text.`, PRIMITIVE_NEXT);
      }
      if (category === "image" || category === "video") {
        const selector = wire.selector;
        if (!selector || typeof selector !== "object" || Array.isArray(selector) ||
          !["id", "ids", "all", "tag", "folder"].includes(String((selector as JsonRecord).by))) {
          throw usageError(`${label} primitives[${primitiveIndex}] ${category} requires a selector with by id|ids|all|tag|folder.`);
        }
      } else if ("selector" in wire) {
        throw usageError(`${label} primitives[${primitiveIndex}] ${category} does not take a selector.`);
      }
      if (category !== "container" || !Array.isArray(wire.items)) continue;
      for (const [itemIndex, item] of wire.items.entries()) {
        const kind = item && typeof item === "object" && !Array.isArray(item) ? (item as JsonRecord).primitive : undefined;
        if (kind !== "card" && kind !== "image") {
          throw usageError(`${label} primitives[${primitiveIndex}].items[${itemIndex}].primitive must be card or image: a container holds cards and images.`);
        }
      }
    }
  }
}

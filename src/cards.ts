import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ApiClient } from "./client.js";
import { usageError } from "./problems.js";
import { flagBool, flagString, type ParsedArgs } from "./command-input.js";
import { SCREEN_LOCATION_TOKEN, screenKeyPlaceholder, screenTextPlaceholders } from "./screen-facts.js";
import { flatPrimitives, PAGE_VIDEO_DATA_KEY } from "./playlist-write-validation.js";

type Schema = Record<string, any>;
export interface CardDetails {
  id: string;
  major: number;
  version: string;
  params_schema: Schema;
  data_schema: Schema;
  feed: string;
  tier: string;
  layouts: string[];
  example: Record<string, unknown>;
}
export interface CardSummary {
  id: string; title: string; short: string; category: string;
  tags: string[]; tier: string; layouts: string[]; majors: number[];
}

export function cardId(value: string): string {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(value)) throw usageError("Card id must be 1–40 lowercase letters, digits or hyphens, starting with a letter.");
  return value;
}

export function cardUid(value: string): string {
  if (!/^(?:(?:stage|qa|development)_)?crd_[A-Za-z0-9_-]+$/.test(value)) throw usageError("Use a card instance ID (crd_...).");
  return value;
}

function validCardDataKey(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value) && !value.startsWith("feed:");
}

/**
 * A placement's data key: a card data key, or a template whose
 * {screen.field.NAME} tokens each stand for one value of the screen's field
 * (menu-{screen.field.store_number}). A template is checked with each token as
 * the letter x.
 */
export function cardDataKeyTemplate(value: string): string {
  if (!validCardDataKey(screenKeyPlaceholder(value))) {
    throw usageError("Card data key must follow the K/V key grammar and may not start with feed:. It may carry {screen.field.NAME} tokens, where NAME is 1 to 32 lower case letters, digits or underscores.");
  }
  return value;
}

function property(schema: Schema, root: Schema): Schema {
  if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#/$defs/")) return schema;
  const name = schema.$ref.slice(8).replace(/~1/g, "/").replace(/~0/g, "~");
  return { ...root.$defs?.[name], ...schema };
}

/** Preserve complete schemas (including nested limits) in structured discovery. */
export function cardProperties(card: CardDetails): { static: Schema; dynamic: Schema } {
  const result: { static: Schema; dynamic: Schema } = { static: {}, dynamic: {} };
  for (const [name, value] of Object.entries(card.params_schema.properties ?? {})) {
    const schema = property(value as Schema, card.params_schema);
    const dynamic = schema.dynamic === true || Object.hasOwn(card.data_schema.properties ?? {}, name);
    Object.defineProperty(result[dynamic ? "dynamic" : "static"], name, {
      value: { schema, required: (card.params_schema.required ?? []).includes(name) }, enumerable: true,
    });
  }
  return result;
}

export function cardDetailsHuman(card: CardDetails): string {
  const properties = cardProperties(card);
  const section = (name: "static" | "dynamic") => [
    `${name} properties:`,
    ...Object.entries(properties[name]).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`),
    ...(Object.keys(properties[name]).length ? [] : ["  (none)"]),
  ];
  return [
    `${card.id} v${card.version} (major ${card.major})`, ...section("static"), ...section("dynamic"),
    `tier: ${card.tier}`, `layouts: ${card.layouts.length ? card.layouts.join(", ") : "(none)"}`, `feed: ${card.feed || "(none)"}`,
    `example placement:\n${JSON.stringify(card.example, null, 2)}`,
  ].join("\n");
}

function compileParams(card: CardDetails, dynamic?: string[]) {
  const schema = structuredClone(card.params_schema);
  if (dynamic) {
    for (const name of dynamic) delete schema.properties?.[name];
    schema.required = (schema.required ?? []).filter((name: string) => !dynamic.includes(name));
  }
  // Published schemas are self-contained; compile never fetches references or runs models.
  const ajv = schema.$schema?.includes("2020-12") ? new Ajv2020({ allErrors: true, strict: false }) : new Ajv({ allErrors: true, strict: false });
  ajv.addKeyword({ keyword: "dynamic", schemaType: "boolean", valid: true });
  const validate = ajv.compile(schema);
  return (params: unknown, field: string) => {
    if (!validate(params)) {
      const errors = (validate.errors ?? []).map(error => `${field}${error.instancePath}: ${error.message}`).join("; ");
      throw usageError(`Invalid card params: ${errors}`);
    }
  };
}

/** The schema's object form: itself, or the first anyOf branch that is one. References resolve as property() does. */
function objectForm(schema: Schema | undefined, root: Schema, depth = 0): Schema | undefined {
  if (!schema || typeof schema !== "object" || depth > 8) return undefined;
  const resolved = property(schema, root);
  const types: unknown[] = Array.isArray(resolved.type) ? resolved.type : resolved.type === undefined ? [] : [resolved.type];
  if (resolved.properties && typeof resolved.properties === "object" && (types.length === 0 || types.includes("object"))) return resolved;
  for (const branch of Array.isArray(resolved.anyOf) ? resolved.anyOf : []) {
    const found = objectForm(branch, root, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * The location {screen.location} stands for when a card's params are checked:
 * latitude 0 and longitude 0, plus an empty name when the card's location takes
 * one. Undefined when the card's location is not an object with latitude and
 * longitude, which is a card that refuses {screen.location}.
 */
export function screenLocationStandIn(card: Pick<CardDetails, "params_schema">): Record<string, unknown> | undefined {
  const root = card.params_schema;
  const place = objectForm(root?.properties?.location, root);
  if (!place?.properties?.latitude || !place.properties.longitude) return undefined;
  return { latitude: 0, longitude: 0, ...(place.properties.name ? { name: "" } : {}) };
}

/**
 * A placement's params as the card's schema reads them before any screen is
 * known: each text token ({screen.name}, {screen.timezone}, {screen.field.NAME})
 * in any string is the letter x, and a location that is the whole string
 * {screen.location} is the stand-in location in the card's own shape.
 */
function screenFactParams(card: CardDetails, params: unknown, field: string): unknown {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return params;
  const checked = screenTextPlaceholders(params) as Record<string, unknown>;
  if ((params as Record<string, unknown>).location === SCREEN_LOCATION_TOKEN) {
    const standIn = screenLocationStandIn(card);
    if (!standIn) throw usageError(`${field}.location cannot be ${SCREEN_LOCATION_TOKEN}: the ${card.id} card's location is not a latitude and longitude.`);
    checked.location = standIn;
  }
  return checked;
}

/** One catalogue read per card, before uploading a playlist. Older pinned majors are server-validated. */
export async function validatePlaylistCards(client: ApiClient, playlist: { pages: any[] }): Promise<void> {
  type Check = ReturnType<typeof compileParams>;
  // A container's card items are checked as card primitives are; saved cards are the server's to check.
  const placements = playlist.pages.flatMap((page, pageIndex) => flatPrimitives(page.primitives).flatMap(({ primitive, at }) => {
    const item: any = primitive;
    if (item.primitive !== "card" || (typeof item.card === "string" && /^(?:(?:stage|qa|development)_)?crd_/.test(item.card))) return [];
    return [{ item, at, pageIndex, id: cardId(item.card) }];
  }));
  // Every distinct card type is read at once, before any placement is checked.
  const ids = [...new Set(placements.map(({ id }) => id))];
  const read = await Promise.all(ids.map(async (id) => (await client.call({ method: "GET", path: `/api/card-types/${id}` })).body as CardDetails));
  const cards = new Map<string, { card: CardDetails; inline?: Check; bound?: Check; dynamic?: string[] }>(ids.map((id, index) => [id, { card: read[index]! }]));
  for (const { item, at, pageIndex, id } of placements) {
    const entry = cards.get(id)!;
    const { card } = entry;
    if (item.major !== undefined && item.major !== card.major) continue;
    if (typeof item.layout === "string" && Array.isArray(card.layouts) && !card.layouts.includes(item.layout)) {
      throw usageError(`pages[${pageIndex}].${at}.layout: card ${id} (${card.tier} tier) takes ${card.layouts.length ? card.layouts.join(", ") : "no layout"}, not ${item.layout}.`);
    }
    const field = `pages[${pageIndex}].${at}.params`;
    if (item.data !== undefined) {
      // {page.video} is the page video's now-playing record, which names no stored document.
      if (item.data !== PAGE_VIDEO_DATA_KEY) cardDataKeyTemplate(item.data);
      const dynamic = entry.dynamic ??= Object.keys(cardProperties(card).dynamic);
      for (const name of dynamic) {
        if (Object.hasOwn(item.params ?? {}, name)) throw usageError(`${field}.${name} is dynamic and comes from the bound data document; leave it out of params, or use a card instance (card create, then card data put crd_ID).`);
      }
    }
    const params = screenFactParams(card, item.params ?? {}, field);
    const check = item.data === undefined
      ? entry.inline ??= compileParams(card)
      : entry.bound ??= compileParams(card, entry.dynamic);
    check(params, field);
  }
}

/** Feed families GET /api/feeds/{family} serves. */
export const FEED_FAMILIES = [
  "weather", "airquality", "alerts", "rates", "crypto", "earthquakes", "cyclones", "headlines", "cap",
  "tides", "launches", "drugalerts", "respiratory", "almanac", "outdoorsafety", "departures", "bikeshare",
] as const;
export const FEED_SEVERITIES = ["minor", "moderate", "severe", "extreme"] as const;
export const FEED_URGENCIES = ["past", "future", "expected", "immediate"] as const;
export const FEED_CERTAINTIES = ["unlikely", "possible", "likely", "observed"] as const;
export const FEED_STATUSES = ["Actual", "Exercise", "Test", "System"] as const;
export const FEED_SCOPES = ["Public", "Restricted", "Private"] as const;
export const FEED_AREA_UNKNOWN = ["hide", "show"] as const;
export const FEED_CATEGORIES = ["drug", "food"] as const;
export const FEED_PROVIDERS = ["tfl", "entur", "digitransit"] as const;
/** Flags that repeat; each value travels as its own query parameter. */
export const FEED_REPEATABLE_FLAGS = ["url", "geocode", "event", "exclude-event", "sender", "status", "scope", "language"] as const;

const FEED_FLAGS: Record<string, readonly string[]> = {
  weather: ["lat", "lon"], airquality: ["lat", "lon"], alerts: ["lat", "lon"],
  earthquakes: ["lat", "lon", "radius-km", "min-magnitude", "hours"],
  cyclones: ["basins", "lat", "lon", "radius-km"],
  rates: ["base"], crypto: ["symbols", "currency"], headlines: ["url"],
  cap: ["url", "public", "lat", "lon", "geocode", "min-severity", "max-severity", "min-urgency", "min-certainty",
    "event", "exclude-event", "sender", "status", "scope", "language", "area-unknown"],
  tides: ["station", "lat", "lon"],
  launches: [],
  drugalerts: ["country", "category"],
  respiratory: ["country", "region"],
  almanac: ["country", "language", "lat", "lon", "date"],
  outdoorsafety: ["lat", "lon"],
  departures: ["provider", "stops"],
  bikeshare: ["lat", "lon", "system"],
};
const FEED_RANGES: Record<string, readonly [number, number]> = {
  lat: [-90, 90], lon: [-180, 180], "radius-km": [10, 20000], "min-magnitude": [0, 9], hours: [1, 168],
};
/** The families that cannot be read without a flag, as the flags they need. */
const FEED_REQUIRED: Record<string, readonly string[]> = {
  weather: ["lat", "lon"], airquality: ["lat", "lon"], alerts: ["lat", "lon"], earthquakes: ["lat", "lon"],
  crypto: ["symbols"], headlines: ["url"],
  drugalerts: ["country"], respiratory: ["country"],
  outdoorsafety: ["lat", "lon"], bikeshare: ["lat", "lon"], departures: ["provider", "stops"],
};
/** The countries a family has data for: the recall agencies, and the health agencies of the respiratory feed. */
const FEED_COUNTRIES: Record<string, readonly string[]> = { drugalerts: ["us", "ca", "gb"], respiratory: ["us", "gb"] };
const CYCLONE_BASINS = ["at", "ep", "cp", "wp"];
const CAP_SOURCES_MAX = 5;
const DEPARTURE_STOPS_MAX = 4;

/** A repeatable feed flag: each value is checked as it is read and the values accumulate newline-separated. */
export function feedListOption(name: string, maxLength: number, choices?: readonly string[]): (value: string, previous?: string) => string {
  return (value, previous) => {
    if (/\p{Cc}/u.test(value)) throw usageError(`--${name} must not contain control characters.`);
    if (value.length > maxLength) throw usageError(`--${name} takes values of at most ${maxLength} characters.`);
    if (choices && !choices.includes(value)) throw usageError(`--${name} must be one of ${choices.join(", ")}.`);
    return previous === undefined ? value : `${previous}\n${value}`;
  };
}

export interface FeedRequest {
  query: Record<string, string>;
  /** Parameters sent once per value. */
  repeated: Record<string, string[]>;
}

export function feedQuery(args: ParsedArgs): FeedRequest {
  const family = args.positionals[2]!;
  const names = FEED_FLAGS[family];
  if (!names) throw usageError("Unknown feed family.");
  const query: Record<string, string> = {};
  const repeated: Record<string, string[]> = {};
  for (const name of new Set(Object.values(FEED_FLAGS).flat())) {
    let value = name === "public" ? (flagBool(args.flags, name) ? "true" : undefined) : flagString(args.flags, name);
    if (value === undefined) continue;
    if (!names.includes(name)) throw usageError(`--${name} does not apply to ${family}.`);
    const range = FEED_RANGES[name];
    if (range) {
      const [min, max] = range;
      if (!value.trim() || !Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) {
        throw usageError(`--${name} must be a number from ${min} to ${max}.`);
      }
    }
    if (name === "basins" && (value.length > 16 || value.split(",").some(basin => !CYCLONE_BASINS.includes(basin.trim().toLowerCase())))) {
      throw usageError(`--basins takes a comma-separated list of ${CYCLONE_BASINS.join(", ")}.`);
    }
    if (name === "geocode") {
      for (const code of value.split("\n")) {
        const colon = code.indexOf(":");
        if (colon < 1 || colon > 40 || colon === code.length - 1 || code.length - colon - 1 > 120) {
          throw usageError("--geocode takes NAME:VALUE, such as UGC:WAC033.");
        }
      }
    }
    if (name === "station" && !/^[A-Za-z0-9]{7}$/.test(value)) {
      throw usageError("--station takes a NOAA tide prediction station id of seven letters or digits, such as 9414290.");
    }
    if (name === "country") {
      const countries = FEED_COUNTRIES[family];
      if (!/^[A-Za-z]{2}$/.test(value) || (countries && !countries.includes(value.toLowerCase()))) {
        throw usageError(countries ? `--country takes ${countries.join(", ")} for ${family}.` : "--country takes an ISO 3166-1 alpha-2 country code, such as US or GB.");
      }
    }
    if (name === "region" && (value.length > 48 || /\p{Cc}/u.test(value))) throw usageError("--region takes at most 48 characters: a US state, territory or DC by name or postal code, or England or a UKHSA region.");
    if (name === "date" && !validDay(value)) throw usageError("--date takes one day as YYYY-MM-DD, such as 2026-12-25.");
    if (name === "system" && (value.length > 64 || /\p{Cc}/u.test(value))) throw usageError("--system takes a bike share system id of at most 64 characters, such as Mobibikes_CA_Vancouver.");
    if (name === "stops") {
      const stops = value.split(",").map((stop) => stop.trim());
      if (value.length > 200 || stops.length > DEPARTURE_STOPS_MAX || stops.some((stop) => !stop || /[\s\p{Cc}]/u.test(stop))) {
        throw usageError(`--stops takes one to ${DEPARTURE_STOPS_MAX} stop ids, comma-separated, such as 940GZZLUOXC (TfL), NSR:StopPlace:337 (Entur) or HSL:1040129 (Digitransit).`);
      }
      value = stops.join(",");
    }
    const param = name.replaceAll("-", "_");
    if ((FEED_REPEATABLE_FLAGS as readonly string[]).includes(name)) repeated[param] = value.split("\n");
    else query[param] = value;
  }
  const urls = repeated.url;
  if (urls && family === "headlines") {
    if (urls.length > 1) throw usageError("headlines takes one --url.");
    query.url = urls[0]!;
    delete repeated.url;
  }
  if (urls && family === "cap" && urls.length > CAP_SOURCES_MAX) throw usageError(`--url takes at most ${CAP_SOURCES_MAX} CAP source URLs.`);
  // The almanac reads one On This Day edition; a cap feed lists the languages it prefers.
  if (family === "almanac" && repeated.language) {
    if (repeated.language.length > 1) throw usageError("almanac takes one --language: the On This Day edition (ar, bs, cs, de, en, es, fr, it, pt, ru, sv, tr, uk or zh).");
    query.language = repeated.language[0]!;
    delete repeated.language;
  }
  const has = (param: string): boolean => query[param] !== undefined || repeated[param] !== undefined;
  for (const name of FEED_REQUIRED[family] ?? []) if (!has(name)) throw usageError(`${family} requires --${name}.`);
  if (family === "tides" && !has("station") && !has("lat")) throw usageError("tides requires --station, or --lat and --lon for the nearest tide prediction station within 100 km.");
  if (family === "cyclones" && ["lat", "lon", "radius_km"].some(has) && !["lat", "lon", "radius_km"].every(has)) {
    throw usageError("cyclones takes --lat, --lon and --radius-km together for the storms near a place, or none of them for every storm.");
  }
  if (family === "cap" && !has("url") && !has("lat")) throw usageError("cap requires --url, or --lat and --lon for the public alert feeds.");
  return { query, repeated };
}

/** A calendar day written YYYY-MM-DD. */
function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(value);
}

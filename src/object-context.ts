import { readAuthoringText } from "./authoring-input.js";
import type { ApiClient } from "./client.js";
import { flagString, type ParsedArgs } from "./command-input.js";
import type { Warning } from "./envelope.js";
import { usageError } from "./problems.js";
import type { CliRuntime } from "./runtime.js";
import type { TransportResponse } from "./transport/types.js";

/**
 * Object context: one markdown text per object (the owner's standing
 * preferences for it). Every path, query name, header and body field the CLI
 * sends or reads lives here, so a contract rename is a one-line change. The
 * shapes are local until the vendored contract carries the routes; unknown
 * response fields pass through.
 */
export const CONTEXT_PATH = "/api/context";
/** The body field a create sends, and a write's body field. */
export const CONTEXT_FIELD = "context";
/** Raw application upload: the text as base64url of its UTF-8 bytes. */
export const APPLICATION_CONTEXT_HEADER = "screenrig-application-context";
/** The server's warnings on a create's answer: no context was sent, or the object exists and its context was not written. */
export const CONTEXT_MISSING = "context_missing";
export const CONTEXT_NOT_STORED = "context_not_stored";
const CONTEXT_WARNING_CODES: readonly unknown[] = [CONTEXT_MISSING, CONTEXT_NOT_STORED];
/** --file and stdin are read up to this many bytes; the server's limits (8 KiB, 32 KiB for a project) apply to the text. */
export const CONTEXT_INPUT_MAX_BYTES = 64 * 1024;

/** The TYPE a command takes. `app` is the API's `application`. */
export const CONTEXT_TYPES = ["project", "screen", "playlist", "page", "card", "media", "app"] as const;
export type ContextType = (typeof CONTEXT_TYPES)[number];
const WIRE_TYPE: Record<ContextType, string> = {
  project: "project", screen: "screen", playlist: "playlist", page: "page", card: "card", media: "media", app: "application",
};

const ENVIRONMENT = "(?:(?:stage|qa|development)_)?";
const ID_PATTERN: Record<Exclude<ContextType, "page">, { prefix: string; pattern: RegExp }> = {
  project: { prefix: "prj_", pattern: new RegExp(`^${ENVIRONMENT}prj_[A-Za-z0-9_-]+$`) },
  screen: { prefix: "scr_", pattern: new RegExp(`^${ENVIRONMENT}scr_[A-Za-z0-9_-]+$`) },
  playlist: { prefix: "pl_", pattern: new RegExp(`^${ENVIRONMENT}pl_[A-Za-z0-9_-]+$`) },
  card: { prefix: "crd_", pattern: new RegExp(`^${ENVIRONMENT}crd_[A-Za-z0-9_-]+$`) },
  media: { prefix: "med_", pattern: /^med_[A-Za-z0-9_-]+$/ },
  app: { prefix: "app_", pattern: new RegExp(`^${ENVIRONMENT}app_[A-Za-z0-9_-]+$`) },
};
const PAGE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface ContextTarget {
  type: ContextType;
  id: string;
  /** A page's playlist. */
  playlistId?: string;
}

export interface ContextActor {
  kind?: string;
  id?: string;
  name?: string;
  agent_type?: string;
}

export interface ContextChainEntry {
  type: string;
  id: string;
  name?: string;
  context?: string | null;
  revision?: number;
}

/** The `context` member of a single-object read. */
export interface ContextMember {
  text?: string | null;
  revision?: number;
  chain?: ContextChainEntry[];
}

/** GET /api/context/{type}/{id}, and the answer of a write. */
export interface ContextAnswer {
  type: string;
  id: string;
  parent_id?: string;
  name?: string;
  context?: string | null;
  revision?: number;
  updated_at?: string;
  updated_by?: ContextActor | null;
  /** An object of the organization Library read from another project: its context is not yours to change. */
  read_only?: boolean;
  chain?: ContextChainEntry[];
}

export interface ContextListItem {
  type: string;
  id: string;
  parent_id?: string;
  name?: string;
  revision?: number;
  bytes?: number;
  updated_at?: string;
  updated_by?: ContextActor | null;
}

export interface ContextRevision {
  revision: number;
  context?: string;
  updated_at?: string;
  updated_by?: ContextActor | null;
}

export function contextType(value: string): ContextType {
  if (!(CONTEXT_TYPES as readonly string[]).includes(value)) {
    throw usageError(`TYPE must be one of ${CONTEXT_TYPES.join(", ")}; got ${value || "nothing"}.`);
  }
  return value as ContextType;
}

/** A target from the TYPE and ID words and --playlist-id; a page names its playlist, no other type takes one. */
export function contextTarget(type: ContextType, id: string, playlistId: string | undefined): ContextTarget {
  if (type === "page") {
    if (!playlistId) throw usageError("A page's context needs --playlist-id PLAYLIST_ID, the playlist the page belongs to.");
    if (!ID_PATTERN.playlist.pattern.test(playlistId)) throw usageError("--playlist-id requires a playlist ID (pl_...).");
    if (!PAGE_ID_PATTERN.test(id)) throw usageError("A page ID is a letter, then up to 63 letters, digits, underscores or hyphens.");
    return { type, id, playlistId };
  }
  if (playlistId !== undefined) throw usageError(`--playlist-id applies to a page; a ${type} takes only its own ID.`);
  const { prefix, pattern } = ID_PATTERN[type];
  if (!pattern.test(id)) throw usageError(`A ${type} context needs a ${type} ID (${prefix}...); got ${id || "nothing"}.`);
  return { type, id };
}

export function contextPath(target: ContextTarget): string {
  const id = encodeURIComponent(target.id);
  return target.type === "page"
    ? `/api/playlists/${encodeURIComponent(target.playlistId!)}/pages/${id}/context`
    : `${CONTEXT_PATH}/${WIRE_TYPE[target.type]}/${id}`;
}

/** `--expect-rev`: 0 means the object must have no context yet. */
export function contextRevision(value: string): string {
  if (!/^(?:0|[1-9]\d{0,9})$/.test(value)) throw usageError("--expect-rev must be a revision from 0 up; 0 means the object has no context yet.");
  return value;
}

/** If-Match for a write: the revision as a quoted entity tag, as every other revision guard. */
export function contextIfMatch(revision: string): string {
  return `"${revision}"`;
}

/** The requests behind `screenrig context`, on one ApiClient. */
export class ContextApi {
  constructor(private readonly client: ApiClient) {}

  /** Every page of the project's contexts, newest change first. */
  list(type: ContextType | undefined): Promise<TransportResponse> {
    return this.client.listAll(CONTEXT_PATH, type ? { type: WIRE_TYPE[type] } : undefined);
  }

  show(target: ContextTarget): Promise<TransportResponse> {
    return this.client.call({ method: "GET", path: contextPath(target) });
  }

  history(target: ContextTarget): Promise<TransportResponse> {
    return this.client.listAll(`${contextPath(target)}/history`);
  }

  set(target: ContextTarget, text: string, expectRev: string | undefined): Promise<TransportResponse> {
    return this.client.call({
      method: "PUT",
      path: contextPath(target),
      idempotent: true,
      body: { [CONTEXT_FIELD]: text },
      ...(expectRev !== undefined ? { headers: { "if-match": contextIfMatch(expectRev) } } : {}),
    });
  }

  delete(target: ContextTarget): Promise<TransportResponse> {
    return this.client.call({ method: "DELETE", path: contextPath(target), idempotent: true });
  }
}

/** The flags that carry a context text: `--context`/`--context-file` on a create, `--text`/`--file` on a write. */
export interface ContextFlags {
  text: string;
  file: string;
}
export const CREATE_CONTEXT_FLAGS: ContextFlags = { text: "context", file: "context-file" };
export const SET_CONTEXT_FLAGS: ContextFlags = { text: "text", file: "file" };

/**
 * The context text of a command: the flag's value, or the file (`-` is stdin),
 * trimmed. Undefined when neither flag is given and `required` is false; an
 * empty text is refused, because the server reads an empty context as none.
 */
export async function readContextText(args: ParsedArgs, runtime: CliRuntime, flags: ContextFlags, required: boolean): Promise<string | undefined> {
  const text = args.flags[flags.text];
  const file = flagString(args.flags, flags.file);
  if (typeof text !== "string" && file === undefined) {
    if (required) throw usageError(`Provide --${flags.text} TEXT or --${flags.file} FILE: what the object is for, where it is used and how it stays current.`);
    return undefined;
  }
  const value = (typeof text === "string" ? text : await readAuthoringText(file!, runtime, CONTEXT_INPUT_MAX_BYTES)).trim();
  if (!value) {
    throw usageError(flags === SET_CONTEXT_FLAGS
      ? "The context is empty. Use context delete TYPE ID to remove an object's context."
      : `--${typeof text === "string" ? flags.text : flags.file} is empty. Say what the object is for, where it is used and how it stays current.`);
  }
  return value;
}

/** A create's context as the body member, or nothing when the command sends none. */
export function contextBody(text: string | undefined): { context?: string } {
  return text === undefined ? {} : { [CONTEXT_FIELD]: text };
}

/** The raw application upload carries its context in a header. */
export function applicationContextHeaders(text: string | undefined): Record<string, string> {
  return text === undefined ? {} : { [APPLICATION_CONTEXT_HEADER]: Buffer.from(text, "utf8").toString("base64url") };
}

/**
 * A create's answer carries `warnings` when it was sent without context
 * (context_missing) or its context was not written (context_not_stored). Those
 * items move into the envelope's warnings, like every other answer warning;
 * other items stay in the body.
 */
export function liftContextWarnings(body: unknown): { body: unknown; warnings: Warning[] } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { body, warnings: [] };
  const answer = body as Record<string, unknown>;
  if (!Array.isArray(answer.warnings)) return { body, warnings: [] };
  const lifted: Warning[] = [];
  const kept: unknown[] = [];
  for (const item of answer.warnings) {
    const entry = item as { code?: unknown; message?: unknown } | null;
    if (entry && CONTEXT_WARNING_CODES.includes(entry.code) && typeof entry.message === "string") lifted.push({ code: entry.code as string, message: printable(entry.message) });
    else kept.push(item);
  }
  if (!lifted.length) return { body, warnings: [] };
  const { warnings: _all, ...rest } = answer;
  return { body: kept.length ? { ...rest, warnings: kept } : rest, warnings: lifted };
}

/** Context text is the owner's: keep line breaks and tabs, replace other control characters. */
export function printable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "\uFFFD");
}

function indent(text: string, by: string): string[] {
  return printable(text).split("\n").map((line) => `${by}${line}`.trimEnd());
}

function chainLines(chain: ContextChainEntry[] | undefined): string[] {
  const entries = (chain ?? []).filter((entry) => typeof entry.context === "string" && entry.context !== "");
  if (!entries.length) return [];
  return [
    "Also applies, from the objects above it:",
    ...entries.flatMap((entry) => [
      `  ${entry.type}${entry.name ? ` ${printable(entry.name)}` : ""} (${entry.id})${entry.revision ? `, revision ${entry.revision}` : ""}`,
      ...indent(entry.context!, "    "),
    ]),
  ];
}

function actorText(actor: ContextActor | null | undefined): string | undefined {
  if (!actor) return undefined;
  const name = actor.name ? printable(actor.name) : actor.id;
  if (!name) return undefined;
  return `${actor.kind ? `${actor.kind} ` : ""}${name}${actor.agent_type ? ` (${printable(actor.agent_type)})` : ""}`;
}

/** The context section of a show command's human output: the text, then the chain. Empty when the answer has no `context` member. */
export function contextSectionLines(body: unknown, target: Pick<ContextTarget, "type" | "id">): string[] {
  const answer = body && typeof body === "object" ? body as { context?: unknown; page_contexts?: unknown } : undefined;
  const member = answer?.context;
  if (!member || typeof member !== "object" || Array.isArray(member)) return [];
  const { text, revision, chain } = member as ContextMember;
  const pages = answer?.page_contexts && typeof answer.page_contexts === "object" && !Array.isArray(answer.page_contexts)
    ? Object.entries(answer.page_contexts as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    : [];
  return [
    "",
    typeof text === "string" && text !== ""
      ? `Context (revision ${revision ?? 0}), the owner's standing preferences for this ${target.type}:`
      : `Context: none yet. Write it with: screenrig context set ${target.type} ${target.id} --text TEXT`,
    ...(typeof text === "string" && text !== "" ? indent(text, "  ") : []),
    ...chainLines(chain),
    ...(pages.length ? ["Page contexts:", ...pages.flatMap(([page, value]) => [`  ${page}`, ...indent(value, "    ")])] : []),
  ];
}

/** A body without the members a show command prints as text instead. */
export function withoutContextMembers<T>(body: T): T {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const { context: _context, page_contexts: _pages, ...rest } = body as Record<string, unknown>;
  return ("context" in (body as object) || "page_contexts" in (body as object) ? rest : body) as T;
}

/** `context show` human output. */
export function contextAnswerLines(answer: ContextAnswer): string[] {
  const text = typeof answer.context === "string" ? answer.context : "";
  const by = actorText(answer.updated_by);
  const subject = `${answer.type} ${answer.id}${answer.parent_id ? ` (in ${answer.parent_id})` : ""}${answer.name ? `: ${printable(answer.name)}` : ""}`;
  return [
    text
      ? `Context of ${subject}${answer.read_only ? " (read only here: it belongs to the organization Library)" : ""}, revision ${answer.revision ?? 0}${answer.updated_at ? `, updated ${answer.updated_at}` : ""}${by ? ` by ${by}` : ""}`
      : `${subject} has no context. Write it with: screenrig context set ${answer.type === "application" ? "app" : answer.type} ${answer.id} --text TEXT`,
    ...(text ? indent(text, "  ") : []),
    ...chainLines(answer.chain),
  ];
}

/** `context list` human output. */
export function contextListLines(items: ContextListItem[]): string[] {
  if (!items.length) return ["No object has context."];
  return [
    "Type\tID\tName\tRevision\tBytes\tUpdated\tBy",
    ...items.map((item) => [
      item.type, item.parent_id ? `${item.parent_id}/${item.id}` : item.id, printable(item.name ?? ""), item.revision ?? "", item.bytes ?? "", item.updated_at ?? "", actorText(item.updated_by) ?? "",
    ].join("\t")),
  ];
}

/** `context show --history` human output: revisions newest first. */
export function contextHistoryLines(items: ContextRevision[]): string[] {
  if (!items.length) return ["No earlier revisions."];
  return items.flatMap((item, index) => [
    ...(index ? [""] : []),
    `Revision ${item.revision}${item.updated_at ? `, ${item.updated_at}` : ""}${actorText(item.updated_by) ? ` by ${actorText(item.updated_by)}` : ""}`,
    ...indent(item.context ?? "", "  "),
  ]);
}

/** GET /api/agents/self `context`: the organization's and the project's context text. */
export interface SelfContext {
  organization?: string | null;
  project?: string | null;
}

/** The `context` member of the agent's own status as the server sent it, or undefined when the answer has none. */
export function selfContextField(body: unknown): SelfContext | undefined {
  const field = body && typeof body === "object" ? (body as { context?: unknown }).context : undefined;
  return field && typeof field === "object" && !Array.isArray(field) ? field as SelfContext : undefined;
}

/** `agent status` human lines: the organization's and the project's context, when either has text. */
export function selfContextLines(context: SelfContext | undefined): string[] {
  const parts = [["Organization context", context?.organization], ["Project context", context?.project]] as const;
  return parts.flatMap(([title, text]) => typeof text === "string" && text !== "" ? ["", `${title}:`, ...indent(text, "  ")] : []);
}

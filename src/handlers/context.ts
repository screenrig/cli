// Command handlers for `screenrig context`, loaded on demand.
import { requireToken, type ApiClient } from "../client.js";
import { flagBool, flagString, type ParsedArgs } from "../command-input.js";
import { ExitCode } from "../exit-codes.js";
import {
  contextAnswerLines, contextHistoryLines, contextListLines, contextTarget, contextType, ContextApi, readContextText, SET_CONTEXT_FLAGS,
  type ContextAnswer, type ContextListItem, type ContextRevision, type ContextTarget,
} from "../object-context.js";
import { clientFor, commandHandler, jsonBody, requireFlagValue, type ResolvedCommandConfig } from "../commands.js";
import type { CliRuntime } from "../runtime.js";

/** TYPE, ID and --playlist-id as a target. The project type's ID is the selected project's own unless given. */
async function targetOf(args: ParsedArgs, client: ApiClient, resolved: ResolvedCommandConfig): Promise<ContextTarget> {
  const type = contextType(args.positionals[2] ?? "");
  requireFlagValue(args, "playlist-id", "pl_PLAYLIST");
  let id = args.positionals[3];
  if (id === undefined && type === "project") {
    id = resolved.projectId ?? ((await client.call({ method: "GET", path: "/api/project" })).body as { id?: string } | undefined)?.id;
  }
  return contextTarget(type, id ?? "", flagString(args.flags, "playlist-id"));
}

function api(runtime: CliRuntime, args: ParsedArgs, resolved: ResolvedCommandConfig): { client: ApiClient; contexts: ContextApi } {
  const client = clientFor(runtime, args, resolved.apiUrl, requireToken(resolved.token));
  return { client, contexts: new ContextApi(client) };
}

function subject(target: ContextTarget): string {
  return `${target.type} ${target.id}${target.playlistId ? ` in playlist ${target.playlistId}` : ""}`;
}

export const handleContextList = commandHandler(async (args, runtime, resolved) => {
  const { client, contexts } = api(runtime, args, resolved);
  const typed = flagString(args.flags, "type");
  const response = await contexts.list(typed === undefined ? undefined : contextType(typed));
  const items = (response.body as { items?: ContextListItem[] } | undefined)?.items ?? [];
  return { envelope: jsonBody(response, client.requestId), exitCode: ExitCode.Success, human: contextListLines(items).join("\n") };
});

export const handleContextShow = commandHandler(async (args, runtime, resolved) => {
  const { client, contexts } = api(runtime, args, resolved);
  const target = await targetOf(args, client, resolved);
  if (flagBool(args.flags, "history")) {
    const response = await contexts.history(target);
    const items = (response.body as { items?: ContextRevision[] } | undefined)?.items ?? [];
    return { envelope: jsonBody(response, client.requestId), exitCode: ExitCode.Success, human: contextHistoryLines(items).join("\n") };
  }
  const response = await contexts.show(target);
  return { envelope: jsonBody(response, client.requestId), exitCode: ExitCode.Success, human: contextAnswerLines(response.body as ContextAnswer).join("\n") };
});

export const handleContextSet = commandHandler(async (args, runtime, resolved) => {
  requireFlagValue(args, "expect-rev", "0");
  const { client, contexts } = api(runtime, args, resolved);
  const target = await targetOf(args, client, resolved);
  const text = (await readContextText(args, runtime, SET_CONTEXT_FLAGS, true))!;
  const response = await contexts.set(target, text, flagString(args.flags, "expect-rev"));
  const revision = (response.body as ContextAnswer | undefined)?.revision;
  return {
    envelope: jsonBody(response, client.requestId),
    exitCode: ExitCode.Success,
    human: `Set the context of ${subject(target)}${revision ? ` (revision ${revision})` : ""}.`,
  };
});

export const handleContextDelete = commandHandler(async (args, runtime, resolved) => {
  const { client, contexts } = api(runtime, args, resolved);
  const target = await targetOf(args, client, resolved);
  const response = await contexts.delete(target);
  return { envelope: jsonBody(response, client.requestId), exitCode: ExitCode.Success, human: `Deleted the context of ${subject(target)}.` };
});

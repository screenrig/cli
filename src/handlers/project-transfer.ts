import { requireToken } from "../client.js";
import { flagBool, flagString, type ParsedArgs } from "../command-input.js";
import { clientFor, commandHandler, jsonBody, type CommandResult, type ResolvedCommandConfig } from "../commands.js";
import { ExitCode } from "../exit-codes.js";
import { isObjectID } from "../object-context.js";
import { quotedRevision } from "../if-match.js";
import { accessClaims } from "../oauth.js";
import { CliError, makeProblem, unexpectedResponseError, usageError } from "../problems.js";
import type { CliRuntime } from "../runtime.js";

export const handleProjectTransfer = commandHandler(projectTransfer);

/** A project transfer is one server write, including any dependencies and source removal. */
export async function projectTransfer(args: ParsedArgs, runtime: CliRuntime, resolved: ResolvedCommandConfig): Promise<CommandResult> {
  const [group, action, id] = args.positionals;
  const kind = group === "app" ? "application" : group;
  if (args.positionals.length !== 3 || (group !== "screen" && group !== "media" && group !== "app" && group !== "playlist")
    || !isObjectID(group, id)) {
    throw usageError(`${group} ${action} --to-project requires exactly one ${kind} ID.`);
  }
  const destination = flagString(args.flags, "to-project")!;
  if (destination === resolved.projectId) throw usageError("--to-project must name a different project.");
  const token = requireToken(resolved.token);
  const projects = accessClaims(token)?.projects;
  if (projects && !resolved.projectId) throw usageError("Select the source with --project-id ID.");
  if (projects && resolved.projectId && (!projects[resolved.projectId] || !projects[destination])) {
    throw new CliError(makeProblem("project_not_in_token", "Project outside token", 403,
      "This transfer needs both projects in the current token.", {
        next: { command: `screenrig project token --projects ${resolved.projectId},${destination}`, reason: "Request a token for both consented projects." },
      }), ExitCode.Auth);
  }
  const client = clientFor(runtime, args, resolved.apiUrl, token);
  const revision = flagString(args.flags, "expect-rev");
  const response = await client.call({
    method: "POST", path: "/api/project-transfers", idempotent: true,
    headers: revision ? { "if-match": quotedRevision(revision) } : undefined,
    body: { kind, action, id, destination_project_id: destination, ...(flagBool(args.flags, "copy-content") ? { copy_content: true } : {}) },
  });
  const result = response.body as { id?: string; source_id?: string; destination_project_id?: string; kind?: string; action?: string } | undefined;
  if (!isObjectID(group, result?.id) || result?.source_id !== id || result.destination_project_id !== destination || result.kind !== kind || result.action !== action) {
    throw unexpectedResponseError("The project transfer response did not identify the requested transfer.", client.requestId);
  }
  return {
    envelope: jsonBody(response, client.requestId),
    exitCode: ExitCode.Success,
    human: `${action === "move" ? "Moved" : "Copied"} ${kind} ${id} to project ${destination}${result.id === id ? "" : ` as ${result.id}`}.`,
  };
}

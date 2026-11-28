import type { Command } from "commander";
import { contextRevision, contextType, CONTEXT_TYPES } from "../object-context.js";
import { handleContextDelete, handleContextList, handleContextSet, handleContextShow } from "../handlers/context.js";
import { requireOptionGroup } from "./notes.js";
import { subcommand } from "./subcommand.js";
import type { CommandActionBinder } from "./types.js";

const TYPE_HELP = `Object type: ${CONTEXT_TYPES.join(", ")}`;
const ID_HELP = "Object identifier: the page ID for a page; the project type defaults to the current project";
const PLAYLIST_HELP = "The playlist a page belongs to (required for the page type, refused for any other)";

/** `screenrig context`: the markdown every object carries, the owner's standing preferences for it. */
export function registerContextCommands(root: Command, bind: CommandActionBinder): void {
  const context = root.command("context").description("Read and write the context of projects, screens, playlists, pages, cards, media and applications");

  context.command("list").description("List the objects of the project that have context, newest change first")
    .option("--type <TYPE>", `Only objects of this type: ${CONTEXT_TYPES.join(", ")}`, contextType)
    .action(bind(handleContextList));

  context.command("show").description("Read an object's context, the contexts of the objects above it, or its earlier revisions")
    .argument("<type>", TYPE_HELP, contextType)
    .argument("[id]", ID_HELP)
    .option("--playlist-id <ID>", PLAYLIST_HELP)
    .option("--history", "List the earlier revisions of this context, newest first")
    .action(bind(handleContextShow));

  const set = subcommand(context, "set").description("Replace an object's context with markdown text")
    .argument("<type>", TYPE_HELP, contextType)
    .argument("[id]", ID_HELP)
    .option("--text <TEXT>", "The new context (markdown); a text that starts with a dash is written --text=TEXT")
    .option("--file <FILE>", "Read the new context from a file, or - for stdin")
    .option("--playlist-id <ID>", PLAYLIST_HELP)
    .option("--expect-rev <REVISION>", "Refuse the write when the context is no longer at this revision; 0 means it has none yet", contextRevision)
    .action(bind(handleContextSet));
  requireOptionGroup(set, "exactlyOne", ["--text", "--file"]);

  context.command("delete").description("Remove an object's context")
    .argument("<type>", TYPE_HELP, contextType)
    .argument("[id]", ID_HELP)
    .option("--playlist-id <ID>", PLAYLIST_HELP)
    .action(bind(handleContextDelete));
}

import type { Command } from "commander";
import { requireOptionGroup } from "./notes.js";

/**
 * `--context TEXT` or `--context-file FILE` on a command that creates an
 * object. Exactly one is required, unless the command also has a path that
 * creates nothing (`optional`), where its handler asks for it instead.
 */
export function addContextOptions(command: Command, what: string, optional = false): Command {
  command
    .option("--context <TEXT>", `What the ${what} is for, where it is used and how it stays current (markdown)`)
    .option("--context-file <FILE>", "Read the context from a file, or - for stdin");
  requireOptionGroup(command, optional ? "atMostOne" : "exactlyOne", ["--context", "--context-file"]);
  return command;
}

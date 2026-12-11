import type { Command } from "commander";
import type { CommandActionBinder } from "./types.js";
import { handleMessagesList, handleMessagesRead, handleMessagesShow } from "../handlers/messages.js";

export function registerMessagesCommands(root: Command, bind: CommandActionBinder): void {
  const messages = root.command("messages").description("Read waiting informational messages from screenRIG staff");
  messages.command("list").description("List waiting broadcasts, staff support replies and feedback responses")
    .option("--all", "Include read, expired and ended messages from recent history")
    .option("--kind <KIND>", "Filter by kind: broadcast, support or feedback")
    .action(bind(handleMessagesList));
  messages.command("show <ID>").description("Read one screenRIG message in full")
    .action(bind(handleMessagesShow));
  messages.command("read <ID>").description("Mark one screenRIG message as read for this agent")
    .action(bind(handleMessagesRead));
}

import { addCommandExamples, addCommandNotes, requireOptionGroup } from "./notes.js";
import { addTransferOptions, NOTE_HELP, positiveInteger, reportFormatOption, reportOutputOption, reviewNoteOption, revision, screenTagOption, screenTagListOption, securityPatchDateOption, toastDuration, webEngineOption } from "./options.js";
import type { CommandActionBinder } from "./types.js";
import { addContextOptions } from "./context-options.js";
import type { CommandHandler } from "../commands.js";
import { handleScreenScheduleRestore, handleScreenSchedulePreview, handleScreenScheduleRevisions } from "../handlers/screen-schedule-change.js";
import { calendarInstantOption } from "../change-control.js";
import { handleScreenPublish, handleScreenPair, handleScreenProvision, handleScreenUpdate, handleScreenList, handleScreenShow, handleScreenStorageForecast, handleScreenAssign, handleScreenSetTimezone, handleScreenWallSet, handleScreenWallClear, handleScreenArchive, handleScreenUnarchive, handleScreenDelete, handleScreenRotatePublicId, handleScreenRecover, handleScreenReload, handleScreenToast, handleScreenPlayPage, handleScreenScreenshot, handleScreenTag, handleScreenScheduleShow, handleScreenScheduleSet, handleScreenScheduleClear, handleScreenTakeover, handleScreenTakeoverClear, handleScreenReboot, handleScreenClearCache, handleScreenRestartApp, handleScreenUpdateSoftware, handleScreenDisplay, handleScreenDisplayClear, handleScreenDisplayScheduleShow, handleScreenDisplayScheduleSet, handleScreenDisplayScheduleClear, handleScreenRebootScheduleShow, handleScreenRebootScheduleSet, handleScreenRebootScheduleClear, handleScreenUpdateScheduleSet, handleScreenUpdateScheduleClear, handleScreenVolume, handleScreenUptime, handleScreenPresence, handleScreenHealthHistory, handleScreenIdentify, handleScreenSuspend, handleScreenResume, handleScreenReplace, handleScreenCommandCancel, handleScreenLiveStart, handleScreenLiveStatus, handleScreenLiveStop, handleScreenLiveFrame } from "../handlers/screen.js";
import { handleScreenBrightness, handleScreenCec, handleScreenDisplayCec, handleScreenDisplayIdle, handleScreenDisplayOutput, handleScreenKioskLock, handleScreenMenuPinClear, handleScreenMenuPinSet } from "../handlers/screen-device-settings.js";
import { DISPLAY_BRIGHTNESS_MODES, displayIdleAfterOption, displayIdleWakeOption, displayOutputModeOption, menuPinFileOption } from "../screen-device-settings.js";
import { durationOption, takeoverReason, takeoverUntilOption } from "../screen-control.js";
import { expiresInOption, identifyDurationOption, MAINTENANCE, suspendMessageOption, type MaintenanceSpec } from "../screen-commands.js";
import { liveDurationOption, liveWaitOption } from "../screen-live.js";
import { liveFrameIntervalOption } from "../screen-live-frame.js";
import { rebootWindowOption, untilOption, updateWindowOption } from "../screen-display.js";
import { handleScreenNetworkSet, handleScreenNetworkShow } from "../handlers/screen-network.js";
import { networkAddressOption, networkDnsOption, networkGatewayOption, networkRollbackOption, wifiNameOption } from "../screen-network.js";
import { volumeLevelOption } from "../screen-volume.js";
import { WALL_ARRANGEMENTS, WALL_ROTATIONS, wallOutputsOption } from "../screen-wall.js";
import { playsInstantOption } from "../playback-export.js";
import { handleScreenLinkCreate, handleScreenLinkDelete, handleScreenLinkShow } from "../screen-link.js";
import { handleScreenFolderCreate, handleScreenFolderDelete, handleScreenFolderList, handleScreenFolderShow, handleScreenFolderUpdate, handleScreenMove, screenFolderIdOption, screenFolderName, screenFolderPlaylistOption, screenListFolderOption } from "../screen-folders.js";
import { screenAddressOption, screenFieldFilterOption, screenFieldSetOption, screenLocationNameOption, screenLocationOption, screenNearOption, screenUnsetFieldOption } from "../screen-facts.js";
import { type Command, Option } from "commander";
import { subcommand } from "./subcommand.js";
import { AUDIENCE_RULE_HELP, audienceOption } from "../screen-fleet.js";

/** --folder on a fleet command: the same fleet as --tag, chosen by screen folder (with every folder inside it). */
function folderSelector(verb: "Target" | "Capture" = "Target"): Option {
  return new Option("--folder <ID>", `${verb} every active screen in this screen folder (sfd_...) and the folders inside it`)
    .argParser(screenFolderIdOption("--folder")).conflicts("tag");
}

/** --audience on a fleet command: every active screen a rule matches, as the fleet actions route selects it. */
function audienceSelector(verb = "Target"): Option {
  return new Option("--audience <RULE>", `${verb} every active screen this rule matches: ${AUDIENCE_RULE_HELP}, @FILE to read it from a file, or - for stdin`)
    .argParser(audienceOption).conflicts(["tag", "folder"]);
}

export function registerScreenCommands(root: Command, bind: CommandActionBinder): void {
  const screen = root.command("screen").description("Pair, configure, and inspect screens");

  screen.command("publish").description("Publish a prepared playlist after rendering and inspecting its local preview")
    .argument("<id>", "Screen identifier")
    .argument("<file>", "Prepared playlist file, or - for stdin")
    .option("--expect-rev <REVISION>", "Expected screen revision", revision)
    .option("--no-wait", "Return after assignment without waiting for the Player to show the playlist")
    .option("--poll-ms <MS>", "Set the screen polling interval while waiting", positiveInteger("poll-ms"))
    .option("--no-progress", "Suppress stderr progress")
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenPublish));

  const pair = screen.command("pair").description("Claim a Player pairing code")
    .argument("<code...>", "Player pairing code as shown; spaces and dashes are ignored")
    .option("--name <NAME>", "Set the screen name")
    .option("--folder <ID>", "Put the screen in this screen folder (sfd_...); omitted leaves it at the project root. An agent limited to screen folders must name a folder of its scope", screenFolderIdOption("--folder"))
    .action(bind(handleScreenPair));
  addContextOptions(pair, "screen");

  screen.command("provision").description("Create a screen and browser handoff")
    .addOption(new Option("--open", "Open the browser Player handoff").conflicts(["printUrl"]))
    .option("--print-url", "Return the browser handoff URL")
    .option("--name <NAME>", "Set the screen name")
    .option("--folder <ID>", "Put the screen in this screen folder (sfd_...); omitted leaves it at the project root. An agent limited to screen folders must name a folder of its scope", screenFolderIdOption("--folder"))
    .action(bind(handleScreenProvision));

  screen.command("update").description("Update a screen")
    .argument("<id>", "Screen identifier")
    .option("--name <NAME>", "Set the screen name")
    .addOption(new Option("--playlist-id <ID>", "Select the playlist to assign").conflicts("clearPlaylist"))
    .addOption(new Option("--clear-playlist", "Clear this screen's default assignment; keep pairing and other content levels, showing idle when none applies").conflicts("playlistId"))
    .addOption(new Option("--timezone <ZONE>", "Override the screen's time zone with an IANA name; without an override it follows its device").conflicts(["clearTimezone"]))
    .addOption(new Option("--clear-timezone", "Remove the override: the screen follows its device's time zone").conflicts(["timezone"]))
    .addOption(new Option("--field <NAME=VALUE>", "Set a field: NAME is 1 to 32 lower case letters, digits or underscores, VALUE 1 to 200 characters (repeatable; at most 32 fields)").argParser(screenFieldSetOption).conflicts(["clearFields"]))
    .addOption(new Option("--unset-field <NAME>", "Remove a field (repeatable)").argParser(screenUnsetFieldOption).conflicts(["clearFields"]))
    .addOption(new Option("--clear-fields", "Remove every field").conflicts(["field", "unsetField"]))
    .addOption(new Option("--location <LAT,LON>", "Set where the screen is, in decimal degrees; replaces the whole location").argParser(screenLocationOption).conflicts(["clearLocation"]))
    .option("--location-name <NAME>", "Name the location, at most 40 characters: the place name a card shows (with --location)", screenLocationNameOption)
    .option("--address <TEXT>", "Give the location an address, at most 200 characters (with --location)", screenAddressOption)
    .addOption(new Option("--clear-location", "Remove the location").conflicts(["location"]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenUpdate));

  screen.command("list").description("List screens")
    .addOption(new Option("--state <STATE>", "List archived screens; omitted lists active screens").choices(["archived"]))
    .option("--tag <TAG>", "List only screens carrying this tag, in any letter case", screenTagOption)
    .option("--folder <ID|root>", "List only the screens directly in this screen folder (sfd_...), not those of the folders inside it; root lists the screens outside every folder", screenListFolderOption)
    .addOption(new Option("--field <NAME=VALUE>", "List only screens whose field NAME holds exactly VALUE (repeatable; every one must match)").argParser(screenFieldFilterOption))
    .addOption(new Option("--near <LAT,LON,KM>", "List only screens located within KM kilometres of the point; screens with no location are left out").argParser(screenNearOption))
    .addOption(new Option("--audience <RULE>", `List only the active screens this rule matches: ${AUDIENCE_RULE_HELP}, @FILE to read it from a file, or - for stdin`).argParser(audienceOption))
    .option("--security-patch-before <YYYY-MM-DD>", "List only screens whose Player reports a security patch older than this date (Android; the maker's own claim). Screens that report none are left out", securityPatchDateOption)
    .option("--web-engine <NAME>", "List only screens whose Player renders with this web engine (android-webview, webview2, wkwebview, qtwebengine, chromium, ...)", webEngineOption)
    .option("--web-engine-below <MAJOR>", "List only screens whose web engine's major version is below this number; pair it with --web-engine", positiveInteger("web-engine-below"))
    .action(bind(handleScreenList));

  screen.command("show").description("Inspect a screen")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenShow));

  screen.command("uptime").description("Read a screen's daily availability over UTC days")
    .argument("<id>", "Screen identifier")
    .option("--day-from <YYYY-MM-DD>", "First UTC day, inclusive (default 29 days before --day-to)")
    .option("--day-to <YYYY-MM-DD>", "Last UTC day, inclusive (default today); at most 366 days after --day-from")
    .addOption(reportFormatOption())
    .addOption(reportOutputOption("screen-uptime.FORMAT"))
    .action(bind(handleScreenUptime));

  screen.command("presence").description("List a screen's online and offline transitions, newest first")
    .argument("<id>", "Screen identifier")
    .option("--since <TIME>", "Inclusive start of the transition time: RFC 3339, now, or an age such as 7d, 12h, 30m (default 30 days before --until)", playsInstantOption("--since"))
    .option("--until <TIME>", "Exclusive end of the transition time: RFC 3339, now, or an age (default now); at most 366 days after --since", playsInstantOption("--until"))
    .action(bind(handleScreenPresence));

  screen.command("health-history").description("List the health a screen reported over time, each report or one summary per hour")
    .argument("<id>", "Screen identifier")
    .option("--from <TIME>", "Inclusive start of the report time: RFC 3339, now, or an age such as 7d, 12h, 30m (default 24 hours before --to)", playsInstantOption("--from"))
    .option("--to <TIME>", "Exclusive end of the report time: RFC 3339, now, or an age (default now); at most 31 days after --from, 93 with --resolution hour", playsInstantOption("--to"))
    .addOption(new Option("--resolution <RESOLUTION>", "raw (default) lists each report; hour summarizes each UTC hour").choices(["raw", "hour"]))
    .addOption(reportFormatOption())
    .addOption(reportOutputOption("screen-health-history.FORMAT"))
    .action(bind(handleScreenHealthHistory));

  screen.command("storage-forecast").description("Dry-run whether a playlist fits a screen's reported storage")
    .argument("<id>", "Screen identifier")
    .requiredOption("--playlist-id <ID>", "Select the playlist to forecast (required)")
    .option("--playlist-rev <REVISION>", "Optionally require the playlist to be at this revision", positiveInteger("playlist-rev"))
    .action(bind(handleScreenStorageForecast));

  screen.command("assign").description("Assign a playlist to a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .requiredOption("--playlist-id <ID>", "Select the playlist to assign (required)")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenAssign));

  const setTimezone = screen.command("set-timezone").description("Override a screen's time zone, or clear the override")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--timezone <ZONE>", "Override the time zone with an IANA name, such as Europe/London").conflicts(["clear"]))
    .addOption(new Option("--clear", "Remove the override: the screen follows its device's time zone").conflicts(["timezone"]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenSetTimezone));
  requireOptionGroup(setTimezone, "exactlyOne", ["--timezone", "--clear"]);
  addCommandNotes(setTimezone, "Timezone:\n  Every screen reads its civil times (playlist schedules, takeovers, display and\n  reboot schedules, campaigns, page visibility and ad slots) in its effective\n  timezone: this override, else the zone its Player reports from the device,\n  else UTC. screen show prints it as Timezone with its source. A screen needs\n  no override while its device reports the right zone; set one only to read\n  the screen's times in another. ZONE is an IANA timezone name: Area/City such\n  as America/New_York, Europe/London or Asia/Tokyo, or UTC. --clear removes\n  the override.");

  const wall = screen.command("wall").description("Set or clear a screen's video wall (one Player driving two to twelve displays as one canvas) or rotate a single screen");
  subcommand(wall, "set").description("Set a screen's video wall, or rotate a single screen with one output")
    .argument("<id>", "Screen identifier")
    .requiredOption("--outputs <NAMES>", "One to twelve comma-separated output names in physical order (left to right, then top to bottom), as screen show lists them under observation.surfaces; one output rotates a single screen, two or more are a video wall (required)", wallOutputsOption)
    .addOption(new Option("--arrangement <ARRANGEMENT>", "row (one row, left to right; the default), column (one column, top to bottom) or grid (rows of --columns outputs, top to bottom); one output is always row").choices([...WALL_ARRANGEMENTS]))
    .option("--columns <N>", "Outputs per row of a grid (required for grid, not allowed for row or column); at least 2, dividing the outputs into at least 2 rows", positiveInteger("columns"))
    .addOption(new Option("--rotation <DEGREES>", "Clockwise rotation of every output (default 0); 90 and 270 are portrait panels; with one output it rotates that screen").choices([...WALL_ROTATIONS]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenWallSet));
  wall.command("clear").description("Remove a screen's video wall")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenWallClear));

  const displayIdle = screen.command("display-idle").description("Darken a screen's glass after a time without use, or turn that off")
    .argument("<id>", "Screen identifier")
    .option("--after <SECONDS>", "Go dark after this many seconds without use, 30 to 86400 (with --wake)", displayIdleAfterOption)
    .option("--wake <WAKE>", "What lights the glass again: touch, presence or touch,presence (with --after)", displayIdleWakeOption)
    .addOption(new Option("--off", "Turn idle-dark off").conflicts(["after", "wake"]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenDisplayIdle));
  requireOptionGroup(displayIdle, "exactlyOne", ["--after", "--off"]);
  requireOptionGroup(displayIdle, "together", ["--after", "--wake"]);

  screen.command("brightness").description("Set whether a screen's brightness follows the device's light sensor")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--mode <MODE>", "auto follows the device's light sensor; fixed keeps the operator's brightness (required)").choices([...DISPLAY_BRIGHTNESS_MODES]).makeOptionMandatory())
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenBrightness));

  const displayOutput = screen.command("display-output").description("Set the video mode a screen's Player sets on its output, or clear it")
    .argument("<id>", "Screen identifier")
    .option("--mode <MODE>", "auto (the display's own preferred mode, at most 1920x1080x60p on a Raspberry Pi) or WIDTHxHEIGHTxFPS with an optional p or i, such as 3840x2160x60p", displayOutputModeOption)
    .addOption(new Option("--clear", "Remove the setting").conflicts("mode"))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenDisplayOutput));
  requireOptionGroup(displayOutput, "exactlyOne", ["--mode", "--clear"]);

  const cec = screen.command("cec").description("Send one HDMI-CEC remote key to the TV on an online screen")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--action <ACTION>", "Change the TV's own volume or mute state").choices(["volume_up", "volume_down", "mute", "unmute"]).conflicts("input"))
    .addOption(new Option("--input <NUMBER>", "Switch to TV input 1 to 15").conflicts("action").argParser(positiveInteger("--input")))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenCec));
  requireOptionGroup(cec, "exactlyOne", ["--action", "--input"]);

  const displayCec = screen.command("display-cec").description("Set automatic HDMI input selection or wake the TV from unexpected standby")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--on", "Assert HDMI-CEC active source at start and whenever display power turns on").conflicts(["off", "clear"]))
    .addOption(new Option("--off", "Do not take the TV's input").conflicts(["on", "clear"]))
    .addOption(new Option("--keep-awake <STATE>", "Wake the TV from standby while the display should be on").choices(["on", "off"]).conflicts(["on", "off", "clear"]))
    .addOption(new Option("--clear", "Remove both HDMI-CEC settings").conflicts(["on", "off"]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenDisplayCec));
  requireOptionGroup(displayCec, "exactlyOne", ["--on", "--off", "--clear", "--keep-awake"]);

  const kioskLock = screen.command("kiosk-lock").description("Pin a screen's Player to the screen, or release it")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--on", "Pin the Player to the screen").conflicts("off"))
    .addOption(new Option("--off", "Release the pin").conflicts("on"))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenKioskLock));
  requireOptionGroup(kioskLock, "exactlyOne", ["--on", "--off"]);

  const menuPin = screen.command("menu-pin").description("Set or remove the PIN that opens a screen's settings menu on the device");
  subcommand(menuPin, "set").description("Set or change a screen's settings menu PIN from a file or stdin")
    .argument("<id>", "Screen identifier")
    .requiredOption("--pin-file <FILE>", "Read the PIN (4 to 8 digits) from this file, or - for stdin (never an argument)", menuPinFileOption)
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenMenuPinSet));
  menuPin.command("clear").description("Remove a screen's settings menu PIN, such as one that was forgotten")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenMenuPinClear));

  screen.command("archive").description("Archive a screen")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenArchive));

  screen.command("unarchive").description("Restore an archived screen")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenUnarchive));

  screen.command("suspend").description("Show a notice on a screen instead of its content, until screen resume")
    .argument("<id>", "Screen identifier")
    .requiredOption("--message <TEXT>", "Set the notice the screen shows, 1 to 280 characters; line feeds are kept (required)", suspendMessageOption)
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenSuspend));

  screen.command("resume").description("End a screen's suspension so it shows its own content again")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenResume));

  screen.command("delete").description("Delete an unpaired screen or one reset on the device")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenDelete));

  screen.command("rotate-public-id").description("Rotate a screen's public identifier")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenRotatePublicId));

  const link = screen.command("link").description("Give a screen a Player URL for a browser that keeps no storage, such as a vMix or OBS browser source");
  addCommandNotes(link, "Screen links:\n  A screen link is the Player URL (https://play.<domain>/player/#screen=...) that\n  opens one screen in a browser that keeps no storage. Pair the screen once with\n  its code, create the link, paste it into the browser source. The URL is a\n  credential: open it in one place, and replace it when it leaks.");
  link.command("create").description("Create the screen's link, or replace it, and print its Player URL (the old URL stops working at once)")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this screen revision", revision)
    .action(bind(handleScreenLinkCreate));
  link.command("show").description("Print the screen's link and its Player URL")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenLinkShow));
  link.command("delete").description("Turn the screen's link off; its URL stops working at once")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Optionally require this screen revision", revision)
    .action(bind(handleScreenLinkDelete));

  const recover = screen.command("recover").description("Reconnect a display that reports this screen's identifiers")
    .argument("<id>", "Screen identifier")
    .option("--expect-rev <REVISION>", "Require the current resource revision", revision)
    .action(bind(handleScreenRecover));
  addCommandNotes(recover, "Recovery reconnects a display that lost its stored identity and now reports this screen's hardware identifiers while pairing. On confirmation the screen keeps its label, playlist, timezone, schedules and history and uses the new key. The previous key moves to a separate archived screen marked replaced. An archived screen stays archived until screen unarchive. screen show reports the offer as recovery_pending with its deadline and, when the server reports it, the platform, model, firmware, and manufacturer of the display asking to reconnect. Compare the reported model and firmware with the display you expect before confirming: a display's identifiers can be read by any application running on it, so the offer alone does not prove which display is asking. The service refuses offers while the screen's current player is still online and limits how many offers each screen receives. Recovery never crosses projects.");
  addCommandExamples(recover, "screenrig screen show scr_LOBBY", "screenrig screen recover scr_LOBBY");

  screen.command("replace").description("Swap devices, keep this screen's settings and history, and archive the other screen")
    .argument("<id>", "Screen to keep: it keeps its name, playlist, schedules and history")
    .requiredOption("--with <ID>", "Screen whose paired device takes over this screen; it is archived (required)")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision of the screen to keep", revision)
    .action(bind(handleScreenReplace));

  screen.command("reload").description("Ask a screen's player, or a fleet's players, to reload")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expires-in <DURATION>", "How long the reload waits for an offline screen to come online: 60s to 24h, such as 30m or 2h (default 24h)", expiresInOption)
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenReload));

  screen.command("toast").description("Show a temporary message on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .requiredOption("--text <TEXT>", "Set the screen message (required)")
    .addOption(new Option("--level <LEVEL>", "Set toast level").choices(["error", "alert", "info"]).default("info"))
    .option("--duration-ms <MS>", "Show the message for 2000–60000 milliseconds", toastDuration)
    .action(bind(handleScreenToast));

  screen.command("identify").description("Show a screen's name over its content for a while, to find it on site")
    .argument("<id>", "Screen identifier")
    .option("--duration <DURATION>", "How long the overlay stays up: 2s to 10m, such as 30s or 1m30s (default 60s)", identifyDurationOption)
    .action(bind(handleScreenIdentify));

  screen.command("play-page").description("Start a page of the playlist a screen is playing now, for checking that page with screen screenshot")
    .argument("<id>", "Screen identifier")
    .requiredOption("--page-id <ID>", "Page of the playlist the screen is playing (required)")
    .action(bind(handleScreenPlayPage));

  const live = screen.command("live").description("Watch what a screen plays, live: start, read and stop a live view session");
  live.command("start").description("Start live view of a screen, or renew it, and print the dashboard page that shows it")
    .argument("<id>", "Screen identifier")
    .option("--duration <DURATION>", "How long the session lasts unless renewed: 30s to 5m, such as 90s or 5m (default 5m); a session ends after five minutes at most", liveDurationOption)
    .option("--wait <DURATION>", "How long to wait for the Player to start publishing: 1s to 10m, or 0 to return at once (default 30s)", liveWaitOption)
    .action(bind(handleScreenLiveStart));
  live.command("status").description("Read a screen's live view session")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenLiveStatus));
  live.command("stop").description("End a screen's live view session")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenLiveStop));
  live.command("frame").description("Save JPEG frames of what a screen plays, from its live stream, to check playback and motion")
    .argument("<id>", "Screen identifier")
    .option("--output <PATH>", "Write one frame to this file, or the frames into this directory as frame-<captured_at>.jpg (default: the working directory)")
    .option("--count <N>", "Save this many new frames (default 1)", positiveInteger("count"))
    .option("--interval <DURATION>", "Pause between frames: 1s to 5m, or 0 to take each frame as it arrives (default 1s)", liveFrameIntervalOption)
    .option("--duration <DURATION>", "Lease of the live session this command starts, at least long enough for the frames: 30s to 5m, such as 90s or 5m (default 2m)", liveDurationOption)
    .option("--wait <DURATION>", "How long to wait for the Player to start publishing, and for each frame: 1s to 10m, or 0 to try once (default 30s)", liveWaitOption)
    .option("--stop", "End the live session when done, also when a frame failed")
    .action(bind(handleScreenLiveFrame));

  screen.command("screenshot").description("Capture and download screenshots from a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids capture each screen")
    .option("--tag <TAG>", "Capture every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector("Capture"))
    .addOption(audienceSelector("Capture"))
    .option("--output <PATH>", "Write the screenshot to this file; with several screens, a directory")
    .option("--concurrency <N>", "Captures in flight at once with several screens (1-8, default 4)", positiveInteger("concurrency"))
    .option("--poll-ms <MS>", "Set the operation polling interval", positiveInteger("poll-ms"))
    .action(bind(handleScreenScreenshot));

  const tag = screen.command("tag").description("Set, add, remove, or clear screen tags on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--set <TAGS>", "Replace the tag set with these comma-separated tags", screenTagListOption("--set"))
    .option("--add <TAGS>", "Add these comma-separated tags", screenTagListOption("--add"))
    .option("--remove <TAGS>", "Remove these comma-separated tags", screenTagListOption("--remove"))
    .option("--clear", "Remove every tag")
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenTag));
  requireOptionGroup(tag, "exactlyOne", ["--set", "--add", "--remove", "--clear"]);

  const move = screen.command("move").description("Move one screen to another project, or organize screens and folders in this project")
    .argument("<ids...>", "Screen (scr_...) and screen folder (sfd_...) identifiers, up to 1000 for folder moves")
    .option("--folder <ID>", "Destination screen folder (sfd_...)", screenFolderIdOption("--folder"))
    .option("--root", "Move to the project root, outside every folder")
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .option("--copy-content", "Copy assigned playlists, their media and applications. Otherwise use destination programming")
    .action(bind(handleScreenMove));
  addTransferOptions(move, true);
  requireOptionGroup(move, "exactlyOne", ["--folder", "--root", "--to-project"]);
  requireOptionGroup(move, "requires", ["--expect-rev", "--to-project"]);
  requireOptionGroup(move, "requires", ["--copy-content", "--to-project"]);
  requireOptionGroup(move, "atMostOne", ["--note", "--to-project"]);

  const folder = screen.command("folder").description("List, create, rename, move, and delete screen folders; a folder targets its screens and sets their default playlist");
  folder.command("list").description("List the project's screen folders as a tree, with the live screens directly in each and its default playlist")
    .action(bind(handleScreenFolderList));
  folder.command("show").description("Inspect a screen folder")
    .argument("<id>", "Screen folder identifier (sfd_...)")
    .action(bind(handleScreenFolderShow));
  folder.command("create").description("Create a screen folder at the project root or inside another folder")
    .requiredOption("--name <NAME>", "Folder name, 1 to 100 characters, unique among its siblings (required)", screenFolderName)
    .option("--parent <ID>", "Create it inside this screen folder (sfd_...); omitted creates it at the project root", screenFolderIdOption("--parent"))
    .option("--default-playlist-id <ID>", "The approved playlist its screens show when they have none of their own", screenFolderPlaylistOption)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenFolderCreate));
  const folderUpdate = folder.command("update").description("Rename a screen folder, move it with everything inside, or set or clear its default playlist")
    .argument("<id>", "Screen folder identifier (sfd_...)")
    .option("--name <NAME>", "New folder name, 1 to 100 characters, unique among its siblings", screenFolderName)
    .addOption(new Option("--parent <ID>", "Move it inside this screen folder (sfd_...)").argParser(screenFolderIdOption("--parent")).conflicts("root"))
    .addOption(new Option("--root", "Move it to the project root").conflicts("parent"))
    .addOption(new Option("--default-playlist-id <ID>", "The approved playlist its screens show when they have none of their own").argParser(screenFolderPlaylistOption).conflicts("clearDefault"))
    .addOption(new Option("--clear-default", "Remove its default playlist").conflicts("defaultPlaylistId"))
    .addOption(new Option("--unprotect", "Propose removing the folder's protection, sent alone; a second approver decides the review").conflicts(["name", "parent", "root", "defaultPlaylistId", "clearDefault"]))
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenFolderUpdate));
  requireOptionGroup(folderUpdate, "atLeastOne", ["--name", "--parent", "--root", "--default-playlist-id", "--clear-default", "--unprotect"]);
  folder.command("delete").description("Delete a screen folder; its screens and folders move up one level")
    .argument("<id>", "Screen folder identifier (sfd_...)")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenFolderDelete));

  const schedule = screen.command("schedule").description("Show, set, or clear a screen's server-evaluated playlist schedule");
  schedule.command("show").description("Show a screen's playlist schedule and the playlist it currently selects")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenScheduleShow));
  subcommand(schedule, "set").description("Replace the playlist schedule on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .requiredOption("--file <FILE>", "Schedule JSON {\"entries\": [...]}, or - for stdin (required)")
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenScheduleSet));
  schedule.command("clear").description("Remove the playlist schedule from a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenScheduleClear));

  schedule.command("revisions").description("List a screen's playlist schedule revisions, newest first, one page at a time")
    .argument("<id>", "Screen identifier")
    .option("--after <CURSOR>", "Continue from the data.next_cursor of the previous page")
    .action(bind(handleScreenScheduleRevisions));
  schedule.command("restore").description("Put an earlier revision's schedule back on a screen by copying it forward")
    .argument("<id>", "Screen identifier")
    .requiredOption("--revision <N>", "Revision to copy forward, as screen schedule revisions numbers it (required)", positiveInteger("revision"))
    .option("--expect-rev <REVISION>", "Require this current screen revision (default: the revision read just before the write)", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenScheduleRestore));
  schedule.command("preview").description("Show what replacing a screen's playlist schedule would change, without making it")
    .argument("<id>", "Screen identifier")
    .requiredOption("--file <FILE>", "Schedule JSON {\"entries\": [...]}, or - for stdin (required)")
    .addOption(new Option("--calendar-from <INSTANT>", "Start the calendars at this instant with a zone, such as 2026-12-01T00:00:00Z (default: now)").argParser(calendarInstantOption("--calendar-from")))
    .addOption(new Option("--calendar-to <INSTANT>", "End the calendars at this instant with a zone, at most 93 days after the start (default: a week after it)").argParser(calendarInstantOption("--calendar-to")))
    .action(bind(handleScreenSchedulePreview));

  const takeover = screen.command("takeover").description("Put a playlist ahead of campaigns, the schedule and assignment, or clear it");
  takeover.command("set", { isDefault: true }).description("Take over a screen or a fleet with one playlist (default: screen takeover ID ...)")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .requiredOption("--playlist-id <ID>", "Playlist to show (required)")
    .addOption(new Option("--until <TIME>", "End at this RFC 3339 instant (at most 7 days ahead), or none to hold until cleared").argParser(takeoverUntilOption).conflicts(["for"]))
    .addOption(new Option("--for <DURATION>", "End after this duration, such as 30m, 2h, or 3d (at most 7d)").argParser(durationOption).conflicts(["until"]))
    .option("--reason <TEXT>", "Operator note carried on the takeover and its events (at most 120 characters)", takeoverReason)
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenTakeover));
  takeover.command("clear").description("End the takeover on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .option("--note <TEXT>", NOTE_HELP, reviewNoteOption)
    .action(bind(handleScreenTakeoverClear));
  addCommandExamples(schedule.commands.find((command) => command.name() === "show")!, "screenrig screen schedule show scr_LOBBY");
  addCommandExamples(schedule.commands.find((command) => command.name() === "set")!,
    "screenrig screen schedule set scr_LOBBY --file dayparts.json --expect-rev 4",
    "screenrig screen schedule set --tag Cafe --file dayparts.json");
  addCommandExamples(schedule.commands.find((command) => command.name() === "clear")!, "screenrig screen schedule clear scr_LOBBY", "screenrig screen schedule clear --tag Cafe");
  addCommandExamples(schedule.commands.find((command) => command.name() === "revisions")!, "screenrig screen schedule revisions scr_LOBBY", "screenrig screen schedule revisions scr_LOBBY --after CURSOR");
  addCommandExamples(schedule.commands.find((command) => command.name() === "restore")!, "screenrig screen schedule restore scr_LOBBY --revision 4", "screenrig screen schedule restore scr_LOBBY --revision 4 --expect-rev 9");
  addCommandExamples(schedule.commands.find((command) => command.name() === "preview")!, "screenrig screen schedule preview scr_LOBBY --file dayparts.json", "screenrig screen schedule preview scr_LOBBY --file dayparts.json --calendar-from 2026-12-01T00:00:00Z --calendar-to 2027-01-01T00:00:00Z");
  addCommandExamples(takeover.commands.find((command) => command.name() === "set")!,
    'screenrig screen takeover scr_LOBBY --playlist-id pl_DRILL --for 30m --reason "Fire drill"',
    "screenrig screen takeover --tag Lobby --playlist-id pl_LAUNCH --for 2h",
    "screenrig screen takeover scr_A scr_B --playlist-id pl_NOTICE --until none",
    "screenrig screen takeover --audience '{\"all\":[{\"tag\":\"Cafe\"},{\"not\":{\"tag\":\"Kiosk\"}}]}' --playlist-id pl_LAUNCH --for 2h");
  addCommandExamples(takeover.commands.find((command) => command.name() === "clear")!,
    "screenrig screen takeover clear scr_LOBBY", "screenrig screen takeover clear --tag Lobby");
  const reboot = screen.command("reboot").description("Reboot a screen's device, or a fleet's devices")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--yes", "Confirm a reboot of several screens or --tag (required for a fleet)")
    .option("--expires-in <DURATION>", "How long the reboot waits for an offline screen to come online: 60s to 24h, such as 30m or 2h (default 24h)", expiresInOption)
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenReboot));
  addCommandNotes(reboot, "Reboot:\n  The Player reboots the device, not just itself. Only a Player that declares\n  the reboot capability in its host report receives it; any other screen is\n  refused with reboot_unsupported (exit 5) and nothing is sent. A screen that\n  is online is sent the request at once (state sent); an offline screen holds\n  it queued (state queued) and is sent it when it comes online, for 24 hours by\n  default; --expires-in changes that, from 60s to 24h. A newer reboot\n  supersedes one still queued. screen show lists the screen's commands (a sent\n  reboot is done once the device reports it booted), and screen command cancel\n  ID COMMAND_ID cancels one still queued. Each screen accepts at most 2 reboots\n  per 10 minutes; a refused or failed request and an exact replay spend none. A\n  fleet (several ids or --tag) requires --yes: the CLI never prompts.");
  addCommandExamples(reboot, "screenrig screen reboot scr_LOBBY", "screenrig screen reboot scr_LOBBY --expires-in 2h", "screenrig screen reboot --tag Lobby --yes");

  // The three maintenance commands share reboot's shape: one screen, or a fleet
  // behind --yes, queued for an offline screen, gated by the Player capability.
  const maintenance = (spec: MaintenanceSpec, description: string, handler: CommandHandler, notes: string, examples: string[]) => {
    const command = screen.command(spec.name).description(description)
      .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
      .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
      .addOption(folderSelector())
      .addOption(audienceSelector())
      .option("--yes", `Confirm ${spec.name} on several screens, --tag or --folder (required for a fleet)`)
      .option("--expires-in <DURATION>", `How long the ${spec.name} waits for an offline screen to come online: 60s to 24h, such as 30m or 2h (default 24h)`, expiresInOption)
      .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
      .action(bind(handler));
    const shared = `A screen that is online is sent the request at once (state sent); an offline screen\n  holds it queued (state queued) and is sent it when it comes online, for 24 hours by\n  default; --expires-in changes that, from 60s to 24h. Only a Player that declares the\n  ${spec.type} capability in its host report (screen show lists host capabilities)\n  receives it; any other screen is refused with command_unsupported (exit 5) and\n  nothing is sent. The Player reports how it ended: screen show lists the screen's\n  commands, each done or failed with the cause the Player reported. A newer ${spec.name}\n  supersedes one still queued, and screen command cancel ID COMMAND_ID cancels one\n  still queued. Each screen accepts at most 2 clear-cache, restart-app and\n  update-software requests together per 10 minutes; a refused or failed request and\n  an exact replay spend none. A fleet (several ids, --tag or --folder) requires --yes:\n  the CLI never prompts.`;
    addCommandNotes(command, `${spec.title}:\n  ${notes}\n  ${shared}`);
    addCommandExamples(command, ...examples);
  };
  maintenance(MAINTENANCE["clear-cache"], "Clear a screen's Player caches, or a fleet's", handleScreenClearCache,
    "The Player deletes its downloaded media, application packages and data caches,\n  keeps its pairing, identity and settings, then fetches the manifest and content\n  again; the screen can show its loading state while content refills. To refresh\n  content without clearing anything, run screen reload.",
    ["screenrig screen clear-cache scr_LOBBY", "screenrig screen clear-cache scr_LOBBY --expires-in 2h", "screenrig screen clear-cache --tag Lobby --yes"]);
  maintenance(MAINTENANCE["restart-app"], "Restart a screen's Player application, or a fleet's", handleScreenRestartApp,
    "The Player restarts its application, not the device: the Player process restarts\n  (a web Player reloads its page) and reports from the restarted process. To restart\n  the device, run screen reboot.",
    ["screenrig screen restart-app scr_LOBBY", "screenrig screen restart-app scr_LOBBY --expires-in 2h", "screenrig screen restart-app --tag Lobby --yes"]);
  maintenance(MAINTENANCE["update-software"], "Update a screen's Player to the newest release, or a fleet's", handleScreenUpdateSoftware,
    "Checks for the newest Player release and installs it on a Player that declares\n  update. The web Player updates its service worker, then reloads. For Android store\n  installs, check Google Play or the Amazon Appstore for updates; ask the device\n  administrator to update managed or sideloaded installs. done with cause up_to_date\n  means the newest release already runs; updated means the new release started.",
    ["screenrig screen update-software scr_LOBBY", "screenrig screen update-software scr_LOBBY --expires-in 2h", "screenrig screen update-software --tag Lobby --yes"]);

  const commandGroup = screen.command("command").description("Manage the commands asked of a screen (reboot, reload, clear-cache, restart-app, update-software, network set)");
  commandGroup.command("cancel").description("Cancel a command still queued for an offline screen")
    .argument("<id>", "Screen identifier")
    .argument("<command_id>", "Command id: an entry of commands in screen show, or the reboot_id, reload_id or command_id of the request's answer")
    .option("--expect-rev <REVISION>", "Optionally require this resource revision", revision)
    .action(bind(handleScreenCommandCancel));

  const displayGroup = screen.command("display").description("Turn a screen's display on or off now, or clear that override");
  const display = displayGroup.command("set", { isDefault: true }).description("Turn a screen's display, or a fleet's displays, on or off now (default: screen display ID --power on|off)")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request; a trailing on|off sets the power")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .addOption(new Option("--power <POWER>", "on or off").choices(["on", "off"]))
    .addOption(new Option("--until <TIME>", "End at this RFC 3339 instant (strictly future, at most 7 days ahead)").argParser(untilOption).conflicts(["for"]))
    .addOption(new Option("--for <DURATION>", "End after this duration, such as 30m, 2h, or 3d (at most 6d23h59m)").argParser(durationOption).conflicts(["until"]))
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenDisplay));
  addCommandNotes(display, "Display power:\n  A manual override of the display schedule. Without --until or --for it ends\n  at the display schedule's next boundary; a later display-schedule change or\n  timezone change moves that end to the new next boundary. With no schedule\n  boundary in the next eight days (no enabled schedule) it holds until\n  screen display clear or a replacement. Success saves the override without\n  waiting for a power report. display.override_status compares a newer report:\n  matches, mismatch, pending, stale or unknown; matches describes the report,\n  not command execution. Inspect warnings and screen show before capturing.\n  display_power_mismatch names a fresh differing report; display_power_unconfirmed\n  means a newer usable report is needed. display_scrim_only means the Player\n  controls a black overlay; display on removes it without a hardware wake.\n  At most 10 display changes per screen per minute; refusals and replays spend none.");
  addCommandExamples(display, "screenrig screen display scr_LOBBY --power off --for 2h", "screenrig screen display --tag Lobby --power on", "screenrig screen display scr_A scr_B --power off --for 8h");
  const displayClear = displayGroup.command("clear").description("End the manual display override on a screen or a fleet; the schedule (else on) applies again")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenDisplayClear));
  addCommandExamples(displayClear, "screenrig screen display clear scr_LOBBY", "screenrig screen display clear --tag Lobby");

  const displaySchedule = screen.command("display-schedule").description("Show, set, or clear when a screen's display is on");
  displaySchedule.command("show").description("Show a screen's display schedule and its display state")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenDisplayScheduleShow));
  subcommand(displaySchedule, "set").description("Replace the display schedule on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .requiredOption("--file <FILE>", "Display schedule JSON {\"enabled\": true, \"windows\": [...]}, or - for stdin (required)")
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenDisplayScheduleSet));
  displaySchedule.command("clear").description("Remove the display schedule from a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenDisplayScheduleClear));
  addCommandNotes(displaySchedule, "Display schedule:\n  1 to 16 windows when the display is ON, in the screen's effective timezone (required):\n  {\"enabled\": true, \"windows\": [{\"days\": [\"mon\",\"tue\"], \"start\": \"07:00\", \"end\": \"19:00\"}]}.\n  end <= start crosses midnight; omit start and end for the whole day. Outside\n  every window the display goes to standby. enabled false keeps the windows and\n  leaves the display on. The device evaluates it offline.");
  addCommandExamples(displaySchedule.commands.find((command) => command.name() === "show")!, "screenrig screen display-schedule show scr_LOBBY");
  addCommandExamples(displaySchedule.commands.find((command) => command.name() === "set")!,
    "screenrig screen display-schedule set scr_LOBBY --file hours.json", "screenrig screen display-schedule set --tag Cafe --file hours.json");
  addCommandExamples(displaySchedule.commands.find((command) => command.name() === "clear")!,
    "screenrig screen display-schedule clear scr_LOBBY", "screenrig screen display-schedule clear --tag Cafe");
  const rebootSchedule = screen.command("reboot-schedule").description("Show, set, or clear when the backend reboots a screen's device");
  rebootSchedule.command("show").description("Show a screen's reboot schedule and its next reboot")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenRebootScheduleShow));
  const rebootScheduleSet = subcommand(rebootSchedule, "set").description("Replace the reboot schedule on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .addOption(new Option("--window <SPEC>", "Reboot at the start of this weekly window, DAYS HH:MM-HH:MM such as \"Mon-Sun 04:00-04:30\" (repeatable, at most 16); each window lasts 5 minutes to 24 hours").argParser(rebootWindowOption).conflicts(["file"]))
    .addOption(new Option("--file <FILE>", "Reboot schedule JSON {\"enabled\": true, \"windows\": [...]}, or - for stdin, instead of --window").conflicts(["window", "disabled"]))
    .addOption(new Option("--disabled", "Keep the windows and reboot nothing").conflicts(["file"]))
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenRebootScheduleSet));
  requireOptionGroup(rebootScheduleSet, "exactlyOne", ["--window", "--file"]);
  rebootSchedule.command("clear").description("Remove the reboot schedule from a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenRebootScheduleClear));
  addCommandNotes(rebootSchedule, "Reboot schedule:\n  The screen's Player must declare the reboot capability (reboot_unsupported otherwise).\n  Each --window is DAYS HH:MM-HH:MM in the screen timezone, 5 minutes to 24 hours\n  long (end <= start crosses midnight); the backend sends the normal reboot at the\n  start of every window, so \"Mon-Sun 04:00-04:30\" reboots the screen at 04:00\n  local time every day. An offline screen keeps the reboot queued only until its\n  window ends, so a late reboot never lands in business hours. screen show lists\n  such a reboot under commands with source schedule, and a planned reboot raises\n  no offline alert for ten minutes. --disabled keeps the windows and reboots\n  nothing. show prints next_reboot_at.");
  addCommandExamples(rebootSchedule.commands.find((command) => command.name() === "show")!, "screenrig screen reboot-schedule show scr_LOBBY");
  addCommandExamples(rebootScheduleSet,
    'screenrig screen reboot-schedule set scr_LOBBY --window "Mon-Sun 04:00-04:30"',
    'screenrig screen reboot-schedule set --tag Cafe --window "Mon-Fri 04:00-04:30" --window "Sat,Sun 05:00-06:00"',
    "screenrig screen reboot-schedule set scr_LOBBY --file reboots.json --expect-rev 4");
  addCommandExamples(rebootSchedule.commands.find((command) => command.name() === "clear")!,
    "screenrig screen reboot-schedule clear scr_LOBBY", "screenrig screen reboot-schedule clear --tag Cafe");
  const updateSchedule = screen.command("update-schedule").description("Set or clear the windows in which a screen's Player installs updates");
  const updateScheduleSet = subcommand(updateSchedule, "set").description("Replace the update windows on a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .addOption(new Option("--window <SPEC>", "Install updates only inside this weekly window, DAYS HH:MM-HH:MM such as \"Mon-Fri 02:00-05:00\" (repeatable, at most 16); each window lasts at least 2 hours").argParser(updateWindowOption).conflicts(["file"]))
    .addOption(new Option("--file <FILE>", "Update windows JSON {\"windows\": [...]}, or - for stdin, instead of --window").conflicts(["window"]))
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenUpdateScheduleSet));
  requireOptionGroup(updateScheduleSet, "exactlyOne", ["--window", "--file"]);
  updateSchedule.command("clear").description("Remove the update windows from a screen or a fleet of screens")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenUpdateScheduleClear));
  addCommandNotes(updateSchedule, "Update windows:\n  Only a Player that updates itself takes them (update_schedule_unsupported otherwise);\n  a store-managed Player updates through its store. Each --window is DAYS HH:MM-HH:MM in\n  the screen timezone, at least 2 hours long, with both times (an end before the start\n  runs overnight and belongs to its start day). The Player installs updates only inside\n  them. They never hold a person's screen update or reboot, and an organization release\n  ring's windows win over the screen's. screen show prints the windows and whether a\n  ring sets them (player_release).");
  addCommandExamples(updateScheduleSet,
    'screenrig screen update-schedule set scr_LOBBY --window "Mon-Fri 02:00-05:00"',
    'screenrig screen update-schedule set --tag Cafe --window "Mon-Fri 02:00-05:00" --window "Sat,Sun 01:00-06:00"',
    "screenrig screen update-schedule set scr_LOBBY --file windows.json --expect-rev 4");
  addCommandExamples(updateSchedule.commands.find((command) => command.name() === "clear")!,
    "screenrig screen update-schedule clear scr_LOBBY", "screenrig screen update-schedule clear --tag Cafe");
  const volume = screen.command("volume").description("Set a screen's volume or mute it now, or a fleet's volumes")
    .argument("[id...]", "Screen identifier; several ids target those screens in one fleet request")
    .option("--tag <TAG>", "Target every active screen carrying this tag", screenTagOption)
    .addOption(folderSelector())
    .addOption(audienceSelector())
    .addOption(new Option("--level <PERCENT>", "Volume from 0 to 100 (omitted: the screen keeps its level)").argParser(volumeLevelOption))
    .addOption(new Option("--mute", "Silence the screen; its level is kept").conflicts(["unmute"]))
    .addOption(new Option("--unmute", "Restore the sound at the screen's level").conflicts(["mute"]))
    .option("--expect-rev <REVISION>", "Optionally require this screen revision (one screen id only)", revision)
    .action(bind(handleScreenVolume));
  requireOptionGroup(volume, "atLeastOne", ["--level", "--mute", "--unmute"]);
  addCommandNotes(volume, "Volume:\n  Sets the screen's level (0 to 100), its mute, or both. --mute keeps the\n  level, so --unmute restores it. Only a Player that declares the volume\n  capability applies it; any other screen is refused with volume_unsupported\n  (exit 5) and nothing is recorded. A screen in a protected screen folder is\n  refused with protected_target (exit 5); one protected screen in a fleet\n  selection refuses the whole fleet request. An offline screen applies the\n  request from its next manifest. A change made later in the Player's settings\n  menu wins until the next request. screen show: Volume reported is what the\n  Player reached (device volume, or the Player's own gain). A video plays its\n  audio, at this volume, only when its page sets sound (playlist page add\n  --sound). At most 10 volume changes per screen per minute.");
  addCommandExamples(volume, "screenrig screen volume scr_LOBBY --level 40", "screenrig screen volume scr_LOBBY --mute", "screenrig screen volume --tag Lobby --level 25 --unmute", "screenrig screen volume --audience @audience.json --mute");
  const networkGroup = screen.command("network").description("Show a screen's network, or change its connection and IPv4 addressing remotely with an automatic rollback");
  networkGroup.command("show").description("Show a screen's network as its Player reports it and the latest network change")
    .argument("<id>", "Screen identifier")
    .action(bind(handleScreenNetworkShow));
  const networkSet = subcommand(networkGroup, "set").description("Change one screen's connection (Wi-Fi or Ethernet) and IPv4 addressing; the device restores its old settings unless it reaches screenRIG again")
    .argument("<id>", "Screen identifier")
    .addOption(new Option("--wifi <NAME>", "Route over this Wi-Fi network (1 to 32 bytes)").argParser(wifiNameOption).conflicts(["ethernet"]))
    .addOption(new Option("--ethernet", "Route over the network cable").conflicts(["wifi"]))
    .option("--hidden", "The Wi-Fi network does not broadcast its name (with --wifi)")
    .option("--password-file <FILE>", "Read the Wi-Fi password from this file, or - for stdin (never an argument); 8 to 63 printable ASCII characters or 64 hex digits; leave it out for an open network (with --wifi)")
    .addOption(new Option("--dhcp", "Take the address from the network (automatic addressing)").conflicts(["address"]))
    .addOption(new Option("--address <ADDRESS/PREFIX>", "A fixed IPv4 address and prefix length from 8 to 30, such as 192.168.1.50/24 (needs --gateway)").argParser(networkAddressOption).conflicts(["dhcp"]))
    .addOption(new Option("--gateway <ADDRESS>", "The gateway of the fixed address: another host of its network").argParser(networkGatewayOption))
    .addOption(new Option("--dns <ADDRESSES>", "Up to three DNS servers, separated by commas, such as 192.168.1.1,1.1.1.1 (with --address)").argParser(networkDnsOption))
    .addOption(new Option("--rollback-after <SECONDS>", "How long the device has to reach screenRIG on the new settings before it restores the old ones: 60 to 600 seconds (default 180)").argParser(networkRollbackOption))
    .option("--expires-in <DURATION>", "How long the change waits for an offline screen to come online: 60s to 24h, such as 30m or 2h (default 1h)", expiresInOption)
    .option("--expect-rev <REVISION>", "Optionally require this screen revision", revision)
    .action(bind(handleScreenNetworkSet));
  requireOptionGroup(networkSet, "exactlyOne", ["--wifi", "--ethernet"]);
  requireOptionGroup(networkSet, "exactlyOne", ["--dhcp", "--address"]);
  requireOptionGroup(networkSet, "together", ["--address", "--gateway"]);
  requireOptionGroup(networkSet, "requires", ["--dns", "--address"]);
  requireOptionGroup(networkSet, "requires", ["--hidden", "--wifi"]);
  requireOptionGroup(networkSet, "requires", ["--password-file", "--wifi"]);
  const update = screen.commands.find(command => command.name() === "update")!;
  // The dependency checks run first, so a lone --address is told it needs --location rather than that nothing was asked.
  requireOptionGroup(update, "requires", ["--location-name", "--location"]);
  requireOptionGroup(update, "requires", ["--address", "--location"]);
  requireOptionGroup(update, "atLeastOne", ["--name", "--playlist-id", "--clear-playlist", "--timezone", "--clear-timezone", "--field", "--unset-field", "--clear-fields", "--location", "--clear-location"]);
}

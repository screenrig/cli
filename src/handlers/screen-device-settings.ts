// Command handlers for screen display-idle, brightness, kiosk-lock and menu-pin, loaded on demand.
import type { ParsedArgs } from "../command-input.js";
import { flagBool, flagString } from "../command-input.js";
import { requireToken } from "../client.js";
import { clientFor, commandHandler, jsonBody, type CommandResult, type ResolvedCommandConfig } from "../commands.js";
import { ExitCode } from "../exit-codes.js";
import { quotedRevision } from "../if-match.js";
import { unexpectedResponseError, usageError } from "../problems.js";
import { playlistAnswerWarnings, withoutAnswerWarnings } from "../playlist-warnings.js";
import type { CliRuntime } from "../runtime.js";
import type { Screen, ScreenPatch } from "../adapters/protocol.js";
import { readAuthoringText } from "../authoring-input.js";
import {
  brightnessPatch, displayCecPatch, displayIdlePatch, displayIdleText, displayOutputPatch, kioskLockPatch, MENU_PIN_INPUT_MAX_BYTES, menuPinProblem, menuPinWrite,
} from "../screen-device-settings.js";

/** The one request a screen write sends: PATCH /api/screens/{id} with a ScreenPatch, or a sub-route of the screen. */
interface ScreenWrite {
  method: "PATCH" | "POST" | "PUT" | "DELETE"; route?: string; body?: unknown;
  /** Default true: an Idempotency-Key, with the saved recovery entry that fingerprints the body. false for a body that holds a secret. */
  idempotent?: boolean;
}

/**
 * One write to a single screen: the id is the positional after the command's
 * own words, the revision guard is optional and the write is replay-safe unless
 * it says otherwise. The
 * server owns the range and type checks.
 */
async function writeScreen(
  args: ParsedArgs, runtime: CliRuntime, resolved: ResolvedCommandConfig, command: string, write: ScreenWrite, title: (id: string) => string,
  refusal?: (error: unknown, id: string) => unknown,
): Promise<CommandResult> {
  const id = args.positionals[command.split(" ").length];
  if (!id) throw usageError(`${command} requires <id>.`);
  const client = clientFor(runtime, args, resolved.apiUrl, requireToken(resolved.token));
  const ifMatch = flagString(args.flags, "expect-rev");
  let response;
  try {
    response = await client.call({
      method: write.method,
      path: `/api/screens/${encodeURIComponent(id)}${write.route ?? ""}`,
      idempotent: write.idempotent ?? true,
      headers: ifMatch ? { "if-match": quotedRevision(ifMatch) } : undefined,
      ...(write.body === undefined ? {} : { body: write.body }),
    });
  } catch (error) {
    throw refusal ? refusal(error, id) : error;
  }
  if (write.route === "/cec") {
    const accepted = response.body as { command?: string; command_id?: string; state?: string; expires_at?: string } | undefined;
    if (response.status !== 202 || accepted?.command !== "cec" || accepted.state !== "sent" || !/^cmd_[A-Za-z0-9_-]{8,64}$/.test(accepted.command_id ?? "")
      || !Number.isFinite(Date.parse(accepted.expires_at ?? ""))) {
      throw unexpectedResponseError("Unexpected TV command response. Check screen show before sending another key.", client.requestId);
    }
    return {
      envelope: jsonBody(response, client.requestId), exitCode: ExitCode.Success,
      human: [title(id), `Command ${accepted.command_id} expires at ${accepted.expires_at}. Check screen show ${id} for the Player's result.`].join("\n"),
    };
  }
  const revision = (response.body as Screen | undefined)?.revision;
  const lifted = playlistAnswerWarnings(response.body);
  return {
    envelope: jsonBody({ ...response, body: withoutAnswerWarnings(response.body) }, client.requestId, undefined, lifted),
    exitCode: ExitCode.Success,
    human: [title(id), ...(revision !== undefined ? [`revision: ${revision}`] : []), ...lifted.map((warning) => `warning: ${warning.message}`)].join("\n"),
  };
}

/**
 * One ScreenPatch carrying only the device setting asked for: a member left
 * out stays as it is, so the other display member and every other screen
 * field are untouched.
 */
function patchDeviceSetting(
  args: ParsedArgs, runtime: CliRuntime, resolved: ResolvedCommandConfig, command: string, patch: ScreenPatch, title: (id: string) => string,
): Promise<CommandResult> {
  return writeScreen(args, runtime, resolved, command, { method: "PATCH", body: patch }, title);
}

export const handleScreenDisplayIdle = commandHandler(async (args, runtime, resolved) => {
  const patch = displayIdlePatch(flagString(args.flags, "after"), flagString(args.flags, "wake"), flagBool(args.flags, "off"));
  const idle = patch.display?.idle;
  return patchDeviceSetting(args, runtime, resolved, "screen display-idle", patch,
    (id) => (idle ? `Set display idle on ${id}: ${displayIdleText(idle)}` : `Turned off display idle on ${id}`));
}, true);

export const handleScreenBrightness = commandHandler(async (args, runtime, resolved) => {
  const patch = brightnessPatch(flagString(args.flags, "mode"));
  return patchDeviceSetting(args, runtime, resolved, "screen brightness", patch, (id) => `Set display brightness on ${id}: ${patch.display?.brightness?.mode}`);
}, true);

export const handleScreenDisplayOutput = commandHandler(async (args, runtime, resolved) => {
  const patch = displayOutputPatch(flagString(args.flags, "mode"), flagBool(args.flags, "clear"));
  const output = patch.display?.output;
  return patchDeviceSetting(args, runtime, resolved, "screen display-output", patch,
    (id) => (output ? `Set display output on ${id}: ${output.mode}` : `Cleared the display output mode on ${id}`));
}, true);

export const handleScreenCec = commandHandler(async (args, runtime, resolved) => {
  const input = flagString(args.flags, "input");
  if (input !== undefined && !/^(?:[1-9]|1[0-5])$/.test(input)) throw usageError("--input must be a TV input number from 1 to 15.");
  const body = input === undefined ? { action: flagString(args.flags, "action") } : { action: "input", input: Number(input) };
  return writeScreen(args, runtime, resolved, "screen cec", { method: "POST", route: "/cec", body },
    (id) => `Sent HDMI-CEC ${input === undefined ? body.action : "input " + input} to the Player on ${id}.`);
}, true);

export const handleScreenDisplayCec = commandHandler(async (args, runtime, resolved) => {
  const patch = displayCecPatch(flagBool(args.flags, "on"), flagBool(args.flags, "off"), flagBool(args.flags, "clear"), flagString(args.flags, "keep-awake"));
  const cec = patch.display?.cec;
  return patchDeviceSetting(args, runtime, resolved, "screen display-cec", patch,
    (id) => cec?.keep_awake !== undefined ? `Keep screen awake on ${id}: ${cec.keep_awake ? "on" : "off"}` : (cec ? `Set display CEC on ${id}: ${cec.take_input ? "the Player takes the TV's input" : "the Player leaves the TV's input alone"}` : `Cleared the display CEC setting on ${id}`));
}, true);

export const handleScreenKioskLock = commandHandler(async (args, runtime, resolved) => {
  const patch = kioskLockPatch(flagBool(args.flags, "on"), flagBool(args.flags, "off"));
  return patchDeviceSetting(args, runtime, resolved, "screen kiosk-lock", patch,
    (id) => (patch.kiosk?.lock ? `Locked kiosk on ${id}: the Player pins itself to the screen` : `Released the kiosk lock on ${id}`));
}, true);

// The PIN is read from a file or stdin, checked here, and sent only in the request body; no output, error or log carries it.
// The write is not idempotent: a saved recovery entry would keep a SHA-256 of the body in the config file, and a PIN has too few digits to survive that.
// An ambiguous failure is rerun after screen show, and a repeat sets the same PIN.
export const handleScreenMenuPinSet = commandHandler(async (args, runtime, resolved) => {
  const file = flagString(args.flags, "pin-file");
  if (file === undefined) throw usageError("screen menu-pin set requires --pin-file FILE, or - for stdin.");
  const body = menuPinWrite(await readAuthoringText(file, runtime, MENU_PIN_INPUT_MAX_BYTES));
  return writeScreen(args, runtime, resolved, "screen menu-pin set", { method: "PUT", route: "/menu-pin", body, idempotent: false }, (id) =>
    `Settings menu PIN set on ${id}; the screen applies it when it next connects`, menuPinProblem);
}, true);

export const handleScreenMenuPinClear = commandHandler(async (args, runtime, resolved) =>
  writeScreen(args, runtime, resolved, "screen menu-pin clear", { method: "DELETE", route: "/menu-pin" }, (id) =>
    `Settings menu PIN removed on ${id}; the screen applies it when it next connects, and its wrong-PIN lockout ends`, menuPinProblem), true);

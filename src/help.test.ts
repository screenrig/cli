import { ALL_COMMAND_REGISTRARS } from "./cli-commands/all.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createCommandTree, findCommand } from "./command-tree.js";
import { leafCommandPaths } from "./help.js";
import { commandHelp } from "./help-tree.js";
import { CLI_VERSION } from "./version.js";

const bin = fileURLToPath(new URL("./bin.js", import.meta.url));
function invoke(args: string[]): { data: ReturnType<typeof commandHelp> & { version?: string } } {
  return JSON.parse(execFileSync(process.execPath, [bin, "--json", ...args], {
    encoding: "utf8", env: { ...process.env, SCREENRIG_CONFIG: "/nonexistent/screenrig-help-config" },
  }));
}

test("root help is compact and every command is discoverable through immediate children", () => {
  const root = commandHelp();
  const commanderHelp = root.usage.split(/\n\nAll commands:\n/)[0]!;
  // Service status, support, messages, docs, notes, fleet links, triggers, reviews, campaigns, notifications, alerts, migrate, sources, connections, bi, schedule, audit, reports and backgrounds add nineteen immediate root groups.
  assert.ok(commanderHelp.split("\n").length <= 68);
  assert.doesNotMatch(root.usage, /localhost|log_socket|--token/);
  const discovered: string[] = [];
  function visit(path: string[]): void {
    const help = commandHelp(path);
    if (help.kind === "command") {
      if (path.join(" ") !== "help") discovered.push(path.join(" "));
      assert.ok(help.synopsis.every((line) => line.startsWith(`screenrig ${path.join(" ")}`)));
      assert.equal(help.usage.includes("\nAll commands:\n"), false);
      return;
    }
    for (const child of help.commands) {
      assert.equal(child.path.length, path.length + 1);
      visit(child.path);
    }
  }
  visit([]);
  assert.deepEqual(discovered.sort(), [
    "audit list", "audit show", "audit head", "audit verify", "audit export",
    "messages list", "messages show", "messages read",
    "docs search", "docs show",
    "reports list", "reports show", "reports subscriptions list", "reports subscriptions show", "reports subscriptions create", "reports subscriptions update", "reports subscriptions delete", "reports subscriptions send", "project export",
    "project token", "card preview", "card create", "card list", "card show", "card params", "card delete", "card data get", "card data put",
    "cards list", "cards show", "feeds get",
    "background categories", "background sets", "background show", "background apply", "background clear",
    "recovery list",
    "recovery show",
    "recovery reconcile",
    "migrate vendors",
    "migrate scan",
    "migrate apply",
    "migrate pair",
    "reviews list",
    "reviews show",
    "reviews withdraw",
    "project list",
    "organization list",
    "organization rename",
    "project create",
    "project use",
    "project moves",
    "project move",
    "project deletion-preview",
    "project delete",
    "project show",
    "project capabilities",
    "project rename",
    "invitations create",
    "invitations list",
    "invitations revoke",
    "ads networks list",
    "ads networks show",
    "ads network show",
    "ads network create",
    "ads network rate",
    "ads inventory list",
    "ads inventory update",
    "ads slots list",
    "ads slots create",
    "ads slots update",
    "ads memberships list",
    "ads memberships update",
    "ads memberships revoke",
    "ads creatives list",
    "ads creatives create",
    "ads creatives show",
    "ads campaigns list",
    "ads campaigns show",
    "ads campaigns create",
    "ads campaigns update",
    "ads campaigns preview",
    "ads campaigns activate",
    "ads campaigns pause",
    "ads campaigns resume",
    "ads campaigns accept-rates",
    "ads reviews list",
    "ads reviews approve",
    "ads reviews reject",
    "ads reviews request-changes",
    "ads reviews show",
    "ads reports spend",
    "ads reports delivery",
    "ads reports fill",
    "ads direct list",
    "ads direct show",
    "ads direct create",
    "ads direct update",
    "ads direct pause",
    "ads direct resume",
    "ads direct end",
    "ads direct report",
    "ads direct availability",
    "billing usage",
    "billing balance",
    "billing statement",
    "agent enroll",
    "agent status",
    "agent disconnect",
    "agent revoke-identity",
    "login",
    "logout",
    "service-client list",
    "service-client show",
    "service-client create",
    "service-client add-key",
    "service-client add-secret",
    "service-client remove-key",
    "service-client remove-secret",
    "service-client revoke",
    "dashboard open",
    "dashboard reset-sign-in",
    "app pack",
    "app dev",
    "app types",
    "app upload",
    "app update",
    "app releases",
    "app use-release",
    "app rename",
    "app list",
    "app show",
    "app delete",
    "app copy",
    "app move",
    "media upload",
    "media replace",
    "media versions",
    "media restore",
    "media version delete",
    "media upload-batch",
    "media show",
    "media download",
    "media list",
    "media selector-preview",
    "media update",
    "media availability",
    "media delete",
    "media copy",
    "media move",
    "media folder list",
    "media folder show",
    "media folder create",
    "media folder update",
    "media folder delete",
    "media sync account add microsoft365",
    "media sync account add dropbox",
    "media sync account add google-drive",
    "media sync account connect",
    "media sync account list",
    "media sync account show",
    "media sync account update",
    "media sync account test",
    "media sync account delete",
    "media sync create sharepoint",
    "media sync create dropbox",
    "media sync create google-drive",
    "media sync list",
    "media sync show",
    "media sync update",
    "media sync run",
    "media sync delete",
    "playlist init",
    "playlist validate",
    "playlist replace-release",
    "playlist create",
    "playlist update",
    "playlist patch",
    "playlist rename",
    "playlist export",
    "playlist import",
    "playlist preview",
    "playlist show",
    "playlist list",
    "playlist fields",
    "playlist instances",
    "playlist page add",
    "playlist page remove",
    "playlist page replace",
    "playlist revisions",
    "playlist revision show",
    "playlist promote",
    "playlist delete",
    "playlist copy",
    "playlist move",
    "screen publish",
    "screen pair",
    "screen provision",
    "browser setup",
    "fleet-links create",
    "fleet-links list",
    "fleet-links show",
    "fleet-links update",
    "fleet-links rotate",
    "fleet-links delete",
    "triggers create",
    "triggers list",
    "triggers show",
    "triggers test",
    "triggers update",
    "triggers deliveries",
    "triggers clear",
    "triggers rotate-secret",
    "triggers delete",
    "campaign list",
    "campaign show",
    "campaign create",
    "campaign update",
    "campaign preview",
    "campaign publish",
    "campaign promote",
    "campaign revisions",
    "campaign restore",
    "campaign pause",
    "campaign resume",
    "campaign delete",
    "campaign screens",
    "campaign explain",
    "schedule import",
    "schedule template",
    "screen update",
    "screen list",
    "screen live frame",
    "screen live start",
    "screen live status",
    "screen live stop",
    "screen show",
    "screen storage-forecast",
    "screen assign",
    "screen set-timezone",
    "screen wall set",
    "screen wall clear",
    "screen display-idle",
    "screen brightness",
    "screen display-output",
    "screen cec",
    "screen display-cec",
    "screen kiosk-lock",
    "screen menu-pin set",
    "screen menu-pin clear",
    "screen archive",
    "screen unarchive",
    "screen delete",
    "screen rotate-public-id",
    "screen recover",
    "screen reload",
    "screen toast",
    "screen play-page",
    "screen identify",
    "screen link create",
    "screen link delete",
    "screen link show",
    "screen suspend",
    "screen resume",
    "screen replace",
    "screen command cancel",
    "screen screenshot",
    "screen tag",
    "screen move",
    "screen folder list",
    "screen folder show",
    "screen folder create",
    "screen folder update",
    "screen folder delete",
    "kv get",
    "kv set",
    "kv delete",
    "kv list",
    "kv webhook create",
    "kv webhook list",
    "kv webhook rotate-secret",
    "kv webhook delete",
    "kv webhook update",
    "kv webhook deliveries",
    "context list",
    "context show",
    "context set",
    "context delete",
    "operations show",
    "operations wait",
    "operations cancel",
    "events list",
    "events follow",
    "playback list",
    "playback plays",
    "playback totals",
    "playback completeness",
    "screen uptime",
    "screen presence",
    "screen health-history",
    "project uptime",
    "project health-trend",
    "support status",
    "support submit",
    "support history",
    "support close",
    "support follow",
    "support read",
    "feedback bug",
    "feedback feature",
    "feedback list",
    "feedback reply",
    "feedback show",
    "screen schedule show",
    "screen schedule set",
    "screen schedule clear",
    "screen schedule revisions",
    "screen schedule restore",
    "screen schedule preview",
    "screen takeover set",
    "screen takeover clear",
    "screen reboot",
    "screen clear-cache",
    "screen restart-app",
    "screen update-software",
    "screen display set",
    "screen display clear",
    "screen display-schedule show",
    "screen display-schedule set",
    "screen display-schedule clear",
    "screen reboot-schedule show",
    "screen reboot-schedule set",
    "screen reboot-schedule clear",
    "screen update-schedule set",
    "screen update-schedule clear",
    "screen network show",
    "screen network set",
    "screen volume",
    "webhooks create",
    "webhooks list",
    "webhooks show",
    "webhooks update",
    "webhooks delete",
    "webhooks rotate-secret",
    "webhooks test",
    "webhooks deliveries",
    "notifications create",
    "notifications list",
    "notifications show",
    "notifications update",
    "notifications delete",
    "notifications rotate-secret",
    "notifications test",
    "notifications resubscribe",
    "notifications deliveries",
    "alerts list",
    "alerts show",
    "alerts ack",
    "alerts snooze",
    "alerts mute",
    "alerts mutes",
    "alerts unmute",
    "bi connection create grafana",
    "bi connection create powerbi",
    "bi connection create tableau",
    "bi connection create web",
    "bi connection list",
    "bi connection show",
    "bi connection update",
    "bi connection test",
    "bi connection browse",
    "bi connection delete",
    "bi view create",
    "bi view list",
    "bi view show",
    "bi view update",
    "bi view test",
    "bi view delete",
    "connection list",
    "connection show",
    "connection create microsoft",
    "connection create google",
    "connection update",
    "connection test",
    "connection connect",
    "connection delete",
    "source list",
    "source show",
    "source presets",
    "source create",
    "source update",
    "source test",
    "source refresh",
    "source rooms",
    "source delete",
    "doctor",
    "version",
    "status",
  ].sort());
  assert.equal(root.allCommands, undefined);
  assert.doesNotMatch(root.usage, /All commands:/);
  const inventory = leafCommandPaths(createCommandTree([], undefined, ALL_COMMAND_REGISTRARS).root);
  assert.ok(inventory.includes("help"));
  for (const path of inventory) {
    assert.ok(commandHelp([], true).usage.includes(path), path);
  }
  assert.ok(root.commands.every((child) => child.path.length === 1));
  assert.equal(root.commands.some((child) => child.name === "generate"), false);
});

test("group help stays focused and still names descendant leaf paths", () => {
  const media = commandHelp(["media"], true);
  assert.match(media.usage, /Usage: screenrig media \[options\] \[command\]/);
  assert.ok(media.commands.every((child) => child.path[0] === "media" && child.path.length === 2));
  assert.deepEqual(media.commands.map((child) => child.name), [
    "upload", "replace", "versions", "restore", "version", "upload-batch", "show", "download", "list", "selector-preview", "update", "availability", "copy", "delete", "move", "folder", "sync",
  ]);
  for (const path of leafCommandPaths(findCommand(createCommandTree([], undefined, ALL_COMMAND_REGISTRARS).root, ["media"])!)) {
    assert.ok(media.usage.includes(path), path);
  }
  assert.doesNotMatch(media.usage, /screen assign|project show|agent enroll|playlist create/);
});

test("explicit human inventory includes every leaf while default root stays compact", () => {
  const text = execFileSync(process.execPath, [bin, "help", "--all"], {
    encoding: "utf8", env: { ...process.env, SCREENRIG_CONFIG: "/nonexistent/screenrig-help-config" },
  });
  for (const path of leafCommandPaths(createCommandTree([], undefined, ALL_COMMAND_REGISTRARS).root)) {
    assert.ok(text.includes(path), path);
  }
});

test("help paths, --help, and bare groups work before configuration or authentication", () => {
  for (const path of [[], ["screen"], ["screen", "assign"], ["context"], ["context", "set"], ["context", "show"]]) {
    const flagged = invoke([...path, "--help"]);
    assert.deepEqual(flagged, invoke(["help", ...path]));
    assert.deepEqual(flagged.data.path, path);
    if (flagged.data.kind === "group") assert.deepEqual(flagged, invoke(path));
  }
  const action = invoke(["screen", "assign", "--help"]).data;
  assert.match(action.usage, /Usage: screenrig screen assign \[options\] \[id\.\.\.\]/);
  for (const name of ["--playlist-id", "--expect-rev"]) {
    const option = action.options.find((item) => item.name === name);
    assert.equal(option?.type, "value");
    assert.ok(option?.description);
  }
  assert.ok(action.options.some((option) => option.name === "--playlist-id" && option.type === "value"));
  assert.deepEqual(invoke(["context", "--help"]).data.commands.map((item) => item.name), ["list", "show", "set", "delete"]);
});

test("version aliases report version without needing a positional command", () => {
  for (const args of [["version"], ["--version"], ["-V"]]) {
    assert.equal(invoke(args).data.version, CLI_VERSION);
  }
  assert.deepEqual(invoke(["version", "--help"]).data.path, ["version"]);
});

test("unknown help paths fail rather than silently showing root help", () => {
  assert.throws(() => invoke(["help", "screen", "assgin"]), (error: unknown) => {
    const failure = error as { status: number; stdout: string };
    assert.equal(failure.status, 2);
    const envelope = JSON.parse(failure.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "usage_error");
    assert.equal(envelope.error.status, 400);
    assert.equal(Object.hasOwn(envelope, "data"), false);
    return true;
  });
});

test("help appended to an invocation resolves the command without echoing argument values", () => {
  assert.deepEqual(invoke(["screen", "assign", "scr_TEST", "--help"]), invoke(["screen", "assign", "--help"]));
  assert.deepEqual(invoke(["playlist", "show", "pl_TEST", "--help"]), invoke(["playlist", "show", "--help"]));
});

test("negative switches are documented as booleans without value placeholders", () => {
  const help = invoke(["media", "upload", "--help"]).data;
  for (const name of ["--no-wait", "--no-transcode", "--no-progress", "--no-audio"]) {
    const option = help.options.find((item) => item.name === name);
    assert.equal(option?.type, "boolean", name);
    assert.ok(option?.description, name);
    assert.match(help.usage, new RegExp(`${name}\\s+[^<\\s]`));
  }
});

test("structured discovery exposes positional cardinality, choices, defaults and examples", () => {
  const init = invoke(["playlist", "init", "--help"]).data;
  assert.deepEqual(init.arguments, [{ name: "inputs", description: "Local image/video/audio files, med_ IDs, rel_ IDs, http(s) URLs or pasted <iframe> embed codes (iframe pages) in playback order; audio becomes the soundtrack", required: true, variadic: true }]);
  assert.deepEqual(init.options.find((option) => option.name === "--fit")?.choices, ["contain", "cover", "fill"]);
  assert.equal(init.options.find((option) => option.name === "--duration-ms")?.default, undefined);
  assert.match(init.options.find((option) => option.name === "--duration-ms")?.description ?? "", /8000.*86400000 for application pages/);
  assert.ok(init.examples.length > 0);
  assert.deepEqual(init.relationships, [{ kind: "together", options: ["--target-width", "--target-height"] }]);
});

test("agent enroll declares mutually exclusive credential sources", () => {
  const enroll = invoke(["agent", "enroll", "--help"]).data;
  assert.deepEqual(enroll.relationships, [{ kind: "atMostOne", options: ["--email", "--agentid-claim"] }]);
  assert.ok(enroll.options.some((option) => option.name === "--agentid-claim"));
  assert.equal(enroll.usage.split("Provide at most one").length, 2, "notes should appear only once");
});

test("agent enroll documents --setup-code as an optional addition to either credential source", () => {
  const enroll = invoke(["agent", "enroll", "--help"]).data;
  const option = enroll.options.find((candidate) => candidate.name === "--setup-code");
  assert.equal(option?.description, "Link the new project to the website visit that showed this setup code, such as K7QX-2MPD");
  assert.equal(option?.required, false);
  assert.ok(enroll.relationships.every((relationship) => !relationship.options.includes("--setup-code")), "the code is never required or exclusive");
  assert.ok(enroll.examples.includes('screenrig agent enroll --email operator@example.com --organization "Lobby" --setup-code K7QX-2MPD'));
  assert.match(enroll.usage, /--setup-code CODE passes the setup code a person copied from the website[^.]*\(two groups of four letters and digits, case and hyphen ignored, sent as XXXX-XXXX\) and works with --email or --agentid-claim/);
  assert.match(enroll.usage, /A pending enrollment keeps its original email or AgentID claim, name, purpose, and setup code\./);
});


test("explicit JSON inventory can be scoped to a group", () => {
  assert.deepEqual(invoke(["help", "--all"]).data.allCommands, leafCommandPaths(createCommandTree([], undefined, ALL_COMMAND_REGISTRARS).root));
  const media = invoke(["help", "media", "--all"]).data;
  assert.ok(media.allCommands?.every((path) => path.startsWith("media ")));
  assert.ok(media.allCommands?.includes("media upload"));
  assert.ok(!media.allCommands?.includes("media generate"));
});

test("declared relationships and choices reject invalid commands before authentication", () => {
  for (const args of [
    ["playlist", "init", "med_TEST", "--name", "Test", "--output", "out.json", "--target-width", "1920"],
    ["playlist", "import", "bundle", "--expect-rev", "1"],
    ["notifications", "create"],
    ["notifications", "create", "--email", "owner"],
    ["notifications", "create", "--webhook", "https://hooks.example.com/x", "--conditions", "screen_offline,bogus"],
    ["notifications", "update", "ntf_NOTIFICATIONAAAAAA"],
    ["notifications", "update", "ntf_NOTIFICATIONAAAAAA", "--snooze", "soon"],
    ["alerts", "list", "--state", "closed"],
    ["alerts", "list", "--limit", "201"],
    ["alerts", "snooze", "alr_ALERTAAAAAAAAAAAAAAA"],
    ["alerts", "snooze", "alr_ALERTAAAAAAAAAAAAAAA", "--for", "soon"],
    ["alerts", "snooze", "alr_ALERTAAAAAAAAAAAAAAA", "--for", "1h", "--until", "2026-11-01T09:00:00Z"],
    ["alerts", "mute", "--for", "1h"],
    ["alerts", "mute", "--tag", "Lobby"],
    ["alerts", "mute", "--tag", "Lobby", "--for", "30d"],
  ]) {
    assert.throws(() => invoke(args), (error: unknown) => {
      const failure = error as { status: number; stdout: string };
      assert.equal(failure.status, 2);
      assert.equal(JSON.parse(failure.stdout).error.code, "usage_error");
      return true;
    });
  }
});

test("the canonical vocabulary is the only vocabulary", async () => {
  const { parseArgv } = await import("./argv.js");
  for (const [argv, flag, value] of [
    [["playlist", "init", "med_TEST", "--name", "Lobby", "--output", "out.json"], "screen-id", "scr_TEST"],
    [["screen", "pair", "--context", "Test context.", "234567"], "name", "Lobby"],
    [["screen", "provision", "--print-url"], "name", "Lobby"],
    [["kv", "get", "greeting"], "app-id", "app_TEST"],
    [["kv", "webhook", "create", "greeting"], "app-id", "app_TEST"],
  ] as const) {
    assert.equal(parseArgv([...argv, `--${flag}=${value}`]).flags[flag], value, argv.join(" "));
    assert.throws(() => parseArgv([...argv, `--${flag}=${value}`, `--${flag}=${value}`]), /only once/);
  }
  // The retired spellings are unknown options.
  for (const [argv, spelling] of [
    [["playlist", "init", "med_TEST", "--name", "Lobby", "--output", "out.json"], "--screen"],
    [["screen", "pair", "--context", "Test context.", "234567"], "--label"],
    [["screen", "provision", "--print-url"], "--label"],
    [["kv", "get", "greeting", "--app-id", "app_TEST"], "--application-id"],
    [["kv", "webhook", "create", "greeting"], "--application-id"],
    [["events", "list"], "--application-id"],
    [["events", "list"], "--cursor"],
    [["events", "follow"], "--cursor"],
    [["screen", "update", "scr_TEST", "--name", "Lobby"], "--if-match"],
  ] as const) {
    assert.throws(() => parseArgv([...argv, spelling, "x"]), /does not accept|requires/, `${argv.join(" ")} ${spelling}`);
  }
  assert.throws(() => parseArgv(["operations", "get", "op_TEST"]), /operations has no command get/);
  assert.throws(() => parseArgv(["playlist", "get", "pl_TEST"]), /playlist has no command get/);
  const selector = commandHelp(["kv", "get"]).options.find(option => option.name === "--app-id");
  assert.equal(selector?.required, true);
  assert.equal(commandHelp(["kv", "get"]).options.some(option => option.name === "--application-id"), false);
  // A webhook writes an application key or a card's document: exactly one of --app-id and --card.
  for (const action of ["create", "list", "rotate-secret", "delete"]) {
    const help = commandHelp(["kv", "webhook", action]);
    const webhookSelector = help.options.find(option => option.name === "--app-id");
    assert.equal(webhookSelector?.required, false, action);
    assert.equal(help.options.some(option => option.name === "--card"), true, action);
    const relationships = help.relationships?.map(({ kind, options }) => ({ kind, options }));
    // Only create has the vendor flags, whose own relationships come first: each describes the vendor named by --verify.
    const vendor = action === "create"
      ? [["--verify-secret-file", "--verify"], ["--verify-header", "--verify"], ["--verify-encoding", "--verify"], ["--verify-timestamp-header", "--verify"], ["--verify-tolerance", "--verify-timestamp-header"]]
        .map((options) => ({ kind: "requires", options }))
      : [];
    assert.deepEqual(relationships, [...vendor, { kind: "exactlyOne", options: ["--app-id", "--card"] }], action);
  }
  for (const action of ["update", "deliveries"]) {
    const card = commandHelp(["kv", "webhook", action]).options.find(option => option.name === "--card");
    assert.equal(card?.required, true, action);
  }
  assert.equal(commandHelp(["kv", "webhook"]).kind, "group");
});

test("value dependencies and mutation requirements fail before runtime access", async () => {
  const { executeCommand } = await import("./program.js");
  const runtime = new Proxy({}, { get() { throw new Error("Runtime must not be accessed"); } });
  for (const args of [
    ["kv", "set", "key", "--app-id", "app_TEST"],
    ["context", "set", "screen", "scr_TEST"],
    ["context", "set", "screen", "scr_TEST", "--text", "a", "--file", "b"],
    ["screen", "pair", "ABC234"],
    ["project", "create", "Menu", "--context", "a", "--context-file", "b"],
    ["screen", "provision", "--open", "--print-url"],
    ["screen", "update", "scr_TEST", "--expect-rev", "1"],
    ["media", "update", "med_TEST", "--expect-rev", "1"],
    ["feedback", "bug", "Title"],
  ]) {
    await assert.rejects(executeCommand(args, runtime as Parameters<typeof executeCommand>[1]), (error: any) => error.problem?.code === "usage_error", JSON.stringify(args));
  }
  assert.deepEqual(commandHelp(["screen", "list"]).options.find(option => option.name === "--state")?.choices, ["archived"]);
  assert.equal(commandHelp(["screen", "toast"]).options.find(option => option.name === "--level")?.default, "info");
  const set = commandHelp(["kv", "set"]);
  assert.deepEqual(set.relationships, [
    { kind: "exactlyOne", options: ["--json-value", "--file", "--value-base64"] },
  ]);
});

test("every operational command has examples that parse and stdin help matches implemented inputs", async () => {
  const { parseArgv } = await import("./argv.js");
  // Tokenize only our authored examples, preserving quoted JSON and paths.
  const words = (text: string) => [...text.matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/g)].map(match => match[1] ?? match[2] ?? match[3]!);
  for (const path of leafCommandPaths(createCommandTree([], undefined, ALL_COMMAND_REGISTRARS).root)) {
    if (path === "help") continue;
    const help = commandHelp(path.split(" "));
    assert.ok(help.examples.length > 0, path);
    for (const example of help.examples) assert.doesNotThrow(() => parseArgv(words(example).slice(1)), example);
  }
  for (const action of ["validate", "create", "update"]) {
    assert.ok(commandHelp(["playlist", action]).arguments.some(argument => argument.description.includes("stdin")), action);
  }
  assert.match(commandHelp(["screen", "publish"]).usage, /does not update an existing playlist/);
  const softwareUpdate = commandHelp(["screen", "update-software"]);
  assert.match(softwareUpdate.usage, /newest release/i);
  assert.match(softwareUpdate.notes.join("\n"), /Google Play or the Amazon Appstore/);
  assert.match(softwareUpdate.notes.join("\n"), /device\s+administrator to update managed or sideloaded installs/);
});

test("notifications help, JSON help and preflight agree on option relationships and write scope", () => {
  const create = invoke(["notifications", "create", "--help"]).data;
  assert.deepEqual(create.relationships, [
    { kind: "exactlyOne", options: ["--email", "--webhook", "--slack", "--teams", "--pagerduty", "--telegram"] },
    { kind: "atLeastOne", options: ["--conditions", "--events"] },
    { kind: "requires", options: ["--email", "--conditions"] },
    { kind: "requires", options: ["--events", "--webhook"] },
    { kind: "together", options: ["--telegram", "--telegram-chat"] },
    { kind: "requires", options: ["--active-hours", "--timezone"] },
    { kind: "requires", options: ["--timezone", "--active-hours"] },
    { kind: "requires", options: ["--outside-hours", "--active-hours"] },
  ]);
  assert.deepEqual(create.options.find((option) => option.name === "--any-tag")?.conflicts, ["--tag", "--all-tags", "--audience"]);
  assert.deepEqual(create.options.find((option) => option.name === "--min-severity")?.choices, ["info", "warning", "error"]);
  assert.deepEqual(create.options.find((option) => option.name === "--outside-hours")?.choices, ["hold", "drop"]);
  assert.match(create.options.find((option) => option.name === "--audience")?.description ?? "", /\bstdin\b/, "--audience reads stdin");
  assert.deepEqual(create.options.find((option) => option.name === "--email")?.conflicts, ["--webhook", "--slack", "--teams", "--pagerduty", "--telegram"]);
  assert.deepEqual(create.options.find((option) => option.name === "--webhook")?.conflicts, ["--email", "--slack", "--teams", "--pagerduty", "--telegram"]);
  assert.deepEqual(create.options.find((option) => option.name === "--telegram")?.conflicts, ["--email", "--webhook", "--slack", "--teams", "--pagerduty"]);
  for (const name of ["--slack", "--teams", "--pagerduty", "--telegram"]) {
    assert.match(create.options.find((option) => option.name === name)?.description ?? "", /\bstdin\b/, `${name} reads its credential from stdin`);
  }
  assert.equal(create.options.find((option) => option.name === "--tag")?.type, "value");
  assert.match(create.options.find((option) => option.name === "--conditions")?.description ?? "", /screen_offline, display_disconnected, not_in_front, running_hot, on_battery, storage_full, content_stuck, not_playing, loop_stalled, glass_blank, glass_frozen, crashing/);
  for (const sentence of ["Provide exactly one of --email or --webhook or --slack or --teams or --pagerduty or --telegram.", "Provide at least one of --conditions or --events.", "--email requires --conditions.", "--events requires --webhook.", "Provide --telegram and --telegram-chat together."]) {
    assert.equal(create.usage.split(sentence).length, 2, `${sentence} appears once in the human help`);
  }
  const update = commandHelp(["notifications", "update"]);
  assert.deepEqual(update.relationships.map((relationship) => relationship.kind), ["atLeastOne", "atMostOne"]);
  assert.deepEqual(update.relationships[1], { kind: "atMostOne", options: ["--email", "--url", "--destination"] });
  assert.match(update.options.find((option) => option.name === "--destination")?.description ?? "", /\bstdin\b/);
  assert.deepEqual(update.options.find((option) => option.name === "--tag")?.conflicts, ["--all-screens", "--any-tag", "--all-tags", "--not-tag", "--audience"]);
  assert.deepEqual(update.options.find((option) => option.name === "--not-tag")?.conflicts, ["--all-screens", "--tag", "--audience"], "--not-tag joins --any-tag and --all-tags");
  assert.deepEqual(update.options.find((option) => option.name === "--clear-active-hours")?.conflicts, ["--active-hours", "--timezone", "--outside-hours"]);
  assert.deepEqual(update.options.find((option) => option.name === "--severity")?.conflicts, ["--clear-severity"]);
  assert.deepEqual(update.options.find((option) => option.name === "--description")?.conflicts, ["--clear-description"]);
  assert.match(update.options.find((option) => option.name === "--snooze")?.description ?? "", /30m, 1h, 4h, 2d.*off/);
  for (const name of ["create", "update", "delete", "rotate-secret", "test", "list", "show", "deliveries"]) {
    const help = commandHelp(["notifications", name]);
    for (const relationship of help.relationships) {
      for (const option of relationship.options) assert.ok(help.options.some((candidate) => candidate.name === option), `${name} ${option}`);
    }
    assert.ok(help.examples.every((example) => example.startsWith(`screenrig notifications ${name}`)), name);
    assert.ok(help.examples.length > 0, name);
  }
  for (const name of ["create", "update", "delete", "rotate-secret", "test"]) {
    assert.match(commandHelp(["notifications", name]).notes.join("\n"), /needs Manage access/i, `${name} states its write scope`);
  }
  assert.deepEqual(commandHelp(["notifications"]).commands.map((child) => child.name), ["create", "list", "show", "update", "delete", "rotate-secret", "test", "resubscribe", "deliveries"]);
  assert.match(commandHelp(["notifications"]).usage, /at most 50\s+notifications of every channel/);
  assert.match(commandHelp(["webhooks"]).usage, /Email and screen alerts[\s\S]*are screenrig notifications/);
});

test("alerts help, JSON help and preflight agree on option relationships, choices and scope", () => {
  const mute = commandHelp(["alerts", "mute"]);
  assert.deepEqual(mute.relationships, [
    { kind: "atLeastOne", options: ["--screen-id", "--tag", "--audience"] },
    { kind: "exactlyOne", options: ["--for", "--until"] },
  ]);
  assert.deepEqual(mute.options.find((option) => option.name === "--for")?.conflicts, ["--until"]);
  assert.deepEqual(mute.options.find((option) => option.name === "--until")?.conflicts, ["--for"]);
  for (const name of ["--screen-id", "--tag", "--audience", "--note"]) assert.equal(mute.options.find((option) => option.name === name)?.type, "value", name);
  assert.match(mute.options.find((option) => option.name === "--audience")?.description ?? "", /exactly one of all, any, not, tag or screen_id[^]*\bstdin\b/, "--audience names its members and reads stdin");
  for (const sentence of ["Provide at least one of --screen-id or --tag or --audience.", "Provide exactly one of --for or --until."]) {
    assert.equal(mute.usage.split(sentence).length, 2, `${sentence} appears once in the human help`);
  }
  const snooze = commandHelp(["alerts", "snooze"]);
  assert.deepEqual(snooze.relationships, [{ kind: "exactlyOne", options: ["--for", "--until"] }]);
  assert.deepEqual(snooze.arguments.map((argument) => [argument.name, argument.required]), [["id", true]]);
  const list = commandHelp(["alerts", "list"]);
  assert.deepEqual(list.options.find((option) => option.name === "--state")?.choices, ["open", "resolved", "all"]);
  assert.equal(list.options.find((option) => option.name === "--state")?.default, "open");
  assert.deepEqual(list.relationships, []);
  for (const name of ["list", "show", "ack", "snooze", "mute", "mutes", "unmute"]) {
    const help = commandHelp(["alerts", name]);
    for (const relationship of help.relationships) {
      for (const option of relationship.options) assert.ok(help.options.some((candidate) => candidate.name === option), `${name} ${option}`);
    }
    assert.ok(help.examples.length > 0, name);
    assert.ok(help.examples.every((example) => example.startsWith(`screenrig alerts ${name}`)), name);
    // The JSON a caller reads through the binary is the same document the human help prints.
    assert.deepEqual(invoke(["alerts", name, "--help"]).data, JSON.parse(JSON.stringify(help)), name);
  }
  for (const name of ["ack", "snooze", "mute", "unmute"]) {
    assert.match(commandHelp(["alerts", name]).notes.join("\n"), /Needs Manage access\./, `${name} states its write scope`);
  }
  for (const name of ["list", "show", "mutes"]) {
    assert.match(commandHelp(["alerts", name]).notes.join("\n"), /Read only access is enough\./, `${name} states its read scope`);
  }
  assert.deepEqual(commandHelp(["alerts"]).commands.map((child) => child.name), ["list", "show", "ack", "snooze", "mute", "mutes", "unmute"]);
  const group = commandHelp(["alerts"]).usage;
  assert.match(group, /screen_offline, display_disconnected, not_in_front,\s+running_hot, on_battery, storage_full, content_stuck, not_playing,\s+loop_stalled, glass_blank or glass_frozen\)/);
  assert.match(group, /crashing is a notice, never\s+an alert/);
  assert.match(group, /has at most 50\s+current mutes/);
  assert.match(commandHelp(["notifications"]).usage, /running_hot,\s+on_battery,\s+storage_full, content_stuck, not_playing, loop_stalled, glass_blank, glass_frozen or crashing/);
  assert.match(commandHelp(["notifications", "create"]).notes.join("\n"), /not_playing \(the Player shows an error instead of its content\), loop_stalled \(no media start has reached ScreenRig/);
  assert.match(commandHelp(["webhooks"]).usage, /content stuck, not playing, crashing\) are screenrig notifications/);
});

test("media upload help states the video limit of each plan", () => {
  const help = JSON.stringify(commandHelp(["media", "upload"]));
  assert.match(help, /500,000,000 bytes \(500 MB\) on Standard/);
  assert.match(help, /1,000,000,000 bytes \(1 GB\) on every other plan/);
  assert.match(help, /media_video_bytes/);
});

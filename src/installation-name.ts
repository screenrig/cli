import { hostname } from "node:os";
import type { HostSettings } from "./host-settings.js";

function harness(source: string | undefined): string {
  switch (source?.split("/", 1)[0]) {
    case "claude": return "Claude Code";
    case "codex": return "Codex";
    case "grok": return "Grok";
    case "hermes": return "Hermes";
    default: return "CLI";
  }
}

/** Only send a useful short machine label. The server names unknown installations by platform and ID. */
export function installationName(settings: HostSettings, source: string | undefined, readHost = hostname): string | undefined {
  if (settings.SCREENRIG_NO_HOSTNAME === "1") return undefined;
  const client = harness(source);
  if (settings.CODESPACES === "true" || settings.CLOUD_SHELL === "true") return `${client} · Cloud`;
  let host: string;
  try {
    host = readHost();
  } catch {
    return undefined;
  }
  const short = host.split(".", 1)[0];
  if (!short || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(short)
    || /^(?:localhost|localhost6|localdomain|unknown|docker|container|sandbox|[0-9]+|[a-f0-9-]{12,})$/i.test(short)
    || /screenrig-|^ip-(?:\d+-){3}\d+$|-[a-z0-9]{9,10}-[a-z0-9]{5}$/i.test(short)) return undefined;
  return `${client} · ${short}`;
}

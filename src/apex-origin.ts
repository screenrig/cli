/**
 * Derive the apex host (where the dashboard and browser handoff live) from an
 * API hostname by stripping the leading `api.` label for ScreenRig origins and
 * RFC 2606 `.test` test origins.
 */
const SUPPORTED_API_HOST = /^api\.((?:[a-z0-9-]+\.)*screenrig\.(?:ai|localhost)|(?:[a-z0-9-]+\.)+test)$/;

export function apexHost(apiHostname: string): string | undefined {
  const match = SUPPORTED_API_HOST.exec(apiHostname.toLowerCase());
  return match?.[1];
}

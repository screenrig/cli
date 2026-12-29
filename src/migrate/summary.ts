import type { ApplyData } from "./apply.js";
import type { Counts, Report } from "./report.js";

/** An explicit allowlist. The on-disk scan and map contain private names,
 * URLs, paths and pairing state that are never needed for a progress review. */
function inventory(counts: Counts): Counts {
  const { media, playlists, layouts, schedules, groups, screens } = counts;
  return { media, playlists, layouts, schedules, groups, screens };
}

export function migrationSummary(report: Report, result?: { data: ApplyData; projectId: string }) {
  const scan = {
    schema: "screenrig.migration-summary/v1",
    vendor: report.vendor,
    scanned_at: report.scanned_at,
    found: inventory(report.found),
    importable: inventory(report.importable),
    omitted: report.not_imported.length,
    changed: report.lossy.length,
  };
  if (!result) return { ...scan, step: "scan" };
  const { data, projectId } = result;
  const rows = Object.values(data.plan ?? data.applied ?? {});
  const totals = rows.reduce((sum, row) => ({
    create: sum.create + row.create + row.recreate,
    reuse: sum.reuse + row.reuse,
    waiting: sum.waiting + row.waiting,
    failed: sum.failed + row.fail,
  }), { create: 0, reuse: 0, waiting: 0, failed: 0 });
  const screens = data.placeholders;
  const count = (state: "linked" | "unlinked" | "paired" | "finished") =>
    Array.isArray(screens) ? screens.filter(row => row.state === state).length : screens[state];
  return {
    ...scan,
    step: data.dry_run ? "plan" : "apply",
    project_id: projectId,
    totals,
    ...(data.bytes !== undefined ? { bytes: data.bytes } : {}),
    pairing: { pending: count("linked") + count("unlinked"), paired: count("paired") + count("finished") },
    stopped: data.stopped !== undefined,
  };
}

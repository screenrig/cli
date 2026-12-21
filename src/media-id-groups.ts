import type { ApiClient } from "./client.js";
import type { MediaRecord } from "./adapters/protocol.js";
import { unexpectedResponseError, usageError } from "./problems.js";
import { readWithRetryAfter, type ReadTiming } from "./rate-limits.js";

/** GET /api/media accepts up to 200 distinct ids and 4096 characters including commas.
 * Keep first occurrence order. An oversized id stands alone for lookup by id. */
export function mediaIdGroups(ids: ReadonlySet<string>): string[][] {
  const groups: string[][] = [];
  let group: string[] = [], length = 0;
  for (const id of ids) {
    if (group.length && (group.length >= 200 || length + id.length > 4096)) {
      groups.push(group);
      group = [];
      length = 0;
    }
    group.push(id);
    length += id.length + 1;
  }
  if (group.length) groups.push(group);
  return groups;
}

/** Resolve supplied ids once per invocation. Start each batch at its first input,
 * so an earlier bad file, address or missing id still stops preparation first. */
export function mediaReader(client: ApiClient, ids: string[], timing: ReadTiming = {}) {
  const records = new Map<string, MediaRecord>();
  // A detail read can address any granted project. A list requires one project
  // and its Library can differ from the projects reachable by id.
  const groups = client.singleProjectScope ? mediaIdGroups(new Set(ids)) : [];
  let next = 0, library: string[] = [];
  const collect = async (ids: string[], fromLibrary: boolean) => {
    const response = await readWithRetryAfter(timing, () => client.listAll("/api/media", {
      ids: ids.join(","), ...(fromLibrary ? { library: "true" } : {}),
    }));
    const items = (response.body as { items?: MediaRecord[] })?.items;
    if (!Array.isArray(items)) throw unexpectedResponseError("The project did not return its media list.", client.requestId);
    const requested = new Set(ids);
    for (const row of items) {
      if (!requested.has(row?.id) || row.state !== "ready" || (row.library === true) !== fromLibrary) continue;
      if (["image", "video", "audio"].includes(row.primitive)) records.set(row.id, row);
    }
  };
  return async (id: string) => {
    const cached = records.get(id);
    if (cached) return cached;
    const group = groups[next];
    if (group?.[0] === id) {
      next++;
      if (group.length > 1) {
        await collect(group, false);
        library = group.filter(item => !records.has(item));
      }
    }
    // Several misses may all belong to the organization Library. Resolve a
    // single id or any remaining miss by id for the original error and scope.
    if (library.length > 1 && library[0] === id) await collect(library, true);
    const item = records.get(id);
    if (item) return item;
    const response = await readWithRetryAfter(timing, () => client.call({ method: "GET", path: `/api/media/${id}` }));
    const record = response.body as MediaRecord;
    if (record?.id !== id) throw usageError("Media response identity did not match.");
    records.set(id, record);
    return record;
  };
}

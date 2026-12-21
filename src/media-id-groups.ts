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

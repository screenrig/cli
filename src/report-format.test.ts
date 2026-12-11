import assert from "node:assert/strict";
import { test } from "node:test";
import { renderReportCsv, renderReportXlsx, tableFromAudit, tableFromJson, type ReportTable } from "./report-format.js";

function readZip(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= zip.length && view.getUint32(offset, true) === 0x04034b50) {
    assert.equal(view.getUint16(offset + 8, true), 0);
    const size = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = decoder.decode(zip.subarray(offset + 30, offset + 30 + nameLen));
    const start = offset + 30 + nameLen + extraLen;
    files.set(name, decoder.decode(zip.subarray(start, start + size)));
    offset = start + size;
  }
  return files;
}

const SAMPLE: ReportTable = {
  kind: "fleet_health",
  title: "Fleet health by folder",
  generated_at: "2026-10-29T09:00:00Z",
  from: "2026-10-01",
  to: "2026-10-29",
  columns: [
    { key: "group", label: "Folder", type: "text" },
    { key: "screens", label: "Screens", type: "int" },
    { key: "availability", label: "Availability %", type: "percent" },
  ],
  rows: [
    { group: "Tower / Lobby", screens: 4, availability: 99.5 },
    { group: '=CMD|" /C calc"', screens: 1, availability: 50 },
  ],
  totals: { screens: 5, availability: 89.6 },
};

test("renderReportCsv writes UTF-8 CSV without BOM, formula-safe, with totals", () => {
  const csv = new TextDecoder().decode(renderReportCsv(SAMPLE));
  assert.ok(csv.startsWith("Folder,Screens,Availability %\n"));
  assert.ok(csv.includes('Tower / Lobby,4,99.50\n'));
  assert.ok(csv.includes('"\'=CMD|"" /C calc""",1,50.00\n'));
  assert.ok(csv.includes("Total,5,89.60\n"));
});

test("renderReportXlsx writes a valid STORE-ZIP OOXML workbook with sharedStrings and numeric cells", () => {
  const bytes = renderReportXlsx(SAMPLE);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const entries = readZip(bytes);
  assert.ok(entries.has("xl/sharedStrings.xml"));
  assert.ok(entries.has("xl/worksheets/sheet1.xml"));
  const strings = entries.get("xl/sharedStrings.xml")!;
  assert.ok(strings.includes("Tower / Lobby"));
  assert.ok(strings.includes("Screens"));
  const sheet = entries.get("xl/worksheets/sheet1.xml")!;
  assert.ok(sheet.includes("<v>4</v>"));
  assert.ok(sheet.includes("<v>99.5</v>"));
  assert.ok(sheet.includes('state="frozen"'));
});

test("tableFromJson flattens nested objects and infers column types", () => {
  const table = tableFromJson("alerts_list", "Alerts", {
    items: [{ id: "alt_1", screen: { label: "Lobby" }, count: 2, since: "2026-10-29T10:00:00Z" }],
    next_cursor: null,
  }, new Date("2026-10-29T12:00:00Z"));
  assert.deepEqual(table.columns.map((c) => [c.key, c.type]), [
    ["id", "text"],
    ["screen.label", "text"],
    ["count", "int"],
    ["since", "datetime"],
  ]);
  assert.equal(table.rows[0]?.["screen.label"], "Lobby");
});

test("tableFromAudit reverses entries oldest-first and includes chain head totals", () => {
  const hash = "a".repeat(64);
  const table = tableFromAudit(
    [
      {
        id: "aud_2", at: "2026-10-29T11:00:00Z", source: "dashboard", action: "screen.update",
        actor: { kind: "person", id: "usr_1", name: "Owner" }, resource: { type: "screen", id: "scr_1", name: "B" },
        changes: [{ path: "/label", before: "A", after: "B" }], seq: 2, hash,
      },
      {
        id: "aud_1", at: "2026-10-29T10:00:00Z", source: "api", action: "screen.update",
        actor: { kind: "service_client", id: "svc_1" }, resource: { type: "screen", id: "scr_1", name: "A" },
        changes: [{ path: "/label", before: "Init", after: "A" }], seq: 1, hash: "b".repeat(64),
      },
    ],
    { seq: 2, hash, floor_seq: 1, floor_hash: "b".repeat(64), unsealed: 0 },
    { now: new Date("2026-10-29T12:00:00Z") },
  );
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0]?.entry, "aud_1");
  assert.equal(table.rows[1]?.entry, "aud_2");
  assert.equal(table.totals?.hash, hash);
});

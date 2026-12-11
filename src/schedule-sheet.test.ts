import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  buildTemplateCsv,
  buildTemplateXlsx,
  formatNumericIdentifier,
  MAX_SHEET_BYTES,
  parseScheduleCsv,
  parseScheduleXlsx,
  SCHEDULE_IMPORT_TEMPLATE,
  SheetParseError,
  xlsxFormatHasClock,
} from "./schedule-sheet.js";

const enc = new TextEncoder();

function makeTestZip(
  entries: readonly {
    readonly name: string;
    readonly data: Uint8Array;
    readonly method?: number;
    readonly flags?: number;
    readonly declaredUncompressed?: number;
  }[],
): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let v = i;
    for (let b = 0; b < 8; b += 1) v = (v & 1) !== 0 ? (v >>> 1) ^ 0xedb88320 : v >>> 1;
    crcTable[i] = v >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.byteLength; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const prepared = entries.map((entry) => {
    const method = entry.method ?? 8;
    const payload = method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    return {
      nameBytes: enc.encode(entry.name),
      payload,
      crc: crc32(entry.data),
      method,
      flags: entry.flags ?? 0x0800,
      uncompressedSize: entry.declaredUncompressed ?? entry.data.byteLength,
      offset: 0,
    };
  });

  let localTotal = 0;
  let cdTotal = 0;
  for (const item of prepared) {
    item.offset = localTotal;
    localTotal += 30 + item.nameBytes.byteLength + item.payload.byteLength;
    cdTotal += 46 + item.nameBytes.byteLength;
  }

  const out = new Uint8Array(localTotal + cdTotal + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, item.flags, true);
    view.setUint16(pos + 8, item.method, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.payload.byteLength, true);
    view.setUint32(pos + 22, item.uncompressedSize, true);
    view.setUint16(pos + 26, item.nameBytes.byteLength, true);
    out.set(item.nameBytes, pos + 30);
    pos += 30 + item.nameBytes.byteLength;
    out.set(item.payload, pos);
    pos += item.payload.byteLength;
  }

  const cdStart = pos;
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, item.flags, true);
    view.setUint16(pos + 10, item.method, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.payload.byteLength, true);
    view.setUint32(pos + 24, item.uncompressedSize, true);
    view.setUint16(pos + 28, item.nameBytes.byteLength, true);
    view.setUint32(pos + 42, item.offset, true);
    out.set(item.nameBytes, pos + 46);
    pos += 46 + item.nameBytes.byteLength;
  }

  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, cdTotal, true);
  view.setUint32(pos + 16, cdStart, true);
  return out;
}

function makeWorkbook(opts: {
  sheetXml: string;
  sharedStringsXml?: string;
  stylesXml?: string;
  date1904?: boolean;
  sheetPath?: string;
  method?: number;
  extraEntries?: readonly { readonly name: string; readonly data: Uint8Array; readonly method?: number; readonly flags?: number; readonly declaredUncompressed?: number }[];
}): Uint8Array {
  const sheetPath = opts.sheetPath ?? "xl/worksheets/sheet1.xml";
  const sheetTarget = sheetPath.startsWith("xl/") ? sheetPath.slice(3) : `/${sheetPath}`;
  const workbookPr = opts.date1904 ? "<workbookPr date1904=\"1\"/>" : "";
  const rels = [
    `<Relationship Id="rIdSheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${sheetTarget}"/>`,
    ...(opts.sharedStringsXml !== undefined
      ? ["<Relationship Id=\"rIdSS\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/>"]
      : []),
    ...(opts.stylesXml !== undefined
      ? ["<Relationship Id=\"rIdStyles\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>"]
      : []),
  ].join("");

  const entries: { name: string; data: Uint8Array; method?: number; flags?: number; declaredUncompressed?: number }[] = [
    {
      name: "_rels/.rels",
      data: enc.encode("<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>"),
      method: opts.method,
    },
    {
      name: "xl/workbook.xml",
      data: enc.encode(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${workbookPr}<sheets><sheet name="First" sheetId="1" r:id="rIdSheet"/></sheets></workbook>`),
      method: opts.method,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: enc.encode(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`),
      method: opts.method,
    },
    { name: sheetPath, data: enc.encode(opts.sheetXml), method: opts.method },
  ];
  if (opts.sharedStringsXml !== undefined) entries.push({ name: "xl/sharedStrings.xml", data: enc.encode(opts.sharedStringsXml), method: opts.method });
  if (opts.stylesXml !== undefined) entries.push({ name: "xl/styles.xml", data: enc.encode(opts.stylesXml), method: opts.method });
  if (opts.extraEntries !== undefined) entries.push(...opts.extraEntries);
  return makeTestZip(entries);
}

test("parseScheduleCsv reads BOM, aliases, blank lines, semicolon delimiters, lazy quotes and ignored columns", () => {
  const csv = "\uFEFF\nScreen Code,File name,From,Until,Floor\nLOBBY-01,welcome.jpg,2026-11-05 18:00,2026-11-08 02:00,3\n\nLOBBY-02,\"sale, \"\"vip\"\".mp4\",2026-11-06,2026-11-09,4\n";
  assert.deepEqual(parseScheduleCsv(enc.encode(csv)), [
    { row: 3, target: "LOBBY-01", content: "welcome.jpg", start: "2026-11-05 18:00", end: "2026-11-08 02:00", Floor: "3" },
    { row: 5, target: "LOBBY-02", content: "sale, \"vip\".mp4", start: "2026-11-06", end: "2026-11-09", Floor: "4" },
  ]);

  const semi = "Screen;File;Start;Name\r\nR-01;clip.mp4;2026-11-05;He said \"hi\"\r\n";
  assert.deepEqual(parseScheduleCsv(enc.encode(semi)), [
    { row: 2, target: "R-01", content: "clip.mp4", start: "2026-11-05", name: "He said \"hi\"" },
  ]);

  assert.throws(() => parseScheduleCsv(new Uint8Array([0xff, 0xfe])), (e: unknown) => e instanceof SheetParseError && e.code === "not_utf8");
  assert.throws(() => parseScheduleCsv(enc.encode("Screen,Start\nL-01,2026-11-05\n")), (e: unknown) => e instanceof SheetParseError && e.code === "missing_content");
  assert.throws(() => parseScheduleCsv(new Uint8Array(MAX_SHEET_BYTES + 1)), (e: unknown) => e instanceof SheetParseError && e.code === "too_large");
});

test("parseScheduleXlsx handles custom sheet targets, 1900/1904 dates, midnight styles and formatted identifiers", async () => {
  const book = makeWorkbook({
    sheetPath: "xl/worksheets/custom.xml",
    sharedStringsXml:
      "<sst xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">" +
      "<si><t>Room ID</t></si><si><r><t>Con</t></r><r><t>tent</t></r></si>" +
      "<si><t>Start</t></si><si><t>End</t></si><si><t>Daily start</t></si>" +
      "</sst>",
    stylesXml:
      "<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">" +
      "<numFmts count=\"3\">" +
      "<numFmt numFmtId=\"164\" formatCode=\"0000\"/>" +
      "<numFmt numFmtId=\"165\" formatCode=\"&quot;playlist:Room &quot;000\"/>" +
      "<numFmt numFmtId=\"166\" formatCode=\"yyyy-mm-dd hh:mm\"/>" +
      "</numFmts>" +
      "<cellXfs count=\"5\"><xf numFmtId=\"0\"/><xf numFmtId=\"164\"/><xf numFmtId=\"165\"/><xf numFmtId=\"166\"/><xf numFmtId=\"14\"/></cellXfs></styleSheet>",
    sheetXml:
      "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>" +
      "<row r=\"2\"><c r=\"A2\" t=\"s\"><v>0</v></c><c r=\"B2\" t=\"s\"><v>1</v></c><c r=\"C2\" t=\"s\"><v>2</v></c><c r=\"D2\" t=\"s\"><v>3</v></c><c r=\"E2\" t=\"s\"><v>4</v></c></row>" +
      "<row r=\"3\"><c r=\"A3\" s=\"1\"><v>12</v></c><c r=\"B3\" s=\"2\"><v>12</v></c><c r=\"C3\" s=\"4\"><v>48526</v></c><c r=\"D3\" s=\"3\"><v>48526</v></c><c r=\"E3\" s=\"3\"><v>0.375</v></c></row>" +
      "</sheetData></worksheet>",
  });
  const rows = await parseScheduleXlsx(book);
  assert.deepEqual(rows, [{ row: 3, target: "0012", content: "playlist:Room 012", start: "2032-11-08", end: "2032-11-08T00:00", daily_start: "0.375" }]);

  const book1904 = makeWorkbook({
    date1904: true,
    sheetXml:
      "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>" +
      "<row r=\"1\"><c t=\"inlineStr\"><is><t>Target</t></is></c><c t=\"inlineStr\"><is><t>Content</t></is></c><c t=\"inlineStr\"><is><t>Start</t></is></c></row>" +
      "<row r=\"2\"><c t=\"inlineStr\"><is><t>L-01</t></is></c><c t=\"inlineStr\"><is><t>a.jpg</t></is></c><c><v>47064</v></c></row>" +
      "</sheetData></worksheet>",
  });
  assert.deepEqual(await parseScheduleXlsx(book1904), [{ row: 2, target: "L-01", content: "a.jpg", start: "2032-11-08" }]);

  assert.equal(formatNumericIdentifier(12, "12", 164, "\"R\"000"), "R012");
  assert.equal(formatNumericIdentifier(12, "12", 164, "0.00"), "12.00");
  assert.equal(xlsxFormatHasClock(22, undefined, 48526), true);
  assert.equal(xlsxFormatHasClock(164, "[>=50000]yyyy-mm-dd;yyyy-mm-dd hh:mm", 48526), true);
  assert.equal(xlsxFormatHasClock(164, "yyyy-mm-dd \"hh:mm\"", 48526), false);
});

test("parseScheduleXlsx enforces zip-bomb, encryption, compression and part limits", async () => {
  const hugeXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${" ".repeat(9 * 1024 * 1024)}</sheetData></worksheet>`;
  const bomb = makeWorkbook({ sheetXml: hugeXml, method: 8 });
  await assert.rejects(() => parseScheduleXlsx(bomb), (e: unknown) => e instanceof SheetParseError && e.code === "expanded_too_large");

  const encrypted = makeTestZip([{ name: "xl/workbook.xml", data: enc.encode("x"), method: 0, flags: 0x0001 }]);
  await assert.rejects(() => parseScheduleXlsx(encrypted), (e: unknown) => e instanceof SheetParseError && e.code === "encrypted_xlsx");

  const unsupported = makeTestZip([{ name: "xl/workbook.xml", data: enc.encode("x"), method: 9 }]);
  await assert.rejects(() => parseScheduleXlsx(unsupported), (e: unknown) => e instanceof SheetParseError && e.code === "unsupported_compression");
});

test("CSV and XLSX template writers round-trip identically", async () => {
  const csvRows = parseScheduleCsv(enc.encode(buildTemplateCsv()));
  const xlsxRows = await parseScheduleXlsx(buildTemplateXlsx());
  assert.equal(csvRows.length, SCHEDULE_IMPORT_TEMPLATE.rows.length);
  assert.deepEqual(xlsxRows, csvRows);
});

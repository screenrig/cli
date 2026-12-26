// Pure TypeScript CSV and OOXML XLSX report formatters for the CLI (zero
// external dependencies). Reports and logs stay JSON on the wire; the CLI
// writes RFC 4180 CSV (formula-safe) and valid .xlsx workbooks locally.

export interface ReportColumn {
  key: string;
  label: string;
  type: string;
}

export interface ReportTable {
  kind: string;
  title: string;
  subtitle?: string;
  generated_at?: string;
  from?: string;
  to?: string;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  totals?: Record<string, unknown>;
  notes?: string[];
  truncated?: boolean;
  prepared_for?: string;
}

export interface AuditEntryRecord {
  id: string;
  at: string;
  source: string;
  action: string;
  actor?: { kind?: string; id?: string; name?: string };
  resource?: { type?: string; id?: string; name?: string };
  changes?: Array<{ path: string; before?: unknown; after?: unknown }>;
  request_id?: string;
  seq?: number;
  hash?: string;
}

export interface AuditHeadRecord {
  seq?: number;
  hash?: string;
  floor_seq?: number;
  floor_hash?: string;
  unsealed?: number;
}

export const REPORT_MAX_ROWS = 50_000;
export const REPORT_TRUNCATED = "This report is incomplete. Narrow the date range or filters and export again.";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcMinute(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

function formatGeneratedUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]!} ${date.getUTCFullYear()} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
}

function formatDecimal(value: number): string {
  const fixed = value.toFixed(2);
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
}

function cellText(column: { type: string }, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    if (column.type === "date" && value.length >= 10 && DAY_RE.test(value.slice(0, 10))) return value.slice(0, 10);
    if (column.type === "datetime" && value.includes("T")) return formatUtcMinute(value);
    return value;
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    if (column.type === "percent" || column.type === "hours") return value.toFixed(2);
    if (column.type === "int") return String(Math.round(value));
    return formatDecimal(value);
  }
  return JSON.stringify(value);
}

function csvCellText(column: { type: string }, value: unknown): string {
  const text = cellText(column, value);
  if (typeof value === "string" && text !== "" && FORMULA_PREFIX_RE.test(text)) {
    return `'${text}`;
  }
  return text;
}

function csvQuote(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** True when `body` already has the `GET /api/reports/{kind}` JSON table shape. */
export function isReportTable(body: unknown): body is ReportTable {
  if (!isRecord(body)) return false;
  return typeof body.kind === "string" && typeof body.title === "string" && Array.isArray(body.columns) && Array.isArray(body.rows);
}

/** Keep complete files unchanged. A partial file must still say so when shared without its CLI output. */
function truncationNotes(table: ReportTable): string[] {
  return table.truncated ? [REPORT_TRUNCATED, ...(table.notes ?? [])] : [];
}

/** Encodes a report table as UTF-8 RFC 4180 CSV bytes (formula-safe, with totals row). */
export function renderReportCsv(table: ReportTable): Uint8Array {
  const lines: string[] = [table.columns.map((column) => csvQuote(column.label)).join(",")];
  for (const row of table.rows) {
    lines.push(table.columns.map((column) => csvQuote(csvCellText(column, row[column.key]))).join(","));
  }
  for (const note of truncationNotes(table)) {
    lines.push(csvQuote(`Note: ${note}`) + ",".repeat(Math.max(0, table.columns.length - 1)));
  }
  if (table.totals && Object.keys(table.totals).length > 0 && table.columns.length > 0) {
    const cells = table.columns.map((column) => csvCellText(column, table.totals?.[column.key]));
    if (cells[0] === "") cells[0] = "Total";
    lines.push(cells.map(csvQuote).join(","));
  }
  return new TextEncoder().encode(`${lines.join("\n")}\n`);
}

// ---- Zero-dependency STORE-ZIP OOXML .xlsx writer ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeStoreZip(entries: readonly { name: string; data: Uint8Array }[]): Uint8Array {
  const encoder = new TextEncoder();
  const names = entries.map((entry) => encoder.encode(entry.name));
  const offsets: number[] = [];
  let localSize = 0;
  let centralSize = 0;
  for (let i = 0; i < entries.length; i++) {
    offsets.push(localSize);
    localSize += 30 + names[i]!.length + entries[i]!.data.length;
    centralSize += 46 + names[i]!.length;
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  let pos = 0;
  for (let i = 0; i < entries.length; i++) {
    const name = names[i]!;
    const data = entries[i]!.data;
    const crc = crc32(data);
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 0x0800, true);
    view.setUint16(pos + 8, 0, true);
    view.setUint16(pos + 12, 0x21, true);
    view.setUint32(pos + 14, crc, true);
    view.setUint32(pos + 18, data.length, true);
    view.setUint32(pos + 22, data.length, true);
    view.setUint16(pos + 26, name.length, true);
    out.set(name, pos + 30);
    out.set(data, pos + 30 + name.length);
    pos += 30 + name.length + data.length;
  }
  const centralStart = pos;
  for (let i = 0; i < entries.length; i++) {
    const name = names[i]!;
    const data = entries[i]!.data;
    const crc = crc32(data);
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, 0x0800, true);
    view.setUint16(pos + 14, 0x21, true);
    view.setUint32(pos + 16, crc, true);
    view.setUint32(pos + 20, data.length, true);
    view.setUint32(pos + 24, data.length, true);
    view.setUint16(pos + 28, name.length, true);
    view.setUint32(pos + 42, offsets[i]!, true);
    out.set(name, pos + 46);
    pos += 46 + name.length;
  }
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 8, entries.length, true);
  view.setUint16(pos + 10, entries.length, true);
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, centralStart, true);
  return out;
}

function xmlEscape(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0x26) out += "&amp;";
    else if (code === 0x3c) out += "&lt;";
    else if (code === 0x3e) out += "&gt;";
    else if (code === 0x22) out += "&quot;";
    else out += text[i]!;
  }
  return out;
}

function columnLetters(index1Based: number): string {
  let n = index1Based;
  let name = "";
  while (n > 0) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

const STYLE_TITLE = 1;
const STYLE_NOTE = 2;
const STYLE_HEADER = 3;
const STYLE_TOTAL_TEXT = 10;
const TYPE_STYLE: Record<string, { normal: number; total: number }> = {
  int: { normal: 4, total: 11 },
  decimal: { normal: 5, total: 12 },
  percent: { normal: 6, total: 13 },
  hours: { normal: 7, total: 14 },
  date: { normal: 8, total: 15 },
  datetime: { normal: 9, total: 16 },
};

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="5">
    <numFmt numFmtId="164" formatCode="#,##0"/>
    <numFmt numFmtId="165" formatCode="#,##0.00"/>
    <numFmt numFmtId="166" formatCode="0.00"/>
    <numFmt numFmtId="167" formatCode="yyyy-mm-dd"/>
    <numFmt numFmtId="168" formatCode="yyyy-mm-dd hh:mm"/>
  </numFmts>
  <fonts count="5">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><name val="Calibri"/></font>
    <font><sz val="11"/><color rgb="FF595959"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left/><right/><top style="thin"><color rgb="FF1F2937"/></top><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="17">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="166" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="167" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="168" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

const WORKBOOK_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

const WORKBOOK_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;

function excelSerialDate(iso: string, dateOnly: boolean): number | undefined {
  const ms = dateOnly ? Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) : Date.parse(iso);
  return Number.isFinite(ms) ? ms / 86_400_000 + 25569 : undefined;
}

/** Encodes a report table as a valid OOXML `.xlsx` workbook. */
export function renderReportXlsx(table: ReportTable): Uint8Array {
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  let stringRefs = 0;
  const intern = (raw: string): number => {
    stringRefs++;
    const existing = stringIndex.get(raw);
    if (existing !== undefined) return existing;
    const idx = strings.length;
    strings.push(raw);
    stringIndex.set(raw, idx);
    return idx;
  };

  const rowXml: string[] = [];
  let line = 1;
  const pushTitleRow = (text: string, style: number) => {
    rowXml.push(`<row r="${line}"><c r="A${line}" s="${style}" t="s"><v>${intern(text)}</v></c></row>`);
    line++;
  };

  pushTitleRow(table.title || "Report", STYLE_TITLE);
  const subtitle = table.subtitle || (table.from && table.to ? `${table.from} to ${table.to}` : "");
  if (subtitle) pushTitleRow(subtitle, STYLE_NOTE);
  pushTitleRow(`Generated ${formatGeneratedUtc(table.generated_at ?? new Date().toISOString())}`, STYLE_NOTE);
  for (const note of truncationNotes(table)) pushTitleRow(note, STYLE_NOTE);
  line++;

  const headerLine = line;
  const widths = table.columns.map((column) => [...column.label].length);
  if (table.columns.length > 0) {
    const headerCells = table.columns.map((column, i) => `<c r="${columnLetters(i + 1)}${line}" s="${STYLE_HEADER}" t="s"><v>${intern(column.label)}</v></c>`);
    rowXml.push(`<row r="${line}">${headerCells.join("")}</row>`);
  }
  line++;

  const writeDataRow = (row: Record<string, unknown>, total: boolean) => {
    const cells: string[] = [];
    for (let i = 0; i < table.columns.length; i++) {
      const column = table.columns[i]!;
      const value = row[column.key];
      const ref = `${columnLetters(i + 1)}${line}`;
      const typeStyle = TYPE_STYLE[column.type];
      if (value === null || value === undefined) {
        if (total) cells.push(`<c r="${ref}" s="${STYLE_TOTAL_TEXT}"/>`);
        continue;
      }
      const display = cellText(column, value);
      widths[i] = Math.max(widths[i] ?? 0, [...display].length);
      if (typeof value === "number" && Number.isFinite(value)) {
        const style = total ? (typeStyle?.total ?? STYLE_TOTAL_TEXT) : typeStyle?.normal;
        cells.push(style !== undefined ? `<c r="${ref}" s="${style}"><v>${value}</v></c>` : `<c r="${ref}"><v>${value}</v></c>`);
      } else if (typeof value === "string" && (column.type === "date" || column.type === "datetime")) {
        const serial = excelSerialDate(value, column.type === "date");
        if (serial !== undefined) {
          cells.push(`<c r="${ref}" s="${total ? typeStyle!.total : typeStyle!.normal}"><v>${serial}</v></c>`);
        } else {
          cells.push(`<c r="${ref}"${total ? ` s="${STYLE_TOTAL_TEXT}"` : ""} t="s"><v>${intern(display)}</v></c>`);
        }
      } else {
        cells.push(`<c r="${ref}"${total ? ` s="${STYLE_TOTAL_TEXT}"` : ""} t="s"><v>${intern(display)}</v></c>`);
      }
    }
    if (cells.length > 0) rowXml.push(`<row r="${line}">${cells.join("")}</row>`);
    line++;
  };

  for (const row of table.rows) writeDataRow(row, false);
  if (table.totals && Object.keys(table.totals).length > 0 && table.columns.length > 0) {
    const totals: Record<string, unknown> = { ...table.totals };
    const firstKey = table.columns[0]!.key;
    if (totals[firstKey] === null || totals[firstKey] === undefined || totals[firstKey] === "") totals[firstKey] = "Total";
    writeDataRow(totals, true);
  }

  const colsXml = widths.length > 0
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(Math.max(w + 3, 10), 60)}" customWidth="1"/>`).join("")}</cols>`
    : "";
  const paneXml = table.columns.length > 0
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerLine}" topLeftCell="A${headerLine + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
  const filterXml = table.columns.length > 0
    ? `<autoFilter ref="A${headerLine}:${columnLetters(table.columns.length)}${headerLine + table.rows.length}"/>`
    : "";
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${paneXml}
${colsXml}
<sheetData>${rowXml.join("")}</sheetData>
${filterXml}
</worksheet>`;

  const sharedStringsItems = strings.map((text) => {
    const escaped = xmlEscape(text);
    const preserve = text.startsWith(" ") || text.endsWith(" ") || text.includes("\n") || text.includes("\t") ? ' xml:space="preserve"' : "";
    return `<si><t${preserve}>${escaped}</t></si>`;
  }).join("");
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${stringRefs}" uniqueCount="${strings.length}">${sharedStringsItems}</sst>`;

  const encoder = new TextEncoder();
  return encodeStoreZip([
    { name: "[Content_Types].xml", data: encoder.encode(CONTENT_TYPES_XML) },
    { name: "_rels/.rels", data: encoder.encode(ROOT_RELS_XML) },
    { name: "xl/workbook.xml", data: encoder.encode(WORKBOOK_XML) },
    { name: "xl/_rels/workbook.xml.rels", data: encoder.encode(WORKBOOK_RELS_XML) },
    { name: "xl/styles.xml", data: encoder.encode(STYLES_XML) },
    { name: "xl/sharedStrings.xml", data: encoder.encode(sharedStringsXml) },
    { name: "xl/worksheets/sheet1.xml", data: encoder.encode(sheetXml) },
  ]);
}

// ---- Generic JSON -> ReportTable ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function humanizeKey(key: string): string {
  const text = key.replace(/[_.]/g, " ");
  return text === "" ? key : text[0]!.toUpperCase() + text.slice(1);
}

function isInstant(text: string): boolean {
  return text.length >= 20 && text[4] === "-" && text[10] === "T" && !Number.isNaN(Date.parse(text));
}

function flattenRecord(prefix: string, value: unknown, out: Record<string, unknown>, noteKey: (key: string) => void): void {
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) flattenRecord(prefix === "" ? k : `${prefix}.${k}`, v, out, noteKey);
    return;
  }
  if (Array.isArray(value)) {
    const allScalars = value.every((item) => item === null || (typeof item !== "object" && typeof item !== "function"));
    out[prefix] = allScalars ? value.map((item) => (item === null || item === undefined ? "" : String(item))).join(", ") : JSON.stringify(value);
    noteKey(prefix);
    return;
  }
  if (prefix === "") return;
  out[prefix] = value;
  noteKey(prefix);
}

function inferColumnType(key: string, rows: readonly Record<string, unknown>[]): string {
  let kind = "";
  for (const row of rows) {
    const cell = row[key];
    if (cell === null || cell === undefined) continue;
    let seen: string;
    if (typeof cell === "number") seen = Number.isInteger(cell) ? "int" : "decimal";
    else if (typeof cell === "string") seen = DAY_RE.test(cell) ? "date" : isInstant(cell) ? "datetime" : "text";
    else return "text";
    if (seen === "text") return "text";
    if (kind === "") kind = seen;
    else if (kind === seen) continue;
    else if ((kind === "int" && seen === "decimal") || (kind === "decimal" && seen === "int")) kind = "decimal";
    else return "text";
  }
  return kind || "text";
}

/** Converts a JSON list or object endpoint response into a `ReportTable`. */
export function tableFromJson(kind: string, title: string, body: unknown, now = new Date(), maxRows = REPORT_MAX_ROWS): ReportTable {
  const table: ReportTable = { kind, title, generated_at: now.toISOString(), columns: [], rows: [], truncated: false };
  let records: Array<Record<string, unknown>> = [];
  if (Array.isArray(body)) {
    records = body.filter(isRecord);
  } else if (isRecord(body)) {
    table.truncated = body.truncated === true;
    let bestKey: string | undefined;
    let bestList: Array<Record<string, unknown>> | undefined;
    for (const [k, v] of Object.entries(body)) {
      if (!Array.isArray(v)) continue;
      const objs = v.filter(isRecord);
      if (objs.length === 0 && v.length > 0) continue;
      if (bestList === undefined || v.length > bestList.length) {
        bestKey = k;
        bestList = objs;
      }
    }
    if (bestList === undefined) {
      records = [body];
    } else {
      records = bestList;
      const notes: string[] = [];
      for (const [k, v] of Object.entries(body)) {
        if (k !== bestKey && k !== "next_cursor" && k !== "truncated" && v !== null && v !== undefined && typeof v !== "object") notes.push(`${humanizeKey(k)}: ${String(v)}`);
      }
      if (notes.length > 0) table.notes = notes;
    }
  }
  const order: string[] = [];
  const seen = new Set<string>();
  const flattened: Array<Record<string, unknown>> = [];
  for (const record of records) {
    if (flattened.length >= maxRows) {
      table.truncated = true;
      break;
    }
    const cells: Record<string, unknown> = {};
    flattenRecord("", record, cells, (k) => {
      if (!seen.has(k)) {
        seen.add(k);
        order.push(k);
      }
    });
    flattened.push(cells);
  }
  table.columns = order.map((key) => ({ key, label: humanizeKey(key), type: inferColumnType(key, flattened) }));
  table.rows = flattened;
  return table;
}

// ---- Audit entries -> ReportTable ----

export function isAuditEntryRecord(value: unknown): value is AuditEntryRecord {
  return isRecord(value) && typeof value.id === "string" && typeof value.at === "string"
    && typeof value.source === "string" && typeof value.action === "string" && Array.isArray(value.changes)
    && value.changes.every((change) => isRecord(change) && typeof change.path === "string");
}

function auditCellValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}

/** Builds the canonical audit export table (oldest-first, one row per changed field, chain head in totals). */
export function tableFromAudit(
  entries: readonly AuditEntryRecord[],
  head?: AuditHeadRecord,
  options: { since?: string; until?: string; now?: Date; truncated?: boolean } = {},
): ReportTable {
  const now = options.now ?? new Date();
  const since = options.since ?? new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const until = options.until ?? now.toISOString();
  const rows: Array<Record<string, unknown>> = [];
  let truncated = options.truncated ?? false;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (rows.length === REPORT_MAX_ROWS) {
      truncated = true;
      break;
    }
    const entry = entries[i]!;
    const base: Record<string, unknown> = {
      entry: entry.id,
      at: entry.at,
      actor: entry.actor?.name || entry.actor?.id || "",
      actor_kind: entry.actor?.kind ?? "",
      source: entry.source,
      action: entry.action,
      resource_type: entry.resource?.type ?? "",
      resource_id: entry.resource?.id ?? "",
      resource_name: entry.resource?.name ?? "",
      request_id: entry.request_id ?? "",
    };
    if (typeof entry.seq === "number" && entry.seq > 0) {
      base.seq = entry.seq;
      base.hash = entry.hash ?? "";
    }
    const changes = entry.changes ?? [];
    if (changes.length === 0) {
      rows.push(base);
    } else {
      for (const change of changes) {
        if (rows.length === REPORT_MAX_ROWS) {
          truncated = true;
          break;
        }
        rows.push({ ...base, field: change.path, before: auditCellValue(change.before), after: auditCellValue(change.after) });
      }
    }
  }
  const notes: string[] = [];
  let totals: Record<string, unknown> | undefined;
  if (head) {
    totals = {
      entry: "Chain head",
      seq: head.seq ?? 0,
      hash: head.hash ?? "",
      field: `Retention floor ${head.floor_seq ?? 0} ${head.floor_hash ?? ""}`.trim(),
    };
    notes.push(`${head.unsealed ?? 0} entries are waiting to be chained; they carry no seq or hash.`);
    notes.push("Verify the chain with GET /api/audit/verify or screenrig audit verify --anchor SEQ:HASH.");
  }
  if (truncated) notes.push(`The file holds the newest ${REPORT_MAX_ROWS} audit rows. Use --since and --until to export smaller intervals.`);
  return {
    kind: "audit_log",
    title: "Audit log",
    generated_at: now.toISOString(),
    from: since.slice(0, 10),
    to: until.slice(0, 10),
    columns: [
      { key: "entry", label: "Entry", type: "text" },
      { key: "at", label: "Time", type: "datetime" },
      { key: "actor", label: "Actor", type: "text" },
      { key: "actor_kind", label: "Actor kind", type: "text" },
      { key: "source", label: "Source", type: "text" },
      { key: "action", label: "Action", type: "text" },
      { key: "resource_type", label: "Resource type", type: "text" },
      { key: "resource_id", label: "Resource id", type: "text" },
      { key: "resource_name", label: "Resource name", type: "text" },
      { key: "field", label: "Field", type: "text" },
      { key: "before", label: "Before", type: "text" },
      { key: "after", label: "After", type: "text" },
      { key: "request_id", label: "Request", type: "text" },
      { key: "seq", label: "Chain seq", type: "int" },
      { key: "hash", label: "Entry hash", type: "text" },
    ],
    rows,
    ...(totals ? { totals } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    truncated,
  };
}

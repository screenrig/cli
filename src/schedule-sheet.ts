/**
 * Zero-dependency CSV and XLSX reader and starter-template writer for schedule
 * imports. Spreadsheets are parsed locally into JSON rows so the API carries
 * application/json only.
 */

export const MAX_SHEET_BYTES = 8 * 1024 * 1024;
export const MAX_SHEET_ROWS = 5000;
export const XLSX_MAX_UNZIP_BYTES = 32 * 1024 * 1024;
export const XLSX_MAX_XML_BYTES = 8 * 1024 * 1024;
export const XLSX_MAX_CELLS = 100_000;
export const XLSX_MAX_SHARED_STRINGS = 100_000;
export const XLSX_MAX_ARCHIVE_PARTS = 1024;

export type SheetParseErrorCode =
  | "too_large"
  | "not_utf8"
  | "empty"
  | "no_rows"
  | "missing_target"
  | "missing_content"
  | "too_many_rows"
  | "too_many_cells"
  | "too_many_parts"
  | "too_many_shared_strings"
  | "unreadable_csv"
  | "unreadable_xlsx"
  | "no_sheets"
  | "encrypted_xlsx"
  | "unsupported_compression"
  | "expanded_too_large";

const ERROR_MESSAGES: Readonly<Record<SheetParseErrorCode, string>> = {
  too_large: "The sheet is larger than 8 MiB; split it.",
  not_utf8: "The file is not UTF-8 text; save the sheet as CSV UTF-8 or XLSX.",
  empty: "The file is empty; the first row names the columns.",
  no_rows: "The sheet has no schedule rows under its header.",
  missing_target: "The first row needs a target column.",
  missing_content: "The first row needs a content column.",
  too_many_rows: "An import holds at most 5,000 rows; split the sheet.",
  too_many_cells: "The workbook expands beyond 100,000 cells; remove unused columns or split the sheet.",
  too_many_parts: "The workbook holds more than 1,024 archive parts; split the sheet or save it as CSV.",
  too_many_shared_strings: "The workbook holds more than 100,000 shared strings; remove unused sheets or save it as CSV.",
  unreadable_csv: "The CSV could not be read; check its quoting or save it as CSV UTF-8.",
  unreadable_xlsx: "The workbook could not be read; save it as .xlsx or CSV.",
  no_sheets: "The workbook has no sheets.",
  encrypted_xlsx: "The workbook is encrypted or locked; remove protection or save it as CSV.",
  unsupported_compression: "The workbook uses an unsupported compression method; save it as .xlsx or CSV.",
  expanded_too_large: "The workbook expands beyond 32 MiB; split the sheet or save it as CSV.",
};

export class SheetParseError extends Error {
  readonly code: SheetParseErrorCode;

  constructor(code: SheetParseErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "SheetParseError";
    this.code = code;
  }
}

export interface ScheduleTemplateData {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export const SCHEDULE_IMPORT_TEMPLATE: ScheduleTemplateData = {
  columns: ["Screen", "File", "Start", "End", "Timezone", "Days", "Daily start", "Daily end", "Priority", "Name", "Display"],
  rows: [
    ["LOBBY-01", "welcome-spring.jpg", "2026-11-05 18:00", "2026-11-08 02:00", "America/Los_Angeles", "", "", "", "0", "", ""],
    ["folder:Casino Floor", "happy-hour.mp4", "2026-11-05", "2026-11-30", "", "Mon-Fri", "16:00", "19:00", "5", "Happy hour", ""],
    ["tag:elevators", "playlist:Holiday loop", "2026-12-01 09:00", "2026-12-26", "", "", "", "", "0", "", ""],
  ],
};

const COLUMN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  target: ["target", "screen", "screen_code", "screen_name", "screen_id", "code", "room", "room_id", "folder", "tag"],
  content: ["content", "file", "file_name", "filename", "media", "asset", "playlist"],
  start: ["start", "start_at", "starts", "start_date", "start_date_time", "start_datetime", "from", "begin"],
  end: ["end", "end_at", "ends", "end_date", "end_date_time", "end_datetime", "until", "stop"],
  timezone: ["timezone", "time_zone", "tz"],
  days: ["days", "weekdays", "day"],
  daily_start: ["daily_start", "window_start", "time_from", "from_time", "daily_from", "day_start"],
  daily_end: ["daily_end", "window_end", "time_to", "to_time", "daily_until", "day_end"],
  priority: ["priority"],
  name: ["name", "level", "level_name", "label"],
  display: ["display", "displays", "output", "outputs"],
  region: ["region", "covers", "zone"],
};

const CANONICAL_COLUMNS = Object.keys(COLUMN_ALIASES);

function headerSlug(header: string): string {
  return header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function canonicalColumn(header: string): string | undefined {
  const slug = headerSlug(header);
  for (const column of CANONICAL_COLUMNS) {
    if (COLUMN_ALIASES[column]?.includes(slug)) return column;
  }
  return undefined;
}

interface ColumnMapping {
  readonly index: number;
  readonly name: string;
  readonly canonical: string | undefined;
}

function mapHeaders(headers: readonly string[]): ColumnMapping[] {
  const seen = new Set<string>();
  const mapped: ColumnMapping[] = [];
  for (let index = 0; index < headers.length; index += 1) {
    const raw = (headers[index] ?? "").trim();
    if (raw === "") continue;
    const canonical = canonicalColumn(raw);
    if (canonical !== undefined) {
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      mapped.push({ index, name: canonical, canonical });
    } else {
      const slug = headerSlug(raw);
      if (slug === "row" || slug === "row_number") continue;
      mapped.push({ index, name: raw, canonical: undefined });
    }
  }
  if (!seen.has("target")) throw new SheetParseError("missing_target");
  if (!seen.has("content")) throw new SheetParseError("missing_content");
  return mapped;
}

function isBlankRow(cells: readonly string[]): boolean {
  for (const cell of cells) {
    if (cell.trim() !== "") return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// CSV reader
// ---------------------------------------------------------------------------

/** Parse UTF-8 CSV bytes (comma- or semicolon-delimited) into JSON rows. */
export function parseScheduleCsv(bytes: Uint8Array): Array<Record<string, string | number>> {
  if (bytes.byteLength > MAX_SHEET_BYTES) throw new SheetParseError("too_large");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SheetParseError("not_utf8");
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.trim() === "") throw new SheetParseError("empty");

  const firstBreak = text.search(/[\r\n]/);
  const firstLine = firstBreak < 0 ? text : text.slice(0, firstBreak);
  let commas = 0;
  let semicolons = 0;
  for (let i = 0; i < firstLine.length; i += 1) {
    if (firstLine[i] === ",") commas += 1;
    else if (firstLine[i] === ";") semicolons += 1;
  }
  const delimiter = semicolons > commas ? ";" : ",";

  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let atFieldStart = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        const next = text[i + 1];
        if (next === "\"") {
          field += "\"";
          i += 1;
        } else if (next === undefined || next === delimiter || next === "\r" || next === "\n") {
          inQuotes = false;
        } else {
          field += "\"";
        }
      } else if (ch === "\r") {
        if (text[i + 1] === "\n") i += 1;
        field += "\n";
      } else {
        field += ch;
      }
      continue;
    }

    if (atFieldStart && ch === "\"") {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      atFieldStart = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      records.push(row);
      if (records.length > MAX_SHEET_ROWS + 1) throw new SheetParseError("too_many_rows");
      row = [];
      field = "";
      atFieldStart = true;
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  if (inQuotes) throw new SheetParseError("unreadable_csv");
  if (!atFieldStart || row.length > 0) {
    row.push(field);
    records.push(row);
    if (records.length > MAX_SHEET_ROWS + 1) throw new SheetParseError("too_many_rows");
  }

  let headerAt = -1;
  for (let i = 0; i < records.length; i += 1) {
    if (!isBlankRow(records[i]!)) {
      headerAt = i;
      break;
    }
  }
  if (headerAt < 0) throw new SheetParseError("empty");

  const columns = mapHeaders(records[headerAt]!);
  const rows: Array<Record<string, string | number>> = [];
  for (let i = headerAt + 1; i < records.length; i += 1) {
    const record = records[i]!;
    if (isBlankRow(record)) continue;
    const rowNumber = i + 1;
    if (rowNumber > MAX_SHEET_ROWS + 1 || rows.length >= MAX_SHEET_ROWS) throw new SheetParseError("too_many_rows");
    const item: Record<string, string | number> = { row: rowNumber };
    for (const column of columns) {
      item[column.name] = (record[column.index] ?? "").trim();
    }
    rows.push(item);
  }
  if (rows.length === 0) throw new SheetParseError("no_rows");
  return rows;
}

// ---------------------------------------------------------------------------
// CRC-32 & ZIP reader / writer
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function normalizeZipPath(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\/+/, "");
}

function readUint64(view: DataView, offset: number): number {
  return view.getUint32(offset + 4, true) * 0x100000000 + view.getUint32(offset, true);
}

function readZipCentralDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  const len = bytes.byteLength;
  if (len < 22) throw new SheetParseError("unreadable_xlsx");
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  let eocdOffset = -1;
  const minOffset = Math.max(0, len - 22 - 65535);
  for (let pos = len - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === len) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new SheetParseError("unreadable_xlsx");

  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocdOffset < 20 || view.getUint32(eocdOffset - 20, true) !== 0x07064b50) {
      throw new SheetParseError("unreadable_xlsx");
    }
    const zip64EocdOffset = readUint64(view, eocdOffset - 12);
    if (zip64EocdOffset + 56 > len || view.getUint32(zip64EocdOffset, true) !== 0x06064b50) {
      throw new SheetParseError("unreadable_xlsx");
    }
    totalEntries = readUint64(view, zip64EocdOffset + 32);
    cdSize = readUint64(view, zip64EocdOffset + 40);
    cdOffset = readUint64(view, zip64EocdOffset + 48);
  }

  if (totalEntries > XLSX_MAX_ARCHIVE_PARTS) throw new SheetParseError("too_many_parts");
  if (cdOffset + cdSize > eocdOffset) throw new SheetParseError("unreadable_xlsx");

  const decoder = new TextDecoder("utf-8");
  const entries = new Map<string, ZipEntry>();
  let offset = cdOffset;
  let declaredUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > cdOffset + cdSize || view.getUint32(offset, true) !== 0x02014b50) {
      throw new SheetParseError("unreadable_xlsx");
    }
    const flags = view.getUint16(offset + 8, true);
    if ((flags & 0x0001) !== 0) throw new SheetParseError("encrypted_xlsx");
    const method = view.getUint16(offset + 10, true);
    if (method !== 0 && method !== 8) throw new SheetParseError("unsupported_compression");
    const crc = view.getUint32(offset + 16, true);
    let compressedSize = view.getUint32(offset + 20, true);
    let uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    let localHeaderOffset = view.getUint32(offset + 42, true);
    const recordEnd = offset + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdOffset + cdSize) throw new SheetParseError("unreadable_xlsx");

    const name = normalizeZipPath(decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen)));

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let extraPos = offset + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = view.getUint16(extraPos, true);
        const dataSize = view.getUint16(extraPos + 2, true);
        extraPos += 4;
        if (extraPos + dataSize > extraEnd) throw new SheetParseError("unreadable_xlsx");
        if (headerId === 0x0001) {
          let cursor = extraPos;
          if (uncompressedSize === 0xffffffff) {
            if (cursor + 8 > extraPos + dataSize) throw new SheetParseError("unreadable_xlsx");
            uncompressedSize = readUint64(view, cursor);
            cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (cursor + 8 > extraPos + dataSize) throw new SheetParseError("unreadable_xlsx");
            compressedSize = readUint64(view, cursor);
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (cursor + 8 > extraPos + dataSize) throw new SheetParseError("unreadable_xlsx");
            localHeaderOffset = readUint64(view, cursor);
          }
          break;
        }
        extraPos += dataSize;
      }
    }

    declaredUncompressed += uncompressedSize;
    if (declaredUncompressed > XLSX_MAX_UNZIP_BYTES) throw new SheetParseError("expanded_too_large");
    entries.set(name.toLowerCase(), { name, method, crc, compressedSize, uncompressedSize, localHeaderOffset });
    offset = recordEnd;
  }
  return entries;
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let aborted = false;
  const CHUNK_SIZE = 65536;
  const writeDone = (async () => {
    for (let pos = 0; pos < compressed.byteLength; pos += CHUNK_SIZE) {
      if (aborted) return;
      const slice = compressed.slice(pos, Math.min(pos + CHUNK_SIZE, compressed.byteLength));
      await writer.write(slice);
    }
    if (!aborted) await writer.close();
  })().catch(() => undefined);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        aborted = true;
        await reader.cancel().catch(() => undefined);
        await writer.abort().catch(() => undefined);
        throw new SheetParseError("expanded_too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    aborted = true;
    await reader.cancel().catch(() => undefined);
    await writer.abort().catch(() => undefined);
    if (error instanceof SheetParseError) throw error;
    throw new SheetParseError("unreadable_xlsx");
  } finally {
    await writeDone;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function extractZipEntry(bytes: Uint8Array, entry: ZipEntry, maxBytes: number): Promise<Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.byteLength || view.getUint32(local, true) !== 0x04034b50) {
    throw new SheetParseError("unreadable_xlsx");
  }
  const nameLen = view.getUint16(local + 26, true);
  const extraLen = view.getUint16(local + 28, true);
  const dataStart = local + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) throw new SheetParseError("unreadable_xlsx");

  const compressed = bytes.subarray(dataStart, dataEnd);
  let out: Uint8Array;
  if (entry.method === 0) {
    if (compressed.byteLength > maxBytes) throw new SheetParseError("expanded_too_large");
    out = compressed;
  } else {
    out = await inflateRawBounded(compressed, maxBytes);
  }
  if (crc32(out) !== entry.crc) throw new SheetParseError("unreadable_xlsx");
  return out;
}

// ---------------------------------------------------------------------------
// Minimal XML tokenizer
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return "\"";
      case "apos":
        return "'";
      default: {
        const codePoint = body.startsWith("#x") ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return whole;
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function decodeOoxmlEscapes(text: string): string {
  if (!text.includes("_x")) return text;
  return text.replace(/_x(0009|000[aAdD]|005[fF])_/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function localXmlName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

interface XmlHandlers {
  onOpen?: (tag: string, attrs: ReadonlyMap<string, string>) => void;
  onClose?: (tag: string) => void;
  onText?: (text: string) => void;
}

function parseXmlAttributes(source: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(pattern)) {
    const rawName = match[1]!;
    const value = decodeXmlEntities(match[2] ?? match[3] ?? "");
    attrs.set(rawName, value);
    const local = localXmlName(rawName);
    if (local !== rawName && !attrs.has(local)) attrs.set(local, value);
  }
  return attrs;
}

function walkXml(xml: string, handlers: XmlHandlers): void {
  const len = xml.length;
  let pos = 0;
  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) {
      if (pos < len) handlers.onText?.(decodeXmlEntities(xml.slice(pos)));
      break;
    }
    if (lt > pos) handlers.onText?.(decodeXmlEntities(xml.slice(pos, lt)));

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) throw new SheetParseError("unreadable_xlsx");
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) throw new SheetParseError("unreadable_xlsx");
      handlers.onText?.(xml.slice(lt + 9, end));
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end < 0) throw new SheetParseError("unreadable_xlsx");
      pos = end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      throw new SheetParseError("unreadable_xlsx");
    }

    let quote: string | undefined;
    let gt = -1;
    for (let i = lt + 1; i < len; i += 1) {
      const ch = xml[i]!;
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = i;
        break;
      }
    }
    if (gt < 0) throw new SheetParseError("unreadable_xlsx");

    const inside = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (inside === "") throw new SheetParseError("unreadable_xlsx");

    if (inside.startsWith("/")) {
      handlers.onClose?.(localXmlName(inside.slice(1).trim()));
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const body = selfClosing ? inside.slice(0, -1).trimEnd() : inside;
    const spaceAt = body.search(/[\s]/);
    const rawTag = spaceAt < 0 ? body : body.slice(0, spaceAt);
    const tag = localXmlName(rawTag);
    const attrs = spaceAt < 0 ? new Map<string, string>() : parseXmlAttributes(body.slice(spaceAt + 1));
    handlers.onOpen?.(tag, attrs);
    if (selfClosing) handlers.onClose?.(tag);
  }
}

// ---------------------------------------------------------------------------
// XLSX number formats and date serials
// ---------------------------------------------------------------------------

function splitFormatSections(format: string): string[] {
  const sections: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < format.length; i += 1) {
    const ch = format[i]!;
    if (inQuotes) {
      current += ch;
      if (ch === "\"") inQuotes = false;
    } else if (ch === "\\" && i + 1 < format.length) {
      current += ch + format[i + 1]!;
      i += 1;
    } else if (ch === "\"") {
      inQuotes = true;
      current += ch;
    } else if (ch === ";") {
      sections.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  sections.push(current);
  return sections;
}

function evalCondition(op: string, limit: number, value: number): boolean {
  switch (op) {
    case "<":
      return value < limit;
    case "<=":
      return value <= limit;
    case ">":
      return value > limit;
    case ">=":
      return value >= limit;
    case "=":
      return value === limit;
    case "<>":
      return value !== limit;
    default:
      return false;
  }
}

function matchSectionConditions(section: string, value: number): { readonly hasCondition: boolean; readonly matches: boolean } {
  let hasCondition = false;
  let matches = true;
  let inQuotes = false;
  for (let i = 0; i < section.length; i += 1) {
    const ch = section[i]!;
    if (inQuotes) {
      if (ch === "\"") inQuotes = false;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
      continue;
    }
    if (ch === "[") {
      const close = section.indexOf("]", i + 1);
      if (close < 0) break;
      const inner = section.slice(i + 1, close).trim();
      const match = /^(<=|>=|<>|<|>|=)\s*(-?\d+(?:\.\d+)?)$/.exec(inner);
      if (match !== null) {
        hasCondition = true;
        const limit = Number.parseFloat(match[2]!);
        if (!Number.isFinite(limit) || !evalCondition(match[1]!, limit, value)) matches = false;
      }
      i = close;
    }
  }
  return { hasCondition, matches };
}

export function xlsxFormatHasClock(numFmtId: number, customFormat: string | undefined, value: number): boolean {
  if (customFormat === undefined) {
    return (numFmtId >= 18 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47);
  }
  for (const section of splitFormatSections(customFormat)) {
    const cond = matchSectionConditions(section, value);
    if (!cond.matches) continue;
    let unquoted = "";
    let inQuotes = false;
    for (let i = 0; i < section.length; i += 1) {
      const ch = section[i]!;
      if (inQuotes) {
        if (ch === "\"") inQuotes = false;
        continue;
      }
      if (ch === "\\" || ch === "_" || ch === "*") {
        i += 1;
        continue;
      }
      if (ch === "\"") {
        inQuotes = true;
        continue;
      }
      if (ch === "[") {
        const close = section.indexOf("]", i + 1);
        if (close < 0) break;
        const inner = section.slice(i + 1, close).trim();
        if (/^(?:h+|m+|s+)$/i.test(inner)) return true;
        i = close;
        continue;
      }
      unquoted += ch;
    }
    if (unquoted.includes("@") && !/[0#?yYdDmMhHsS]/.test(unquoted)) return false;
    if (/[hs]/i.test(unquoted) || /am\/pm/i.test(unquoted) || /a\/p/i.test(unquoted)) return true;
    return false;
  }
  return false;
}

const BUILTIN_NUMERIC_FORMATS: Readonly<Record<number, string>> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  49: "@",
};

type NumToken = { readonly kind: "literal"; readonly text: string } | { readonly kind: "digit"; readonly ch: "0" | "#" | "?" } | { readonly kind: "dot" } | { readonly kind: "comma" };

export function formatNumericIdentifier(value: number, rawText: string, numFmtId: number, customFormat: string | undefined): string {
  const format = customFormat ?? BUILTIN_NUMERIC_FORMATS[numFmtId];
  if (format === undefined || format === "" || format === "@" || format.toLowerCase() === "general") {
    return rawText;
  }
  const sections = splitFormatSections(format);
  const anyCond = sections.some((section) => matchSectionConditions(section, value).hasCondition);

  let selected: string | undefined;
  let prependMinus = false;
  if (anyCond) {
    for (const section of sections) {
      const cond = matchSectionConditions(section, value);
      if (cond.hasCondition && cond.matches) {
        selected = section;
        break;
      }
    }
    if (selected === undefined) {
      selected = sections.find((section) => !matchSectionConditions(section, value).hasCondition);
    }
    if (selected === undefined) return rawText;
  } else if (sections.length === 1) {
    selected = sections[0]!;
    prependMinus = value < 0;
  } else if (sections.length === 2) {
    selected = value >= 0 ? sections[0]! : sections[1]!;
  } else {
    selected = value > 0 ? sections[0]! : value < 0 ? sections[1]! : sections[2]!;
  }

  const tokens: NumToken[] = [];
  let inQuotes = false;
  let literalBuf = "";
  const flushLiteral = () => {
    if (literalBuf !== "") {
      tokens.push({ kind: "literal", text: literalBuf });
      literalBuf = "";
    }
  };
  for (let i = 0; i < selected.length; i += 1) {
    const ch = selected[i]!;
    if (inQuotes) {
      if (ch === "\"") inQuotes = false;
      else literalBuf += ch;
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
      continue;
    }
    if (ch === "\\" && i + 1 < selected.length) {
      literalBuf += selected[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "_" && i + 1 < selected.length) {
      literalBuf += " ";
      i += 1;
      continue;
    }
    if (ch === "*" && i + 1 < selected.length) {
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = selected.indexOf("]", i + 1);
      if (close >= 0) {
        i = close;
        continue;
      }
    }
    if (ch === "@") return rawText;
    if (ch === "0" || ch === "#" || ch === "?") {
      flushLiteral();
      tokens.push({ kind: "digit", ch });
    } else if (ch === ".") {
      flushLiteral();
      tokens.push({ kind: "dot" });
    } else if (ch === ",") {
      flushLiteral();
      tokens.push({ kind: "comma" });
    } else {
      literalBuf += ch;
    }
  }
  flushLiteral();

  const firstDigit = tokens.findIndex((token) => token.kind === "digit");
  if (firstDigit < 0) return rawText;

  const dotAt = tokens.findIndex((token) => token.kind === "dot");
  const intTokens = dotAt < 0 ? tokens : tokens.slice(0, dotAt);
  const fracTokens = dotAt < 0 ? [] : tokens.slice(dotAt + 1);

  const intDigitIndices: number[] = [];
  for (let i = 0; i < intTokens.length; i += 1) {
    if (intTokens[i]!.kind === "digit") intDigitIndices.push(i);
  }
  const lastIntDigit = intDigitIndices.at(-1) ?? -1;
  let trailingCommas = 0;
  let useGrouping = false;
  for (let i = 0; i < intTokens.length; i += 1) {
    if (intTokens[i]!.kind !== "comma") continue;
    if (i > lastIntDigit) trailingCommas += 1;
    else if (i > (intDigitIndices[0] ?? intTokens.length)) useGrouping = true;
  }

  let minIntDigits = 0;
  for (const idx of intDigitIndices) {
    const token = intTokens[idx]!;
    if (token.kind === "digit" && token.ch === "0") minIntDigits += 1;
  }
  let maxFracDigits = 0;
  let minFracDigits = 0;
  for (const token of fracTokens) {
    if (token.kind === "digit") {
      maxFracDigits += 1;
      if (token.ch === "0") minFracDigits += 1;
    }
  }

  const scaled = Math.abs(value) / 1000 ** trailingCommas;
  const fixed = scaled.toFixed(maxFracDigits);
  const [rawInt = "0", rawFrac = ""] = fixed.split(".");
  let intStr = rawInt === "0" && minIntDigits === 0 ? "" : rawInt.padStart(minIntDigits, "0");
  let fracStr = rawFrac;
  while (fracStr.length > minFracDigits && fracStr.endsWith("0")) {
    fracStr = fracStr.slice(0, -1);
  }

  let intRendered = "";
  if (intDigitIndices.length === 0) {
    intRendered = intTokens.filter((token) => token.kind === "literal").map((token) => token.text).join("");
  } else {
    const firstIntDigit = intDigitIndices[0]!;
    const hasInterleavedLiterals = intTokens.slice(firstIntDigit, lastIntDigit + 1).some((token) => token.kind === "literal");
    if (hasInterleavedLiterals && !useGrouping) {
      const slotOut = new Array<string>(intDigitIndices.length).fill("");
      let digitCursor = intStr.length - 1;
      for (let slot = intDigitIndices.length - 1; slot >= 0; slot -= 1) {
        if (digitCursor >= 0) {
          slotOut[slot] = intStr[digitCursor]!;
          digitCursor -= 1;
        }
      }
      const overflow = digitCursor >= 0 ? intStr.slice(0, digitCursor + 1) : "";
      let slotIndex = 0;
      for (let i = 0; i < intTokens.length; i += 1) {
        const token = intTokens[i]!;
        if (token.kind === "literal") intRendered += token.text;
        else if (token.kind === "digit") {
          if (slotIndex === 0) intRendered += overflow;
          intRendered += slotOut[slotIndex]!;
          slotIndex += 1;
        }
      }
    } else {
      if (useGrouping && intStr.length > 3) {
        intStr = intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      }
      const prefix = intTokens
        .slice(0, firstIntDigit)
        .filter((token) => token.kind === "literal")
        .map((token) => token.text)
        .join("");
      const suffix = intTokens
        .slice(lastIntDigit + 1)
        .filter((token) => token.kind === "literal")
        .map((token) => token.text)
        .join("");
      intRendered = `${prefix}${intStr}${suffix}`;
    }
  }

  let fracRendered = "";
  if (dotAt >= 0) {
    const fracSuffix = fracTokens
      .filter((token) => token.kind === "literal")
      .map((token) => token.text)
      .join("");
    fracRendered = fracStr !== "" ? `.${fracStr}${fracSuffix}` : fracSuffix;
  }

  return `${prependMinus ? "-" : ""}${intRendered}${fracRendered}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatSerialDate(day: number): string {
  const ms = Date.UTC(1899, 11, 30) + day * 86_400_000;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function formatXlsxTimestamp(rawText: string, date1904: boolean, numFmtId: number, customFormat: string | undefined): string {
  const number = Number(rawText);
  if (!Number.isFinite(number)) return rawText;
  const serial1900 = date1904 ? number + 1462 : number;
  if (serial1900 < 20000 || serial1900 > 80000) return rawText;
  const totalMinutes = Math.round(serial1900 * 1440);
  const day = Math.floor(totalMinutes / 1440);
  const minutes = totalMinutes % 1440;
  const date = formatSerialDate(day);
  const hasClock = minutes !== 0 || rawText.includes(".") || xlsxFormatHasClock(numFmtId, customFormat, number);
  if (hasClock) {
    return `${date}T${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
  }
  return date;
}

// ---------------------------------------------------------------------------
// XLSX workbook reader
// ---------------------------------------------------------------------------

function resolveOoxmlTarget(basePart: string, target: string): string {
  const normalized = target.replaceAll("\\", "/");
  if (normalized.startsWith("/")) return normalized.slice(1);
  const slash = basePart.lastIndexOf("/");
  const dirParts = slash < 0 ? [] : basePart.slice(0, slash).split("/").filter(Boolean);
  for (const segment of normalized.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") dirParts.pop();
    else dirParts.push(segment);
  }
  return dirParts.join("/");
}

function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  if (slash < 0) return `_rels/${partPath}.rels`;
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`;
}

function parseRelationships(xml: string): { readonly byId: Map<string, string>; readonly byType: Map<string, string> } {
  const byId = new Map<string, string>();
  const byType = new Map<string, string>();
  walkXml(xml, {
    onOpen: (tag, attrs) => {
      if (tag !== "Relationship") return;
      const id = attrs.get("Id");
      const target = attrs.get("Target");
      const type = attrs.get("Type");
      if (id !== undefined && target !== undefined) byId.set(id, target);
      if (type !== undefined && target !== undefined) {
        const suffix = type.slice(type.lastIndexOf("/") + 1).toLowerCase();
        if (!byType.has(suffix)) byType.set(suffix, target);
      }
    },
  });
  return { byId, byType };
}

function parseCellRef(ref: string): { readonly col: number; readonly row: number } | undefined {
  const match = /^([A-Za-z]{1,3})(\d+)$/.exec(ref.trim());
  if (match === null) return undefined;
  const letters = match[1]!.toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  const row = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(row) || row < 1 || col < 1) return undefined;
  return { col, row };
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let depth = 0;
  let inSi = false;
  let phoneticDepth = 0;
  let inT = false;
  let current = "";

  walkXml(xml, {
    onOpen: (tag) => {
      depth += 1;
      if (depth === 2 && tag === "si") {
        if (strings.length >= XLSX_MAX_SHARED_STRINGS) throw new SheetParseError("too_many_shared_strings");
        inSi = true;
        current = "";
      } else if (inSi && tag === "rPh") {
        phoneticDepth += 1;
      } else if (inSi && phoneticDepth === 0 && tag === "t") {
        inT = true;
      }
    },
    onText: (text) => {
      if (inT) current += text;
    },
    onClose: (tag) => {
      if (inSi && tag === "t") inT = false;
      else if (inSi && tag === "rPh" && phoneticDepth > 0) phoneticDepth -= 1;
      else if (depth === 2 && tag === "si") {
        strings.push(decodeOoxmlEscapes(current));
        inSi = false;
      }
      depth -= 1;
    },
  });
  return strings;
}

function parseStyles(xml: string): { readonly customNumFmts: Map<number, string>; readonly cellXfNumFmtIds: number[] } {
  const customNumFmts = new Map<number, string>();
  const cellXfNumFmtIds: number[] = [];
  let inCellXfs = false;
  let cellXfsDepth = 0;
  let depth = 0;

  walkXml(xml, {
    onOpen: (tag, attrs) => {
      depth += 1;
      if (tag === "numFmt") {
        const id = Number.parseInt(attrs.get("numFmtId") ?? "", 10);
        const code = attrs.get("formatCode");
        if (Number.isInteger(id) && code !== undefined) customNumFmts.set(id, code);
      } else if (tag === "cellXfs") {
        inCellXfs = true;
        cellXfsDepth = depth;
      } else if (inCellXfs && depth === cellXfsDepth + 1 && tag === "xf") {
        const numFmtId = Number.parseInt(attrs.get("numFmtId") ?? "0", 10);
        cellXfNumFmtIds.push(Number.isInteger(numFmtId) ? numFmtId : 0);
      }
    },
    onClose: (tag) => {
      if (inCellXfs && depth === cellXfsDepth && tag === "cellXfs") inCellXfs = false;
      depth -= 1;
    },
  });
  return { customNumFmts, cellXfNumFmtIds };
}

interface RawCell {
  readonly text: string;
  readonly isNumeric: boolean;
  readonly styleIndex: number;
}

interface RawRow {
  readonly rowNumber: number;
  readonly cells: Map<number, RawCell>;
  readonly maxCol: number;
}

function parseWorksheet(xml: string, sharedStrings: readonly string[]): RawRow[] {
  const rows: RawRow[] = [];
  let seenRoot = false;
  let inSheetData = false;
  let inRow = false;
  let inCell = false;
  let inV = false;
  let inIs = false;
  let inT = false;
  let phoneticDepth = 0;

  let rowNum = 0;
  let physicalRows = 0;
  let col = 0;
  let totalCells = 0;
  let totalTextBytes = 0;

  let currentRowCells = new Map<number, RawCell>();
  let currentRowMaxCol = -1;
  let cellCol = 0;
  let cellType = "";
  let cellStyle = 0;
  let vText = "";
  let inlineText = "";

  walkXml(xml, {
    onOpen: (tag, attrs) => {
      if (!seenRoot) {
        if (tag !== "worksheet") throw new SheetParseError("unreadable_xlsx");
        seenRoot = true;
      }
      if (tag === "sheetData") {
        inSheetData = true;
        return;
      }
      if (!inSheetData) return;

      if (tag === "row") {
        if (inRow || inCell) throw new SheetParseError("unreadable_xlsx");
        inRow = true;
        physicalRows += 1;
        const explicit = attrs.get("r");
        if (explicit !== undefined) {
          const parsed = Number.parseInt(explicit, 10);
          if (!Number.isSafeInteger(parsed) || parsed < 1) throw new SheetParseError("unreadable_xlsx");
          rowNum = parsed;
        } else {
          rowNum += 1;
        }
        if (rowNum > MAX_SHEET_ROWS + 1 || physicalRows > MAX_SHEET_ROWS + 1) {
          throw new SheetParseError("too_many_rows");
        }
        col = 0;
        currentRowCells = new Map<number, RawCell>();
        currentRowMaxCol = -1;
      } else if (tag === "c") {
        if (!inRow || inCell) throw new SheetParseError("unreadable_xlsx");
        inCell = true;
        let nextCol = col + 1;
        const ref = attrs.get("r");
        if (ref !== undefined) {
          const parsed = parseCellRef(ref);
          if (parsed === undefined || parsed.row !== rowNum) throw new SheetParseError("unreadable_xlsx");
          nextCol = Math.max(nextCol, parsed.col);
        }
        totalCells += nextCol - col;
        col = nextCol;
        if (totalCells > XLSX_MAX_CELLS) throw new SheetParseError("too_many_cells");
        cellCol = col - 1;
        cellType = attrs.get("t") ?? "";
        const styleAttr = attrs.get("s");
        cellStyle = styleAttr === undefined ? 0 : Number.parseInt(styleAttr, 10) || 0;
        vText = "";
        inlineText = "";
      } else if (inCell && tag === "v") {
        inV = true;
      } else if (inCell && tag === "is") {
        inIs = true;
      } else if (inIs && tag === "rPh") {
        phoneticDepth += 1;
      } else if (inIs && phoneticDepth === 0 && tag === "t") {
        inT = true;
      }
    },
    onText: (text) => {
      if (inV) vText += text;
      else if (inT) inlineText += text;
    },
    onClose: (tag) => {
      if (tag === "sheetData") {
        inSheetData = false;
        return;
      }
      if (!inSheetData) return;

      if (tag === "t") inT = false;
      else if (tag === "rPh" && phoneticDepth > 0) phoneticDepth -= 1;
      else if (tag === "is") inIs = false;
      else if (tag === "v") inV = false;
      else if (tag === "c") {
        inCell = false;
        let text = "";
        let isNumeric = false;
        if (cellType === "s") {
          const trimmed = vText.trim();
          if (trimmed !== "") {
            const idx = Number.parseInt(trimmed, 10);
            if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) {
              throw new SheetParseError("unreadable_xlsx");
            }
            text = sharedStrings[idx]!;
          }
        } else if (cellType === "inlineStr") {
          text = decodeOoxmlEscapes(inlineText);
        } else if (cellType === "str" || cellType === "e" || cellType === "d") {
          text = vText;
        } else if (cellType === "b") {
          const trimmed = vText.trim();
          text = trimmed === "1" ? "TRUE" : trimmed === "0" ? "FALSE" : trimmed;
        } else {
          text = vText.trim();
          isNumeric = text !== "";
        }
        totalTextBytes += text.length;
        if (totalTextBytes > XLSX_MAX_UNZIP_BYTES) throw new SheetParseError("expanded_too_large");
        if (text !== "") {
          currentRowCells.set(cellCol, { text, isNumeric, styleIndex: cellStyle });
          if (cellCol > currentRowMaxCol) currentRowMaxCol = cellCol;
        }
      } else if (tag === "row") {
        inRow = false;
        if (currentRowCells.size > 0) {
          rows.push({ rowNumber: rowNum, cells: currentRowCells, maxCol: currentRowMaxCol });
        }
      }
    },
  });

  rows.sort((a, b) => a.rowNumber - b.rowNumber);
  return rows;
}

/** Parse an `.xlsx` workbook's first sheet into JSON rows. */
export async function parseScheduleXlsx(bytes: Uint8Array): Promise<Array<Record<string, string | number>>> {
  if (bytes.byteLength > MAX_SHEET_BYTES) throw new SheetParseError("too_large");
  const entries = readZipCentralDirectory(bytes);
  const decoder = new TextDecoder("utf-8");
  let remainingBudget = XLSX_MAX_UNZIP_BYTES;

  const readXmlPart = async (partPath: string): Promise<string | undefined> => {
    const entry = entries.get(normalizeZipPath(partPath).toLowerCase());
    if (entry === undefined) return undefined;
    const maxBytes = Math.min(XLSX_MAX_XML_BYTES, remainingBudget);
    const extracted = await extractZipEntry(bytes, entry, maxBytes);
    remainingBudget -= extracted.byteLength;
    const decoded = decoder.decode(extracted);
    return decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  };

  let workbookPath = "xl/workbook.xml";
  const rootRelsXml = await readXmlPart("_rels/.rels");
  if (rootRelsXml !== undefined) {
    const officeDoc = parseRelationships(rootRelsXml).byType.get("officedocument");
    if (officeDoc !== undefined) workbookPath = resolveOoxmlTarget("", officeDoc);
  }

  const workbookXml = await readXmlPart(workbookPath);
  if (workbookXml === undefined) throw new SheetParseError("unreadable_xlsx");

  let date1904 = false;
  let firstSheetRelId: string | undefined;
  walkXml(workbookXml, {
    onOpen: (tag, attrs) => {
      if (tag === "workbookPr") {
        const flag = (attrs.get("date1904") ?? "").toLowerCase();
        date1904 = flag === "1" || flag === "true";
      } else if (tag === "sheet" && firstSheetRelId === undefined) {
        firstSheetRelId = attrs.get("r:id") ?? attrs.get("id");
      }
    },
  });
  if (firstSheetRelId === undefined) throw new SheetParseError("no_sheets");

  const wbRelsXml = await readXmlPart(relsPathFor(workbookPath));
  if (wbRelsXml === undefined) throw new SheetParseError("unreadable_xlsx");
  const wbRels = parseRelationships(wbRelsXml);

  const sheetTarget = wbRels.byId.get(firstSheetRelId);
  if (sheetTarget === undefined) throw new SheetParseError("unreadable_xlsx");
  const sheetPath = resolveOoxmlTarget(workbookPath, sheetTarget);

  const sharedStringsTarget = wbRels.byType.get("sharedstrings");
  const sharedStringsPath = sharedStringsTarget === undefined ? "xl/sharedStrings.xml" : resolveOoxmlTarget(workbookPath, sharedStringsTarget);
  const sharedStringsXml = await readXmlPart(sharedStringsPath);
  const sharedStrings = sharedStringsXml === undefined ? [] : parseSharedStrings(sharedStringsXml);

  const stylesTarget = wbRels.byType.get("styles");
  const stylesPath = stylesTarget === undefined ? "xl/styles.xml" : resolveOoxmlTarget(workbookPath, stylesTarget);
  const stylesXml = await readXmlPart(stylesPath);
  const styles = stylesXml === undefined ? { customNumFmts: new Map<number, string>(), cellXfNumFmtIds: [] } : parseStyles(stylesXml);

  const sheetXml = await readXmlPart(sheetPath);
  if (sheetXml === undefined) throw new SheetParseError("unreadable_xlsx");
  const rawRows = parseWorksheet(sheetXml, sharedStrings);

  let headerIndex = -1;
  for (let i = 0; i < rawRows.length; i += 1) {
    const candidate = rawRows[i]!;
    const texts: string[] = [];
    for (let c = 0; c <= candidate.maxCol; c += 1) texts.push(candidate.cells.get(c)?.text ?? "");
    if (!isBlankRow(texts)) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex < 0) throw new SheetParseError("empty");

  const headerRow = rawRows[headerIndex]!;
  const headers: string[] = [];
  for (let c = 0; c <= headerRow.maxCol; c += 1) headers.push(headerRow.cells.get(c)?.text ?? "");
  const columns = mapHeaders(headers);

  const rows: Array<Record<string, string | number>> = [];
  for (let i = headerIndex + 1; i < rawRows.length; i += 1) {
    const raw = rawRows[i]!;
    const item: Record<string, string | number> = { row: raw.rowNumber };
    let hasValue = false;
    for (const column of columns) {
      const cell = raw.cells.get(column.index);
      let value = "";
      if (cell !== undefined) {
        if (cell.isNumeric) {
          const numFmtId = styles.cellXfNumFmtIds[cell.styleIndex] ?? 0;
          const customFmt = styles.customNumFmts.get(numFmtId);
          if (column.canonical === "target" || column.canonical === "content") {
            const num = Number(cell.text);
            value = Number.isFinite(num) ? formatNumericIdentifier(num, cell.text, numFmtId, customFmt) : cell.text;
          } else if (column.canonical === "start" || column.canonical === "end") {
            value = formatXlsxTimestamp(cell.text, date1904, numFmtId, customFmt);
          } else {
            value = cell.text;
          }
        } else {
          value = cell.text;
        }
      }
      const trimmed = value.trim();
      if (trimmed !== "") hasValue = true;
      item[column.name] = trimmed;
    }
    if (!hasValue) continue;
    if (rows.length >= MAX_SHEET_ROWS) throw new SheetParseError("too_many_rows");
    rows.push(item);
  }
  if (rows.length === 0) throw new SheetParseError("no_rows");
  return rows;
}

// ---------------------------------------------------------------------------
// Starter template generators (CSV and STORE-compressed OOXML XLSX)
// ---------------------------------------------------------------------------

function csvEscapeCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll("\"", "\"\"")}"` : value;
}

export function buildTemplateCsv(template: ScheduleTemplateData = SCHEDULE_IMPORT_TEMPLATE): string {
  const lines = [
    template.columns.map(csvEscapeCell).join(","),
    ...template.rows.map((row) => row.map(csvEscapeCell).join(",")),
  ];
  return `${lines.join("\n")}\n`;
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&apos;");
}

function columnLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function writeStoreZip(files: readonly { readonly name: string; readonly data: Uint8Array }[]): Uint8Array {
  const encoder = new TextEncoder();
  const prepared = files.map((file) => ({
    nameBytes: encoder.encode(file.name),
    data: file.data,
    crc: crc32(file.data),
    offset: 0,
  }));

  let localSize = 0;
  let centralSize = 0;
  for (const item of prepared) {
    item.offset = localSize;
    localSize += 30 + item.nameBytes.byteLength + item.data.byteLength;
    centralSize += 46 + item.nameBytes.byteLength;
  }

  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const item of prepared) {
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 0x0800, true);
    view.setUint16(pos + 8, 0, true);
    view.setUint16(pos + 10, 0, true);
    view.setUint16(pos + 12, 0x21, true);
    view.setUint32(pos + 14, item.crc, true);
    view.setUint32(pos + 18, item.data.byteLength, true);
    view.setUint32(pos + 22, item.data.byteLength, true);
    view.setUint16(pos + 26, item.nameBytes.byteLength, true);
    view.setUint16(pos + 28, 0, true);
    out.set(item.nameBytes, pos + 30);
    pos += 30 + item.nameBytes.byteLength;
    out.set(item.data, pos);
    pos += item.data.byteLength;
  }

  const cdStart = pos;
  for (const item of prepared) {
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, 0x0800, true);
    view.setUint16(pos + 10, 0, true);
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0x21, true);
    view.setUint32(pos + 16, item.crc, true);
    view.setUint32(pos + 20, item.data.byteLength, true);
    view.setUint32(pos + 24, item.data.byteLength, true);
    view.setUint16(pos + 28, item.nameBytes.byteLength, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint16(pos + 34, 0, true);
    view.setUint16(pos + 36, 0, true);
    view.setUint32(pos + 38, 0, true);
    view.setUint32(pos + 42, item.offset, true);
    out.set(item.nameBytes, pos + 46);
    pos += 46 + item.nameBytes.byteLength;
  }

  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, cdStart, true);
  view.setUint16(pos + 20, 0, true);
  return out;
}

export function buildTemplateXlsx(template: ScheduleTemplateData = SCHEDULE_IMPORT_TEMPLATE): Uint8Array {
  const allRows: readonly (readonly string[])[] = [template.columns, ...template.rows];
  const rowXml = allRows
    .map((cells, rowIdx) => {
      const rowNum = rowIdx + 1;
      const cellXml = cells
        .map((value, colIdx) => {
          if (value === "") return "";
          const ref = `${columnLetters(colIdx)}${rowNum}`;
          const space = value !== value.trim() ? " xml:space=\"preserve\"" : "";
          return `<c r="${ref}" t="inlineStr"><is><t${space}>${xmlEscape(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${rowNum}">${cellXml}</row>`;
    })
    .join("");

  const encoder = new TextEncoder();
  const xmlDecl = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>";
  const parts: readonly { readonly name: string; readonly xml: string }[] = [
    {
      name: "[Content_Types].xml",
      xml:
        `${xmlDecl}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>" +
        "<Default Extension=\"xml\" ContentType=\"application/xml\"/>" +
        "<Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>" +
        "<Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>" +
        "<Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/>" +
        "</Types>",
    },
    {
      name: "_rels/.rels",
      xml:
        `${xmlDecl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>" +
        "</Relationships>",
    },
    {
      name: "xl/workbook.xml",
      xml:
        `${xmlDecl}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        "<sheets><sheet name=\"Schedule\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>",
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      xml:
        `${xmlDecl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>" +
        "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>" +
        "</Relationships>",
    },
    {
      name: "xl/styles.xml",
      xml:
        `${xmlDecl}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        "<fonts count=\"1\"><font/></fonts>" +
        "<fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills>" +
        "<borders count=\"1\"><border/></borders>" +
        "<cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs>" +
        "<cellXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/></cellXfs>" +
        "</styleSheet>",
    },
    {
      name: "xl/worksheets/sheet1.xml",
      xml: `${xmlDecl}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`,
    },
  ];
  return writeStoreZip(parts.map((part) => ({ name: part.name, data: encoder.encode(part.xml) })));
}

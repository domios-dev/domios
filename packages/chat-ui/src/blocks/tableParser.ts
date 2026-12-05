export type TabularFormat = "csv" | "tsv" | "xlsx" | "json";
export type SortDirection = "asc" | "desc";

export interface ParsedTable {
  format: "csv" | "tsv" | "json";
  headers: string[];
  rows: string[][];
  numericColumns: boolean[];
}

export interface TableQuery {
  search?: string;
  sortColumn?: number | null;
  sortDirection?: SortDirection | null;
}

export interface TableQueryResult {
  rows: string[][];
  totalRows: number;
  filteredRows: number;
}

const TABULAR_EXT = /\.(?:csv|tsv|xlsx|xls)$/i;
const EXCEL_EXT = /\.(?:xlsx|xls)$/i;
const CSV_EXT = /\.csv$/i;
const TSV_EXT = /\.tsv$/i;
const JSON_EXT = /\.json$/i;
const NUMERIC_CELL = /^[+-]?(?:\$|€|£|¥)?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/;

export function isTabularExtension(path: string): boolean {
  return TABULAR_EXT.test(path);
}

export function isExcelExtension(path: string): boolean {
  return EXCEL_EXT.test(path);
}

export function tabularFormatFromPath(path: string, mediaType?: string): TabularFormat | null {
  if (CSV_EXT.test(path) || mediaType === "text/csv") return "csv";
  if (TSV_EXT.test(path) || mediaType === "text/tab-separated-values") return "tsv";
  if (EXCEL_EXT.test(path)) return "xlsx";
  if (JSON_EXT.test(path) || mediaType === "application/json") return "json";
  return null;
}

export function parseNumericValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !NUMERIC_CELL.test(trimmed)) return null;
  const cleaned = trimmed.replace(/[$€£¥,\s%]/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function detectNumericColumns(columnCount: number, rows: readonly (readonly string[])[]): boolean[] {
  const numeric = new Array<boolean>(columnCount).fill(false);
  for (let col = 0; col < columnCount; col += 1) {
    let nonEmpty = 0;
    let allNumeric = true;
    for (let row = 0; row < rows.length; row += 1) {
      const value = rows[row][col]?.trim() ?? "";
      if (!value) continue;
      nonEmpty += 1;
      if (parseNumericValue(value) === null) {
        allNumeric = false;
        break;
      }
    }
    numeric[col] = nonEmpty > 0 && allNumeric;
  }
  return numeric;
}

function parseDelimitedRecords(source: string, delimiter: "," | "\t"): string[][] {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  if (!text) return [];
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
      fieldStart = true;
      continue;
    }

    field += ch;
    fieldStart = false;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  while (records.length > 0 && records[records.length - 1].every((cell) => cell.trim() === "")) {
    records.pop();
  }
  return records;
}

export function parseDelimitedTable(
  source: string,
  delimiter: "," | "\t" = ",",
  format: "csv" | "tsv" = delimiter === "\t" ? "tsv" : "csv",
): ParsedTable {
  const records = parseDelimitedRecords(source, delimiter);
  if (records.length === 0) {
    return { format, headers: [], rows: [], numericColumns: [] };
  }

  const width = records.reduce((max, record) => Math.max(max, record.length), 0);
  const rawHeaders = records[0];
  const headers: string[] = [];
  for (let col = 0; col < width; col += 1) {
    const label = rawHeaders[col]?.trim() ?? "";
    headers.push(label || `Column ${col + 1}`);
  }

  const rows: string[][] = [];
  for (let r = 1; r < records.length; r += 1) {
    const record = records[r];
    if (record.every((cell) => cell === "")) continue;
    const normalized = new Array<string>(width);
    for (let col = 0; col < width; col += 1) {
      normalized[col] = record[col] ?? "";
    }
    rows.push(normalized);
  }

  return {
    format,
    headers,
    rows,
    numericColumns: detectNumericColumns(width, rows),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatJsonCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function parseJsonArrayTable(source: string): ParsedTable | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isPlainRecord)) {
    return null;
  }

  const headers: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    for (const key of Object.keys(item)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }
  if (headers.length === 0) return null;

  const rows = parsed.map((item) => headers.map((key) => formatJsonCell(item[key])));
  return {
    format: "json",
    headers,
    rows,
    numericColumns: detectNumericColumns(headers.length, rows),
  };
}

export function parseTableDocument(path: string, text: string, mediaType?: string): ParsedTable | null {
  const format = tabularFormatFromPath(path, mediaType);
  if (format === "csv") return parseDelimitedTable(text, ",", "csv");
  if (format === "tsv") return parseDelimitedTable(text, "\t", "tsv");
  if (format === "json") return parseJsonArrayTable(text);
  return null;
}

export function nextSortState(
  currentColumn: number | null,
  currentDirection: SortDirection | null,
  clickedColumn: number,
): { column: number | null; direction: SortDirection | null } {
  if (currentColumn !== clickedColumn || currentDirection === null) {
    return { column: clickedColumn, direction: "asc" };
  }
  if (currentDirection === "asc") {
    return { column: clickedColumn, direction: "desc" };
  }
  return { column: null, direction: null };
}

export function queryTableRows(table: ParsedTable, query: TableQuery): TableQueryResult {
  const needle = query.search?.trim().toLowerCase() ?? "";
  let rows = needle
    ? table.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)))
    : table.rows;

  const { sortColumn, sortDirection } = query;
  if (sortColumn !== null && sortColumn !== undefined && sortDirection && sortColumn >= 0 && sortColumn < table.headers.length) {
    const dir = sortDirection === "asc" ? 1 : -1;
    const isNumeric = table.numericColumns[sortColumn] ?? false;
    rows = [...rows].sort((a, b) => {
      const left = a[sortColumn]?.trim() ?? "";
      const right = b[sortColumn]?.trim() ?? "";
      if (!left && !right) return 0;
      if (!left) return 1;
      if (!right) return -1;
      const leftNum = isNumeric ? parseNumericValue(left) : null;
      const rightNum = isNumeric ? parseNumericValue(right) : null;
      if (leftNum !== null && rightNum !== null) {
        return (leftNum - rightNum) * dir;
      }
      return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }

  return {
    rows,
    totalRows: table.rows.length,
    filteredRows: rows.length,
  };
}

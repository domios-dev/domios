import { describe, expect, it } from "vitest";
import {
  isExcelExtension,
  isTabularExtension,
  nextSortState,
  parseDelimitedTable,
  parseJsonArrayTable,
  parseNumericValue,
  parseTableDocument,
  queryTableRows,
  tabularFormatFromPath,
} from "./tableParser";

describe("tabular path detection", () => {
  it("recognizes csv, tsv, xlsx, and xls extensions case-insensitively", () => {
    expect(isTabularExtension("/work/metrics.csv")).toBe(true);
    expect(isTabularExtension("/work/metrics.TSV")).toBe(true);
    expect(isTabularExtension("/work/sheet.xlsx")).toBe(true);
    expect(isTabularExtension("/work/legacy.XLS")).toBe(true);
    expect(isTabularExtension("/work/readme.md")).toBe(false);
    expect(isExcelExtension("/work/sheet.xlsx")).toBe(true);
    expect(isExcelExtension("/work/metrics.csv")).toBe(false);
  });

  it("resolves tabular format from extension or media type", () => {
    expect(tabularFormatFromPath("/a/data.csv")).toBe("csv");
    expect(tabularFormatFromPath("/a/data.tsv")).toBe("tsv");
    expect(tabularFormatFromPath("/a/book.xlsx")).toBe("xlsx");
    expect(tabularFormatFromPath("/a/items.json")).toBe("json");
    expect(tabularFormatFromPath("/a/plain", "text/csv")).toBe("csv");
    expect(tabularFormatFromPath("/a/plain", "text/tab-separated-values")).toBe("tsv");
    expect(tabularFormatFromPath("/a/notes.md", "text/markdown")).toBeNull();
  });
});

describe("parseDelimitedTable (RFC-4180 CSV & TSV)", () => {
  it("parses quoted fields, escaped quotes, embedded newlines, CRLF, and UTF-8 BOM", () => {
    const csv = '\uFEFFName,Note,Score\r\n"Alice, A.","Said ""hello""\r\nworld",95.5\r\nBob,Simple,8\r\n';
    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.format).toBe("csv");
    expect(parsed.headers).toEqual(["Name", "Note", "Score"]);
    expect(parsed.rows).toEqual([
      ["Alice, A.", 'Said "hello"\r\nworld', "95.5"],
      ["Bob", "Simple", "8"],
    ]);
    expect(parsed.numericColumns).toEqual([false, false, true]);
  });

  it("parses TSV files and normalizes jagged rows without dropping trailing cells", () => {
    const tsv = "Item\tPrice\nWidget\t$1,200.50\tExtra\nGadget\t$45.00\n";
    const parsed = parseDelimitedTable(tsv, "\t");
    expect(parsed.format).toBe("tsv");
    expect(parsed.headers).toEqual(["Item", "Price", "Column 3"]);
    expect(parsed.rows).toEqual([
      ["Widget", "$1,200.50", "Extra"],
      ["Gadget", "$45.00", ""],
    ]);
    expect(parsed.numericColumns).toEqual([false, true, false]);
  });

  it("handles empty input gracefully", () => {
    expect(parseDelimitedTable("", ",")).toEqual({
      format: "csv",
      headers: [],
      rows: [],
      numericColumns: [],
    });
  });
});

describe("parseJsonArrayTable", () => {
  it("parses a JSON array of plain objects with unioned columns", () => {
    const json = JSON.stringify([
      { name: "Alpha", count: 10 },
      { name: "Beta", count: 2, tag: "new" },
    ]);
    const parsed = parseJsonArrayTable(json);
    expect(parsed).toEqual({
      format: "json",
      headers: ["name", "count", "tag"],
      rows: [
        ["Alpha", "10", ""],
        ["Beta", "2", "new"],
      ],
      numericColumns: [false, true, false],
    });
  });

  it("returns null for JSON objects, empty arrays, arrays of primitives, or invalid JSON", () => {
    expect(parseJsonArrayTable('{"a":1}')).toBeNull();
    expect(parseJsonArrayTable("[]")).toBeNull();
    expect(parseJsonArrayTable('["a","b"]')).toBeNull();
    expect(parseJsonArrayTable("{broken")).toBeNull();
  });

  it("dispatches via parseTableDocument", () => {
    expect(parseTableDocument("/x/a.csv", "k,v\n1,2")?.format).toBe("csv");
    expect(parseTableDocument("/x/a.tsv", "k\tv\n1\t2")?.format).toBe("tsv");
    expect(parseTableDocument("/x/a.json", '[{"k":1}]')?.format).toBe("json");
    expect(parseTableDocument("/x/a.json", '{"k":1}')).toBeNull();
    expect(parseTableDocument("/x/a.md", "# hi")).toBeNull();
  });
});

describe("queryTableRows & sorting", () => {
  const table = parseDelimitedTable(
    "Name,Amount,Delta\nCharlie,$100,12%\nAlice,$9,-3%\nBob,$25,\n",
    ",",
  );

  it("cycles sort direction asc -> desc -> none", () => {
    expect(nextSortState(null, null, 1)).toEqual({ column: 1, direction: "asc" });
    expect(nextSortState(1, "asc", 1)).toEqual({ column: 1, direction: "desc" });
    expect(nextSortState(1, "desc", 1)).toEqual({ column: null, direction: null });
    expect(nextSortState(1, "asc", 2)).toEqual({ column: 2, direction: "asc" });
  });

  it("sorts numeric columns numerically and keeps empty cells last in both directions", () => {
    expect(parseNumericValue("$1,234.50")).toBe(1234.5);
    expect(parseNumericValue("-3%")).toBe(-3);
    expect(parseNumericValue("abc")).toBeNull();

    const asc = queryTableRows(table, { sortColumn: 1, sortDirection: "asc" });
    expect(asc.rows.map((row) => row[0])).toEqual(["Alice", "Bob", "Charlie"]);

    const desc = queryTableRows(table, { sortColumn: 1, sortDirection: "desc" });
    expect(desc.rows.map((row) => row[0])).toEqual(["Charlie", "Bob", "Alice"]);

    const deltaAsc = queryTableRows(table, { sortColumn: 2, sortDirection: "asc" });
    expect(deltaAsc.rows.map((row) => row[0])).toEqual(["Alice", "Charlie", "Bob"]);

    const deltaDesc = queryTableRows(table, { sortColumn: 2, sortDirection: "desc" });
    expect(deltaDesc.rows.map((row) => row[0])).toEqual(["Charlie", "Alice", "Bob"]);
  });

  it("filters rows case-insensitively across all columns", () => {
    const filtered = queryTableRows(table, { search: "  bob " });
    expect(filtered.totalRows).toBe(3);
    expect(filtered.filteredRows).toBe(1);
    expect(filtered.rows[0][0]).toBe("Bob");
  });
});

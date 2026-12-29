import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Code2, Search, Table2, X } from "lucide-react";
import { getLocale, t, tp } from "@codeterm/chat-core";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { nextSortState, queryTableRows, type ParsedTable, type SortDirection } from "./tableParser";
import "./tableDocument.css";

const DEFAULT_PAGE_SIZE = 500;

export interface TableDocumentViewProps {
  table: ParsedTable;
  rawText: string;
  bare?: boolean;
  compact?: boolean;
  pageSize?: number;
  renderRaw?: (rawText: string) => React.ReactNode;
}

export function TableDocumentView({
  table,
  rawText,
  bare = false,
  compact = false,
  pageSize = DEFAULT_PAGE_SIZE,
  renderRaw,
}: TableDocumentViewProps) {
  const inFullscreen = Boolean(useFullscreenViewer());
  const preview = compact && !inFullscreen;
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ column: number | null; direction: SortDirection | null }>({
    column: null,
    direction: null,
  });
  const [visibleLimit, setVisibleLimit] = useState(pageSize);
  const [showRaw, setShowRaw] = useState(false);

  const result = useMemo(
    () => queryTableRows(table, { search, sortColumn: sort.column, sortDirection: sort.direction }),
    [table, search, sort.column, sort.direction],
  );

  const visibleRows = result.rows.slice(0, preview ? 12 : visibleLimit);
  const remaining = Math.max(0, result.filteredRows - visibleRows.length);
  const colCount = table.headers.length;
  const locale = getLocale();
  const colsText = tp("{count} col", "{count} cols", colCount, { count: colCount });
  const countLabel = search.trim()
    ? t("{filtered} / {total} rows × {cols}", {
        filtered: result.filteredRows.toLocaleString(locale),
        total: result.totalRows.toLocaleString(locale),
        cols: colsText,
      })
    : t("{rows} × {cols}", {
        rows: tp("{count} row", "{count} rows", result.totalRows, { count: result.totalRows.toLocaleString(locale) }),
        cols: colsText,
      });

  const toggleSort = (colIndex: number) => {
    setSort((current) => nextSortState(current.column, current.direction, colIndex));
  };

  return (
    <div
      data-testid="table-document-view"
      className={`ct-table-doc${bare ? " ct-table-doc--bare" : ""}${inFullscreen ? " ct-table-doc--fullscreen" : ""}${preview ? " ct-table-doc--compact" : ""}`}
    >
      {!preview && <div className="ct-table-doc__toolbar">
        {!showRaw && (
          <div className="ct-table-doc__search-wrap">
            <Search size={12} aria-hidden className="ct-table-doc__search-icon" />
            <input
              type="text"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setVisibleLimit(pageSize);
              }}
              placeholder="Filter rows…"
              aria-label="Filter table rows"
              className="ct-table-doc__search"
            />
            {search && (
              <button
                type="button"
                className="ct-table-doc__clear"
                aria-label="Clear table filter"
                onClick={() => {
                  setSearch("");
                  setVisibleLimit(pageSize);
                }}
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </div>
        )}
        <div className="ct-table-doc__meta">
          <span className="ct-table-doc__badge" data-testid="table-dimensions">
            {countLabel}
          </span>
          <button
            type="button"
            className="ct-table-doc__toggle"
            aria-label={showRaw ? t("View table") : t("View raw source")}
            onClick={() => setShowRaw((value) => !value)}
          >
            {showRaw ? <Table2 size={12} aria-hidden /> : <Code2 size={12} aria-hidden />}
            <span>{showRaw ? t("Table") : t("Raw")}</span>
          </button>
        </div>
      </div>}

      {showRaw && !preview ? (
        <div className="ct-table-doc__scroll p-3">
          {renderRaw ? renderRaw(rawText) : <pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs">{rawText}</pre>}
        </div>
      ) : colCount === 0 ? (
        <div className="ct-table-doc__empty">Empty table.</div>
      ) : (
        <>
          <div className="ct-table-doc__scroll" tabIndex={0} role="region" aria-label="Tabular data">
            <table className="ct-table-doc__grid">
              <thead>
                <tr>
                  <th scope="col" className="ct-table-doc__rownum" aria-label="Row number">
                    #
                  </th>
                  {table.headers.map((header, colIndex) => {
                    const active = sort.column === colIndex && sort.direction !== null;
                    const ariaSort = active
                      ? sort.direction === "asc"
                        ? "ascending"
                        : "descending"
                      : "none";
                    const numeric = table.numericColumns[colIndex];
                    return (
                      <th key={`${colIndex}-${header}`} scope="col" aria-sort={ariaSort}>
                        <button
                          type="button"
                          className={`ct-table-doc__sort-btn${numeric ? " ct-table-doc__sort-btn--num" : ""}`}
                          data-sorted={active ? "true" : "false"}
                          onClick={() => toggleSort(colIndex)}
                        >
                          <span>{header}</span>
                          {active && sort.direction === "asc" ? (
                            <ArrowUp size={12} aria-hidden className="ct-table-doc__sort-icon" />
                          ) : active && sort.direction === "desc" ? (
                            <ArrowDown size={12} aria-hidden className="ct-table-doc__sort-icon" />
                          ) : (
                            <ArrowUpDown size={11} aria-hidden className="ct-table-doc__sort-icon" />
                          )}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={colCount + 1} className="ct-table-doc__empty">
                      {search.trim() ? t("No rows match \"{query}\".", { query: search.trim() }) : t("No data rows.")}
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      <td className="ct-table-doc__rownum">{rowIndex + 1}</td>
                      {row.map((cell, colIndex) => (
                        <td
                          key={colIndex}
                          className={table.numericColumns[colIndex] ? "ct-table-doc__cell--num" : undefined}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {!preview && remaining > 0 && (
            <div className="ct-table-doc__footer">
              <span>
                {t("Showing {shown} of {total} rows", {
                  shown: visibleRows.length.toLocaleString(getLocale()),
                  total: result.filteredRows.toLocaleString(getLocale()),
                })}
              </span>
              <button
                type="button"
                className="ct-table-doc__more"
                onClick={() => setVisibleLimit((current) => current + pageSize)}
              >
                {t("Show {count} more ({remaining} remaining)", {
                  count: Math.min(pageSize, remaining).toLocaleString(getLocale()),
                  remaining: remaining.toLocaleString(getLocale()),
                })}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

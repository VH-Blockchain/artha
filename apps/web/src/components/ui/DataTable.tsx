import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef, useState } from "react";

/**
 * DataTable (P6.1): TanStack Table (sorting, global filter) + row virtualization for long lists. Columns
 * define `sortingFn`/`accessorFn` on exact values (bigint strings compare as bigint, never as floats).
 */
export function DataTable<T>({
  data,
  columns,
  filterPlaceholder,
  initialSort,
  rowKey,
  onRowClick,
  height = 560,
  empty,
  label,
}: {
  data: T[];
  // oxlint-disable-next-line typescript/no-explicit-any -- TanStack column value types vary per column
  columns: Array<ColumnDef<T, any>>;
  filterPlaceholder?: string;
  initialSort?: SortingState;
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  height?: number;
  empty?: string;
  label: string;
}) {
  const [sorting, setSorting] = useState<SortingState>(initialSort ?? []);
  const [filter, setFilter] = useState("");
  // oxlint-disable-next-line react/incompatible-library -- TanStack Table opts this component out of compiler memoization (documented)
  const table = useReactTable({
    data,
    columns,
    state: { sorting, globalFilter: filter },
    onSortingChange: setSorting,
    onGlobalFilterChange: setFilter,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getRowId: (r) => rowKey(r),
  });
  const rows = table.getRowModel().rows;
  const parent = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parent.current,
    estimateSize: () => 44,
    overscan: 12,
  });
  const items = virtual.getVirtualItems();
  // jsdom has no layout: render every row when the virtualizer measures nothing.
  const visible = items.length
    ? items.map((v) => ({ row: rows[v.index]!, start: v.start }))
    : rows.map((row, i) => ({ row, start: i * 44 }));
  const padTop = items.length ? (items[0]?.start ?? 0) : 0;
  const padBottom = items.length ? virtual.getTotalSize() - (items.at(-1)?.end ?? 0) : 0;

  return (
    <div className="space-y-3">
      {filterPlaceholder && (
        <input
          aria-label={`Filter ${label}`}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={filterPlaceholder}
          className="w-80 rounded-xl border border-line bg-[rgb(8_10_26_/_0.75)] px-3.5 py-2.5 text-sm placeholder:text-muted/70 transition focus:border-accent/70 focus:shadow-[0_0_0_4px_rgb(34_211_238_/_0.15)] focus:outline-none"
        />
      )}
      <div ref={parent} className="glass overflow-auto rounded-2xl" style={{ maxHeight: height }}>
        <table className="w-full text-left text-sm" aria-label={label}>
          <thead className="sticky top-0 z-10 bg-[rgb(12_15_36_/_0.92)] text-[11px] uppercase tracking-[0.14em] text-muted backdrop-blur-xl">
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  return (
                    <th
                      key={h.id}
                      scope="col"
                      className="whitespace-nowrap px-3 py-2.5 font-semibold"
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                    >
                      {h.column.getCanSort() ? (
                        <button
                          type="button"
                          onClick={h.column.getToggleSortingHandler()}
                          className="focus-neon inline-flex items-center gap-1 uppercase transition hover:text-accent"
                        >
                          {flexRender(h.column.columnDef.header, h.getContext())}
                          <span aria-hidden>{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}</span>
                        </button>
                      ) : (
                        flexRender(h.column.columnDef.header, h.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {padTop > 0 && <tr style={{ height: padTop }} aria-hidden />}
            {visible.map(({ row }) => (
              <tr
                key={row.id}
                onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                className={`border-t border-line/70 transition-colors ${onRowClick ? "cursor-pointer hover:bg-gradient-to-r hover:from-accent/[0.08] hover:to-accent-2/[0.04]" : "hover:bg-white/[0.02]"}`}
              >
                {row.getVisibleCells().map((c) => (
                  <td key={c.id} className="whitespace-nowrap px-3 py-3">
                    {flexRender(c.column.columnDef.cell, c.getContext())}
                  </td>
                ))}
              </tr>
            ))}
            {padBottom > 0 && <tr style={{ height: padBottom }} aria-hidden />}
            {rows.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-3 py-10 text-center text-muted">
                  {empty ?? "Nothing to show."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Sort raw decimal strings exactly (bigint). */
export function bigintSort(a: string | null | undefined, b: string | null | undefined): number {
  const x = a ? BigInt(a.split(".")[0]!) : 0n;
  const y = b ? BigInt(b.split(".")[0]!) : 0n;
  return x === y ? 0 : x > y ? 1 : -1;
}

function scaleUsd(v: string | null | undefined): bigint {
  if (!v) return -(10n ** 40n);
  const neg = v.startsWith("-");
  const [i, f = ""] = v.replace("-", "").split(".");
  const n = BigInt(`${i}${f.padEnd(18, "0").slice(0, 18)}`);
  return neg ? -n : n;
}

/** Sort USD decimal strings exactly (scaled to 18 decimals as bigint). */
export function usdSort(a: string | null | undefined, b: string | null | undefined): number {
  const x = scaleUsd(a);
  const y = scaleUsd(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

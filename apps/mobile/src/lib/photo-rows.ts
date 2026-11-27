// The Photos grid as list rows: a header per month, then rows of `columns` tiles.
import type { PhotoItem } from "@nimbus/shared/api"
import { groupByMonth, monthTitle } from "@nimbus/shared/photos"

export type PhotoRow =
  | { type: "month"; key: string; month: string; title: string }
  | { type: "row"; key: string; month: string; items: PhotoItem[]; start: number }

// With `counts` (photos per UTC month, from the server) the months are UTC, like the counts, and headers carry them.
// `flat`: one run without month headers (best rated first, where months mean nothing).
export function photoRows(items: PhotoItem[], columns: number, now = new Date(), counts?: Map<string, number>, flat = false): PhotoRow[] {
  const rows: PhotoRow[] = []
  let start = 0
  for (const g of flat ? [{ key: "", items }] : counts ? groupByMonth(items, (p) => p.takenAt.slice(0, 7)) : groupByMonth(items)) {
    if (!flat) rows.push({ type: "month", key: `m${start}`, month: g.key, title: monthTitle(g.key, now, counts?.get(g.key)) })
    for (let i = 0; i < g.items.length; i += columns) {
      rows.push({ type: "row", key: g.items[i].id, month: g.key, items: g.items.slice(i, i + columns), start: start + i })
    }
    start += g.items.length
  }
  return rows
}

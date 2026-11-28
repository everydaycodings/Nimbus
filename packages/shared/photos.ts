// The Photos timeline's rules, shared by the server, the web page and the app.
/** "2024-05" of a date, in UTC: taken times are wall-clock times kept as UTC, and the server counts months in UTC. */
export const monthKey = (iso: string) => new Date(iso).toISOString().slice(0, 7)

/** "May 2024", or just "May" for this year; with a count, "May 2024 · 214". */
export function monthTitle(key: string, now = new Date(), count?: number) {
  const [y, m] = key.split("-").map(Number)
  const name = new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long" })
  const title = y === now.getFullYear() ? name : `${name} ${y}`
  return count === undefined ? title : `${title} · ${count.toLocaleString("en-US")}`
}

/** Consecutive items with the same month, in the order given (newest first). */
export function groupByMonth<T extends { takenAt: string }>(items: T[], keyOf = (it: T) => monthKey(it.takenAt)) {
  const groups: { key: string; items: T[] }[] = []
  for (const it of items) {
    const key = keyOf(it)
    const last = groups[groups.length - 1]
    if (last?.key === key) last.items.push(it)
    else groups.push({ key, items: [it] })
  }
  return groups
}

/** The page cursor: the last item's time (to the millisecond) and id. */
export const photoCursor = (takenAt: string, id: string) => `${Date.parse(takenAt)}_${id}`

export function parsePhotoCursor(cursor: string | undefined) {
  const m = /^(-?\d+)_([0-9a-f-]{36})$/i.exec(cursor ?? "")
  return m ? { ms: Number(m[1]), id: m[2] } : null
}

/** The cursor that starts a page at the end of a "YYYY-MM" month (UTC): everything taken before the next month began
 * (the lowest id, so nothing taken at the stroke of midnight comes along). */
export function monthEndCursor(key: string) {
  const [y, m] = key.split("-").map(Number)
  return photoCursor(new Date(Date.UTC(y, m, 1)).toISOString(), "00000000-0000-0000-0000-000000000000")
}

export type MonthCount = { m: string; n: number }
export type MonthBox = { m: string; top: number; height: number }

/** Where each month sits in a grid: a header plus rows of `cols` tiles (newest first), so unloaded months can hold their place. */
export function monthLayout(counts: MonthCount[], cols: number, rowHeight: number, headerHeight: number) {
  let top = 0
  return counts.map(({ m, n }): MonthBox => {
    const height = headerHeight + Math.ceil(n / cols) * rowHeight
    const box = { m, top, height }
    top += height
    return box
  })
}

/** The month at a pixel offset (clamped to the first and last). Empty layout: null. */
export function monthAt(offset: number, layout: MonthBox[]) {
  let lo = 0
  let hi = layout.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (layout[mid].top <= offset) lo = mid
    else hi = mid - 1
  }
  return layout[lo]?.m ?? null
}

/** Year labels for the scrubber rail: y is proportional to the photos before that year's first month. Labels closer than `minGap` to the one above are dropped. */
export function railMarks(counts: MonthCount[], height: number, minGap = 18) {
  const total = counts.reduce((a, c) => a + c.n, 0) || 1
  const marks: { year: string; y: number }[] = []
  const seen = new Set<string>()
  let before = 0
  for (const { m, n } of counts) {
    const year = m.slice(0, 4)
    const y = (before / total) * height
    if (!seen.has(year)) {
      seen.add(year)
      const last = marks[marks.length - 1]
      if (!last || y - last.y >= minGap) marks.push({ year, y })
    }
    before += n
  }
  return marks
}

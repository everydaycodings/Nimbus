// Run: node --test packages/shared/photos.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { groupByMonth, monthAt, monthEndCursor, monthKey, monthLayout, monthTitle, parsePhotoCursor, photoCursor, railMarks } from "./photos.ts"

const id = "11111111-2222-3333-4444-555555555555"

test("groups neighbours by month and splits when the month comes back", () => {
  const at = (s: string) => ({ takenAt: new Date(s + "T12:00:00").toISOString() })
  const g = groupByMonth([at("2024-05-20"), at("2024-05-02"), at("2024-04-30"), at("2024-05-01")])
  assert.deepEqual(g.map((x) => [x.key, x.items.length]), [["2024-05", 2], ["2024-04", 1], ["2024-05", 1]])
  assert.equal(monthKey(at("2024-01-15").takenAt), "2024-01")
  // UTC, whatever the device zone: the server counts months the same way.
  assert.equal(monthKey("2024-01-31T23:30:00.000Z"), "2024-01")
  assert.equal(monthKey("2024-02-01T00:00:00.000Z"), "2024-02")
})

test("month titles drop the year only for this year", () => {
  const now = new Date(2026, 10, 7)
  assert.equal(monthTitle("2026-03", now), "March")
  assert.equal(monthTitle("2024-05", now), "May 2024")
})

test("cursor round-trips and rejects junk", () => {
  const iso = "2024-05-17T14:03:09.123Z"
  assert.deepEqual(parsePhotoCursor(photoCursor(iso, id)), { ms: Date.parse(iso), id })
  assert.equal(parsePhotoCursor("12"), null)
  assert.equal(parsePhotoCursor(undefined), null)
})

test("month titles can carry the count", () => {
  assert.equal(monthTitle("2019-03", new Date(2026, 10, 7), 1214), "March 2019 · 1,214")
})

test("a month's end cursor starts after its last instant", () => {
  assert.equal(parsePhotoCursor(monthEndCursor("2019-12"))!.ms, Date.UTC(2020, 0, 1))
  // The lowest id: (midnight, any id) < (midnight, 0…0) is false, so the next month's first instant stays out.
  assert.equal(parsePhotoCursor(monthEndCursor("2019-12"))!.id, "00000000-0000-0000-0000-000000000000")
})

const counts = [{ m: "2020-02", n: 10 }, { m: "2020-01", n: 5 }, { m: "2019-12", n: 85 }, { m: "2018-06", n: 100 }]

test("layout holds each month's place and monthAt finds it", () => {
  const l = monthLayout(counts, 5, 100, 40)
  assert.deepEqual(l.map((b) => [b.top, b.height]), [[0, 240], [240, 140], [380, 1740], [2120, 2040]])
  assert.equal(monthAt(239, l), "2020-02")
  assert.equal(monthAt(240, l), "2020-01")
  assert.equal(monthAt(99999, l), "2018-06")
  assert.equal(monthAt(-5, l), "2020-02")
  assert.equal(monthAt(0, []), null)
})

test("rail marks follow the counts and skip crowded years", () => {
  assert.deepEqual(railMarks(counts, 200, 18), [{ year: "2020", y: 0 }, { year: "2018", y: 100 }])
  assert.deepEqual(railMarks(counts, 200, 10).map((m) => m.year), ["2020", "2019", "2018"])
  assert.deepEqual(railMarks([], 200), [])
})

import assert from "node:assert/strict"
import { test } from "node:test"

import { mayOverwrite, nearestPlace, offsetLabel, parseOffset, PLACE_SEP, placePattern, shiftTaken, suggestTrips } from "./photo-meta.ts"

test("mayOverwrite ranks exif < xmp < sidecar < user", () => {
  assert.ok(mayOverwrite(null, "exif"))
  assert.ok(mayOverwrite("exif", "xmp"))
  assert.ok(mayOverwrite("exif", "exif"))
  assert.ok(!mayOverwrite("xmp", "exif"))
  assert.ok(!mayOverwrite("sidecar", "xmp"))
  assert.ok(!mayOverwrite("user", "sidecar"))
  assert.ok(mayOverwrite("user", "user"))
})

test("shift and offsets", () => {
  assert.equal(shiftTaken("2024-01-01T00:30:00.000Z", -60), "2023-12-31T23:30:00.000Z")
  assert.equal(offsetLabel(330), "+05:30")
  assert.equal(offsetLabel(-480), "-08:00")
  assert.equal(parseOffset("+05:30"), 330)
  assert.equal(parseOffset("Z"), 0)
  assert.equal(parseOffset("x"), null)
})

test("nearestPlace", () => {
  const ps = [
    { id: 1, lat: 11.41, lng: 76.69 },
    { id: 2, lat: 11.0, lng: 76.96 },
  ]
  assert.equal(nearestPlace(11.4, 76.7, ps)?.id, 1)
  assert.equal(nearestPlace(1, 1, []), null)
})

test("suggestTrips skips home, short and long runs", () => {
  const mk = (city: string, day: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `${city}${day}-${i}`, city, takenAt: new Date(Date.UTC(2023, 0, day, i)).toISOString() }))
  const photos = [...mk("Home", 1, 40), ...mk("Ooty", 5, 8), ...mk("Ooty", 6, 10), ...mk("Goa", 1, 5), ...mk("Pune", 1, 8), ...mk("Pune", 20, 8)]
  const t = suggestTrips(photos)
  assert.equal(t.length, 1)
  assert.equal(t[0].city, "Ooty")
  assert.equal(t[0].ids.length, 18)
})

test("placePattern matches a word start of 3+ characters", () => {
  assert.equal(placePattern("pa"), null)
  assert.equal(placePattern(' "Ne" '), null)
  // Postgres LIKE "% x%" (no wildcards left in these queries) on " " + the name split by PLACE_SEP.
  const hit = (name: string, q: string) => (" " + name.toLowerCase().replace(new RegExp(PLACE_SEP, "g"), " ")).includes(placePattern(q)!.slice(1, -1))
  assert.ok(hit("Paris", "Par"))
  assert.ok(!hit("Ampara", "par"))
  assert.ok(hit("Saint-Denis", "denis"))
  assert.ok(hit("New York City", "new york"))
  assert.ok(hit("St. Louis", "st louis"))
  assert.equal(placePattern("50%_x"), "% 50\\%\\_x%")
})

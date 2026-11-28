import assert from "node:assert/strict"
import { test } from "node:test"

import { parseXmp } from "./xmp.ts"

test("maps an exiftool XMP dump", () => {
  const r = parseXmp(
    JSON.stringify([
      {
        DateTimeOriginal: "2023:05:17 14:03:09+05:30",
        GPSLatitude: 11.41,
        GPSLongitude: 76.69,
        Rating: 4,
        Subject: ["Trip", "trip", "Family"],
        HierarchicalSubject: ["Places|India|Ooty", "Family"],
        Description: "Tea gardens",
        Title: "ignored",
      },
    ])
  )
  assert.equal(r.taken?.toISOString(), "2023-05-17T14:03:09.000Z")
  assert.equal(r.offset, 330)
  assert.deepEqual(r.gps, { lat: 11.41, lng: 76.69 })
  assert.equal(r.rating, 4)
  assert.deepEqual(r.keywords, ["Trip", "Family", "Ooty"])
  assert.equal(r.description, "Tea gardens")
})

test("ignores rejected rating, a 0,0 fix and a single keyword string", () => {
  const r = parseXmp(JSON.stringify([{ Rating: -1, GPSLatitude: 0, GPSLongitude: 0, Subject: "Solo", Title: "T" }]))
  assert.equal(r.rating, null)
  assert.equal(r.gps, null)
  assert.deepEqual(r.keywords, ["Solo"])
  assert.equal(r.description, "T")
  assert.equal(parseXmp("[{}]").taken, null)
})

test("drops NUL characters Postgres would refuse", () => {
  const r = parseXmp(JSON.stringify([{ Subject: ["A\u0000b", "\u0000"], Description: "x\u0000y" }]))
  assert.deepEqual(r.keywords, ["Ab"])
  assert.equal(r.description, "xy")
})

test("takes Lightroom's photoshop:DateCreated when there is no DateTimeOriginal", () => {
  const r = parseXmp(JSON.stringify([{ DateCreated: "2019:08:15 18:45:00+02:00", CreateDate: "2020:01:01 00:00:00" }]))
  assert.equal(r.taken?.toISOString(), "2019-08-15T18:45:00.000Z")
  assert.equal(r.offset, 120)
})

import assert from "node:assert/strict"
import { test } from "node:test"

import { parseAdmin1, parseCity, parseCountries } from "./geonames.ts"

test("parses GeoNames lines", () => {
  const admin1 = parseAdmin1("IN.36\tTamil Nadu\tTamil Nadu\t1\n")
  const countries = parseCountries("#ISO\tISO3\n# comment\nIN\tIND\t356\tIN\tIndia\tNew Delhi\n")
  assert.equal(admin1.get("IN.36"), "Tamil Nadu")
  assert.equal(countries.get("IN"), "India")
  const line = "1\tOoty\tOoty\tUdhagamandalam\t11.41\t76.69\tP\tPPL\tIN\t\t36\t\t\t\t88430\t\t2240\tAsia/Kolkata\t2020-01-01"
  assert.deepEqual(parseCity(line, admin1, countries), { id: 1, name: "Ooty", admin1: "Tamil Nadu", country: "India", cc: "IN", lat: 11.41, lng: 76.69, population: 88430 })
  assert.equal(parseCity("bad\tline", admin1, countries), null)
})

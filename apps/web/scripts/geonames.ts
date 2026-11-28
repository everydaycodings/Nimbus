// Loads the GeoNames place names (cities of 1,000+ people) into geo_places: the worker's "geonames-refresh" job,
// run on the first worker start when the table is empty and from Admin → System → Photos. Downloaded each time,
// never baked into the image. One transaction, so photos keep their place names while it loads.
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { parseAdmin1, parseCity, parseCountries, type GeoRow } from "../lib/geonames.ts"
import { nice } from "../lib/nice.ts"
import { sql } from "./indexer.ts"

const run = promisify(execFile)
const BASE = "https://download.geonames.org/export/dump"

const get = async (file: string) => {
  const r = await fetch(`${BASE}/${file}`, { signal: AbortSignal.timeout(5 * 60_000) })
  if (!r.ok) throw new Error(`GeoNames answered ${r.status} for ${file}.`)
  return Buffer.from(await r.arrayBuffer())
}

export async function geonamesRefresh() {
  const dir = await mkdtemp(join(tmpdir(), "nimbus-geonames-"))
  try {
    const [zip, admin1, countries] = await Promise.all([get("cities1000.zip"), get("admin1CodesASCII.txt"), get("countryInfo.txt")])
    await writeFile(join(dir, "c.zip"), zip)
    const { stdout } = await run(...nice("unzip", ["-p", join(dir, "c.zip"), "cities1000.txt"]), { encoding: "buffer", maxBuffer: 256 * 1024 ** 2 })
    const a = parseAdmin1(admin1.toString())
    const c = parseCountries(countries.toString())
    const rows = stdout.toString().split("\n").flatMap((l) => parseCity(l, a, c) ?? [])
    if (rows.length < 1000) throw new Error("The GeoNames file looks empty.")
    await sql.begin(async (tx) => {
      // delete, not truncate: truncate would lock out every place lookup until the load commits; readers keep the old list.
      await tx`delete from geo_places`
      for (let i = 0; i < rows.length; i += 2000) await tx`insert into geo_places ${tx(rows.slice(i, i + 2000) as GeoRow[])}`
      // Photos that found nothing (no list yet) look again.
      await tx`update file_versions set place_id = null where place_id = 0`
      await tx`update settings set geonames_at = now()`
    })
    return rows.length
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

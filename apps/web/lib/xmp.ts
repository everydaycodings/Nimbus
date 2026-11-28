// What an .xmp sidecar says about a photo, read through the persistent exiftool child (lib/exiftool.ts).
// No `@/` imports: the worker uses it.
import { parseOffset } from "@nimbus/shared/photo-meta"

import { exiftool } from "./exiftool.ts"

export type XmpMeta = {
  taken: Date | null
  offset: number | null
  gps: { lat: number; lng: number } | null
  rating: number | null
  keywords: string[]
  description: string | null
}

// No NUL: Postgres text refuses it.
const list = (v: unknown) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]).map((x) => String(x).replace(/\0/g, "").trim()).filter(Boolean)

// exiftool -j -n output for one .xmp file. The capture date: exif:DateTimeOriginal, else photoshop:DateCreated (Lightroom,
// Bridge), else xmp:CreateDate.
// Dates are wall-clock times with an optional "+05:30" (kept as if UTC, like EXIF).
export function parseXmp(json: string): XmpMeta {
  const m = (JSON.parse(json)[0] ?? {}) as Record<string, unknown>
  const d = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?/.exec(String(m.DateTimeOriginal ?? m.DateCreated ?? m.CreateDate ?? ""))
  const taken = d && Number(d[1]) >= 1970 ? new Date(Date.UTC(+d[1], +d[2] - 1, +d[3], +d[4], +d[5], +d[6])) : null
  const lat = Number(m.GPSLatitude)
  const lng = Number(m.GPSLongitude)
  const gps =
    m.GPSLatitude !== undefined && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng)
      ? { lat, lng }
      : null
  const r = Number(m.Rating)
  const seen = new Set<string>()
  const keywords = [...list(m.Subject), ...list(m.HierarchicalSubject).map((h) => h.split("|").pop()!.trim())].filter((k) => {
    const key = k.toLowerCase()
    return k && k.length <= 40 && !seen.has(key) && seen.add(key)
  })
  return {
    taken,
    offset: taken && d?.[7] ? parseOffset(d[7]) : null,
    gps,
    rating: Number.isInteger(r) && r >= 1 && r <= 5 ? r : null,
    keywords,
    description: list(m.Description)[0] ?? list(m.Title)[0] ?? null,
  }
}

export async function readXmp(file: string) {
  const out = await exiftool(["-j", "-n", "-m", "-DateTimeOriginal", "-DateCreated", "-CreateDate", "-GPSLatitude", "-GPSLongitude", "-Rating", "-Subject", "-HierarchicalSubject", "-Description", "-Title", file])
  return parseXmp(out.toString())
}

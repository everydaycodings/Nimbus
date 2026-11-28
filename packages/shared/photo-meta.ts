// Photo metadata rules shared by the server, the web page and the app: where a value came from, bulk time shifts,
// the nearest place name and trip suggestions.

/** Where an effective date, location or rating came from; a later one in the list wins over an earlier one. */
export type MetaSource = "exif" | "xmp" | "sidecar" | "user"
const RANK: Record<MetaSource, number> = { exif: 0, xmp: 1, sidecar: 2, user: 3 }

/** Whether a value from `next` may replace one from `old` (null: nothing there yet). Equal rank may (a re-read). */
export const mayOverwrite = (old: string | null | undefined, next: MetaSource) =>
  !old || !(old in RANK) || RANK[next] >= RANK[old as MetaSource]

export type PhotoPlace = { city: string; admin1: string | null; country: string }
/** "Ooty, Tamil Nadu, India" */
export const placeLabel = (p: PhotoPlace) => [p.city, p.admin1, p.country].filter(Boolean).join(", ")

/** A taken time moved by whole minutes (ISO in, ISO out). */
export const shiftTaken = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString()

/** "+05:30" for 330, "-08:00" for -480. */
export function offsetLabel(min: number) {
  const a = Math.abs(min)
  return `${min < 0 ? "-" : "+"}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`
}

/** "+05:30" or "Z" -> minutes; null when it isn't an offset. */
export function parseOffset(s: string) {
  const m = /^(?:Z|([+-])(\d\d):?(\d\d))$/.exec(s.trim())
  return m ? (m[1] ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0) : null
}

/** UTC offsets in minutes the time zone picker offers. */
export const TZ_OFFSETS = [-720, -660, -600, -540, -480, -420, -360, -300, -240, -210, -180, -120, -60, 0, 60, 120, 180, 210, 240, 270, 300, 330, 345, 360, 390, 420, 480, 525, 540, 570, 600, 660, 720, 765, 780]

/** The "YYYY-MM-DDTHH:mm" a datetime-local input takes from a stored wall-clock time (kept as if UTC). */
export const toLocalInput = (iso: string) => iso.slice(0, 16)
/** ... and back: the stored ISO for a datetime-local value. */
export const fromLocalInput = (v: string) => `${v.slice(0, 16)}:00.000Z`

/** What splits a place name into words (a JS and a Postgres regex): spaces, hyphens, apostrophes, dots, commas. */
export const PLACE_SEP = "[-'’.,()/\\s]+"
/** The LIKE pattern search matches against " " + a place name split by PLACE_SEP: a word (or words) starting with the
 * query, so "par" finds "Paris" but "ari" doesn't. Null under 3 characters. */
export function placePattern(q: string) {
  const s = q.toLowerCase().replace(/"/g, "").replace(new RegExp(PLACE_SEP, "g"), " ").trim()
  return s.length >= 3 ? `% ${s.replace(/[%_\\]/g, "\\$&")}%` : null
}

export type GeoPlace = { id: number; lat: number; lng: number }
/** The nearest of `places` to a point, by flat-earth distance (fine inside half a degree), or null when none. */
export function nearestPlace<T extends GeoPlace>(lat: number, lng: number, places: T[]) {
  const k = Math.cos((lat * Math.PI) / 180)
  let best: T | null = null
  let bestD = Infinity
  for (const p of places) {
    const dx = (p.lng - lng) * k
    const dy = p.lat - lat
    const d = dx * dx + dy * dy
    if (d < bestD) {
      best = p
      bestD = d
    }
  }
  return best
}

export type TripPhoto = { id: string; takenAt: string; city: string }
export type Trip = { city: string; from: string; to: string; ids: string[] }

/**
 * Runs of at least `min` photos in one city other than the most common one ("home"), spanning at most
 * `maxDays` days. Photos more than 3 days apart in the same city start a new run.
 */
export function suggestTrips(photos: TripPhoto[], min = 15, maxDays = 14): Trip[] {
  const count = new Map<string, number>()
  for (const p of photos) count.set(p.city, (count.get(p.city) ?? 0) + 1)
  const home = [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
  const byCity = new Map<string, TripPhoto[]>()
  for (const p of photos) if (p.city !== home) byCity.set(p.city, [...(byCity.get(p.city) ?? []), p])
  const trips: Trip[] = []
  const day = 86_400_000
  for (const [city, list] of byCity) {
    list.sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt))
    let run: TripPhoto[] = []
    const close = () => {
      if (run.length >= min && Date.parse(run[run.length - 1].takenAt) - Date.parse(run[0].takenAt) <= maxDays * day)
        trips.push({ city, from: run[0].takenAt, to: run[run.length - 1].takenAt, ids: run.map((r) => r.id) })
      run = []
    }
    for (const p of list) {
      if (run.length && Date.parse(p.takenAt) - Date.parse(run[run.length - 1].takenAt) > 3 * day) close()
      run.push(p)
    }
    close()
  }
  return trips.sort((a, b) => Date.parse(b.from) - Date.parse(a.from))
}
